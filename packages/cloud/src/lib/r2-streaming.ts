import { verifyUploadToken } from "./crypto.js";

export interface ParsedByteRange {
	offset: number;
	length: number;
	start: number;
	end: number;
}

export type RangeParseResult =
	| { kind: "none" }
	| { kind: "invalid" }
	| { kind: "parsed"; offset: number; length?: number; suffix?: number };

/**
 * Parses a single HTTP `Range: bytes=...` header.
 * Supports `bytes=start-end`, `bytes=start-`, and `bytes=-suffix`.
 */
export function parseRangeHeader(rangeHeader: string | null): RangeParseResult {
	if (!rangeHeader) {
		return { kind: "none" };
	}
	const trimmed = rangeHeader.trim();
	if (!trimmed.toLowerCase().startsWith("bytes=")) {
		return { kind: "invalid" };
	}
	const spec = trimmed.slice("bytes=".length).trim();
	if (!spec || spec.includes(",")) {
		return { kind: "invalid" };
	}
	const dashIdx = spec.indexOf("-");
	if (dashIdx === -1) {
		return { kind: "invalid" };
	}
	const startStr = spec.slice(0, dashIdx).trim();
	const endStr = spec.slice(dashIdx + 1).trim();

	if (startStr === "") {
		if (!/^\d+$/.test(endStr)) {
			return { kind: "invalid" };
		}
		const suffix = Number.parseInt(endStr, 10);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) {
			return { kind: "invalid" };
		}
		return { kind: "parsed", offset: 0, suffix };
	}

	if (!/^\d+$/.test(startStr)) {
		return { kind: "invalid" };
	}
	const start = Number.parseInt(startStr, 10);
	if (!Number.isSafeInteger(start) || start < 0) {
		return { kind: "invalid" };
	}

	if (endStr === "") {
		return { kind: "parsed", offset: start };
	}

	if (!/^\d+$/.test(endStr)) {
		return { kind: "invalid" };
	}
	const end = Number.parseInt(endStr, 10);
	if (!Number.isSafeInteger(end) || end < start) {
		return { kind: "invalid" };
	}
	return { kind: "parsed", offset: start, length: end - start + 1 };
}

/**
 * Resolves a parsed range against the known total object size.
 */
export function resolveByteRange(
	parsed: RangeParseResult,
	totalSize: number,
): ParsedByteRange | null {
	if (parsed.kind !== "parsed" || totalSize <= 0) {
		return null;
	}
	if (parsed.suffix !== undefined) {
		const length = Math.min(parsed.suffix, totalSize);
		const start = totalSize - length;
		return { offset: start, length, start, end: totalSize - 1 };
	}
	if (parsed.offset >= totalSize) {
		return null;
	}
	const maxRemaining = totalSize - parsed.offset;
	const length = parsed.length !== undefined ? Math.min(parsed.length, maxRemaining) : maxRemaining;
	return {
		offset: parsed.offset,
		length,
		start: parsed.offset,
		end: parsed.offset + length - 1,
	};
}

const R2_MULTIPART_PART_BYTES = 5 * 1024 * 1024; // 5 MiB minimum R2 non-trailing part size

async function streamUnknownLengthToR2(
	body: ReadableStream<Uint8Array>,
	bucket: R2Bucket,
	key: string,
	maxBytes: number,
	httpMetadata: R2HTTPMetadata,
	customMetadata: Record<string, string>,
): Promise<R2Object | null> {
	const reader = body.getReader();
	let bytesSeen = 0;
	let partNumber = 1;
	let multipart: R2MultipartUpload | null = null;
	const uploadedParts: R2UploadedPart[] = [];
	let chunkBuf = new Uint8Array(0);

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytesSeen += value.byteLength;
			if (bytesSeen > maxBytes) {
				throw new Error("Payload exceeded maxBytes");
			}
			const combined = new Uint8Array(chunkBuf.byteLength + value.byteLength);
			combined.set(chunkBuf, 0);
			combined.set(value, chunkBuf.byteLength);
			chunkBuf = combined;

			while (chunkBuf.byteLength >= R2_MULTIPART_PART_BYTES) {
				if (!multipart) {
					multipart = await bucket.createMultipartUpload(key, {
						httpMetadata,
						customMetadata,
					});
				}
				const slice = chunkBuf.subarray(0, R2_MULTIPART_PART_BYTES);
				const part = await multipart.uploadPart(partNumber, slice);
				uploadedParts.push(part);
				partNumber += 1;
				chunkBuf = chunkBuf.subarray(R2_MULTIPART_PART_BYTES);
			}
		}

		if (!multipart) {
			// Total payload < 5 MiB: single R2 put with exact byte length
			return await bucket.put(key, chunkBuf, { httpMetadata, customMetadata });
		}
		if (chunkBuf.byteLength > 0) {
			const lastPart = await multipart.uploadPart(partNumber, chunkBuf);
			uploadedParts.push(lastPart);
		}
		return await multipart.complete(uploadedParts);
	} catch (err) {
		if (multipart) {
			await multipart.abort().catch(() => {});
		}
		throw err;
	}
}

/**
 * Streams an upload body directly into R2 without buffering full video payloads in Worker memory.
 * Uses `FixedLengthStream` when `Content-Length` is known, and bounded 5 MiB multipart parts otherwise.
 */
