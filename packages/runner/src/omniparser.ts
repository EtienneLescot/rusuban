import type { FetchLike } from "./installer.js";

export interface OmniParserElement {
	id: number;
	type: string;
	label: string;
	bbox: [number, number, number, number];
	center: { x: number; y: number };
	interactivity: boolean;
	confidence?: number;
}

export interface OmniParserResult {
	elements: OmniParserElement[];
	latencyMs: number;
	annotatedImageBase64?: string;
}

export interface OmniParserConfig {
	endpointUrl: string;
	apiKey?: string;
	boxThreshold?: number;
	iouThreshold?: number;
	fetch?: FetchLike;
}

interface RawOmniElement {
	type?: string;
	content?: string;
	label?: string;
	bbox?: [number, number, number, number];
	interactivity?: boolean;
	confidence?: number;
}

export class OmniParserClient {
	private readonly fetchImpl: FetchLike;

	constructor(private readonly config: OmniParserConfig) {
		this.fetchImpl = config.fetch ?? globalThis.fetch;
	}

	async parse(
		imageBase64: string,
		imageSize: { width: number; height: number },
	): Promise<OmniParserResult> {
		const url = `${this.config.endpointUrl.replace(/\/+$/, "")}/parse`;
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (this.config.apiKey) {
			headers.Authorization = `Bearer ${this.config.apiKey}`;
		}

		const started = Date.now();
		const res = await this.fetchImpl(url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				base64_image: imageBase64,
				box_threshold: this.config.boxThreshold ?? 0.05,
				iou_threshold: this.config.iouThreshold ?? 0.1,
			}),
		});
		if (!res.ok) {
			throw new Error(`OmniParser request failed (${res.status} ${res.statusText})`);
		}

		const data = (await res.json()) as {
			parsed_content_list?: RawOmniElement[];
			som_image_base64?: string;
			latency?: number;
		};

		const elements: OmniParserElement[] = (data.parsed_content_list ?? []).map((item, index) => {
			const rawBox = item.bbox ?? [0, 0, 0, 0];
			const isNormalized = rawBox.every((v) => v >= 0 && v <= 1);
			const x1 = isNormalized ? Math.round(rawBox[0] * imageSize.width) : Math.round(rawBox[0]);
			const y1 = isNormalized ? Math.round(rawBox[1] * imageSize.height) : Math.round(rawBox[1]);
			const x2 = isNormalized ? Math.round(rawBox[2] * imageSize.width) : Math.round(rawBox[2]);
			const y2 = isNormalized ? Math.round(rawBox[3] * imageSize.height) : Math.round(rawBox[3]);

			return {
				id: index,
				type: item.type ?? "unknown",
				label: (item.content ?? item.label ?? "").trim(),
				bbox: [x1, y1, x2, y2],
				center: {
					x: Math.round((x1 + x2) / 2),
					y: Math.round((y1 + y2) / 2),
				},
				interactivity: item.interactivity ?? true,
				confidence: item.confidence,
			};
		});

		return {
			elements,
			latencyMs: data.latency ?? Date.now() - started,
			annotatedImageBase64: data.som_image_base64,
		};
	}
}

export function findOmniElement(
	result: OmniParserResult,
	query: string,
): OmniParserElement | undefined {
	const needle = query.trim().toLowerCase();
	return (
		result.elements.find((el) => el.label.toLowerCase() === needle) ??
		result.elements.find((el) => el.label.toLowerCase().includes(needle))
	);
}
