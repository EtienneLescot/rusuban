import crypto from "node:crypto";
import fs from "node:fs";

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export function normalizeSha256(value: string): string {
	const normalized = value.trim().toLowerCase();
	if (!SHA256_HEX_RE.test(normalized)) {
		throw new Error(`Invalid SHA-256 hex digest: "${value}"`);
	}
	return normalized;
}

export function computeBufferSha256(data: Uint8Array | string): string {
	return crypto.createHash("sha256").update(data).digest("hex");
}

export function computeFileSha256(filePath: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash("sha256");
		const stream = fs.createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}

export function timingSafeEqualHex(aHex: string, bHex: string): boolean {
	const a = Buffer.from(aHex, "hex");
	const b = Buffer.from(bHex, "hex");
	if (a.length === 0 || a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

export async function verifyFileSha256(
	filePath: string,
	expectedSha256: string,
): Promise<{ ok: boolean; actual: string; expected: string }> {
	const expected = normalizeSha256(expectedSha256);
	const actual = await computeFileSha256(filePath);
	return {
		ok: timingSafeEqualHex(actual, expected),
		actual,
		expected,
	};
}

export function signRunnerPayload(payload: string, secret: string): string {
	return crypto.createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

export function verifyRunnerSignature(
	payload: string,
	signatureHex: string,
	secret: string,
): boolean {
	if (!/^[a-f0-9]{64}$/i.test(signatureHex.trim())) return false;
	const expected = signRunnerPayload(payload, secret);
	return timingSafeEqualHex(signatureHex.trim().toLowerCase(), expected);
}

export function verifyEd25519Signature(
	data: Uint8Array | string,
	signatureBase64: string,
	publicKeyPem: string,
): boolean {
	const payload = typeof data === "string" ? Buffer.from(data, "utf8") : data;
	const sig = Buffer.from(signatureBase64, "base64");
	return crypto.verify(null, payload, publicKeyPem, sig);
}