export async function streamEvidenceUploadToR2(
	request: Request,
	bucket: R2Bucket,
	uploadSecret: string,
	token: string,
): Promise<Response> {
	const claims = await verifyUploadToken(uploadSecret, token);
	if (!claims) {
		return Response.json({ error: "Invalid or expired upload token" }, { status: 401 });
	}
	if (!request.body) {
		return Response.json({ error: "Missing request body" }, { status: 400 });
	}

	// Always enforce the signed Content-Type from claims (never trust untrusted PUT headers)
	const httpMetadata: R2HTTPMetadata = {
		contentType: claims.contentType,
	};
	const customMetadata = {
		projectId: claims.projectId,
		bundleId: claims.bundleId,
	};

	const declaredLenHeader = request.headers.get("Content-Length");
	let declaredLen: number | null = null;
	if (declaredLenHeader !== null) {
		declaredLen = Number.parseInt(declaredLenHeader, 10);
		if (!Number.isFinite(declaredLen) || declaredLen < 0) {
			return Response.json({ error: "Invalid Content-Length" }, { status: 400 });
		}
		if (declaredLen > claims.maxBytes) {
			return Response.json(
				{ error: "Payload exceeds signed maxBytes limit", maxBytes: claims.maxBytes },
				{ status: 413 },
			);
		}
	}

	try {
		let putResult: R2Object | null = null;
		if (declaredLen !== null) {
			const fixed = new FixedLengthStream(declaredLen);
			const [, r2Obj] = await Promise.all([
				request.body.pipeTo(fixed.writable),
				bucket.put(claims.key, fixed.readable, { httpMetadata, customMetadata }),
			]);
			putResult = r2Obj;
		} else {
			putResult = await streamUnknownLengthToR2(
				request.body,
				bucket,
				claims.key,
				claims.maxBytes,
				httpMetadata,
				customMetadata,
			);
		}

		return Response.json(
			{
				ok: true,
				key: claims.key,
				size: putResult?.size ?? declaredLen ?? 0,
				etag: putResult?.httpEtag ?? null,
			},
			{ status: 201 },
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : "Upload failed";
		if (message.includes("maxBytes")) {
			return Response.json({ error: message }, { status: 413 });
		}
		return Response.json({ error: "Failed to stream evidence to R2" }, { status: 500 });
	}
}

export function sanitizeR2Key(rawKey: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(rawKey).replace(/^\/+/, "");
	} catch {
		return null;
	}
	if (
		!decoded ||
		decoded.includes("\0") ||
		decoded.includes("..") ||
		decoded.includes("\\") ||
		decoded.startsWith("/")
	) {
		return null;
	}
	return decoded;
}

export function sanitizeArtifactFilename(filename: string): string | null {
	const trimmed = filename.trim();
	if (
		!trimmed ||
		trimmed.includes("\0") ||
		trimmed.includes("/") ||
		trimmed.includes("\\") ||
		trimmed.includes("..")
	) {
		return null;
	}
	return trimmed;
}

/**
 * Streams an R2 media object with full HTTP Range (`206 Partial Content`) support
 * for synchronized multi-OS `<video>` scrubbing.
 */
export async function streamEvidenceMediaFromR2(
	request: Request,
	bucket: R2Bucket,
	rawKey: string,
): Promise<Response> {
	const key = sanitizeR2Key(rawKey);
	if (!key) {
		return Response.json({ error: "Invalid media key" }, { status: 400 });
	}

	const rangeHeader = request.headers.get("Range");
	const parsed = parseRangeHeader(rangeHeader);
	if (parsed.kind === "invalid") {
		return new Response("Invalid Range header", {
			status: 416,
			headers: { "Accept-Ranges": "bytes" },
		});
	}

	if (parsed.kind === "none") {
		const obj = await bucket.get(key);
		if (!obj) {
			return Response.json({ error: "Media object not found" }, { status: 404 });
		}
		const headers = buildMediaHeaders(obj);
		headers.set("Content-Length", String(obj.size));
		return new Response(request.method === "HEAD" ? null : obj.body, {
			status: 200,
			headers,
		});
	}

	// Query metadata first to validate bounds accurately and return exact Content-Range / 416.
	const headObj = await bucket.head(key);
	if (!headObj) {
		return Response.json({ error: "Media object not found" }, { status: 404 });
	}
	const resolved = resolveByteRange(parsed, headObj.size);
	if (!resolved) {
		return new Response("Range Not Satisfiable", {
			status: 416,
			headers: {
				"Accept-Ranges": "bytes",
				"Content-Range": `bytes */${headObj.size}`,
			},
		});
	}

	const obj = await bucket.get(key, {
		range: { offset: resolved.offset, length: resolved.length },
	});
	if (!obj) {
		return Response.json({ error: "Media object not found" }, { status: 404 });
	}

	const headers = buildMediaHeaders(obj);
	headers.set("Content-Range", `bytes ${resolved.start}-${resolved.end}/${headObj.size}`);
	headers.set("Content-Length", String(resolved.length));

	return new Response(request.method === "HEAD" ? null : obj.body, {
		status: 206,
		headers,
	});
}

function buildMediaHeaders(obj: R2Object): Headers {
	const headers = new Headers();
	obj.writeHttpMetadata(headers);
	if (!headers.has("Content-Type")) {
		headers.set("Content-Type", inferContentType(obj.key));
	}
	headers.set("Accept-Ranges", "bytes");
	if (obj.httpEtag) {
		headers.set("ETag", obj.httpEtag);
	}
	if (!headers.has("Cache-Control")) {
		headers.set("Cache-Control", "private, max-age=3600");
	}
	return headers;
}

function inferContentType(key: string): string {
	const lower = key.toLowerCase();
	if (lower.endsWith(".mp4")) return "video/mp4";
	if (lower.endsWith(".webm")) return "video/webm";
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".json")) return "application/json";
	if (lower.endsWith(".log") || lower.endsWith(".txt")) return "text/plain; charset=utf-8";
	return "application/octet-stream";
}
