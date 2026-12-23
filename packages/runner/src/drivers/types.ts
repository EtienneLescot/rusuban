import type { DesktopRpcMethod } from "../protocol-bridge.js";

export interface DesktopToolContentItem {
	type: "text" | "image";
	text?: string;
	mimeType?: string;
	data?: string;
}

export interface DesktopToolResult {
	isError?: boolean;
	content: DesktopToolContentItem[];
	structuredContent?: Record<string, unknown>;
}

export interface TrajectoryWaypoint {
	x: number;
	y: number;
	delayMs?: number;
}

export interface DragTrajectoryArgs {
	points?: TrajectoryWaypoint[];
	start_x?: number;
	start_y?: number;
	end_x?: number;
	end_y?: number;
	duration_ms?: number;
	steps?: number;
	button?: "left" | "right" | "middle";
}

export interface InterpolatedStep {
	x: number;
	y: number;
	delayMs: number;
}

export function interpolateTrajectory(args: DragTrajectoryArgs): InterpolatedStep[] {
	if (Array.isArray(args.points) && args.points.length >= 2) {
		const totalDuration = Math.max(0, args.duration_ms ?? 300);
		const defaultStepDelay = Math.max(5, Math.round(totalDuration / (args.points.length - 1)));
		return args.points.map((pt, idx) => ({
			x: Math.round(pt.x),
			y: Math.round(pt.y),
			delayMs: idx === 0 ? 0 : Math.max(0, pt.delayMs ?? defaultStepDelay),
		}));
	}

	if (
		typeof args.start_x === "number" &&
		typeof args.start_y === "number" &&
		typeof args.end_x === "number" &&
		typeof args.end_y === "number"
	) {
		const steps = Math.max(2, Math.min(240, Math.round(args.steps ?? 24)));
		const durationMs = Math.max(20, Math.min(30_000, Math.round(args.duration_ms ?? 400)));
		const stepDelay = Math.max(1, Math.round(durationMs / steps));
		const result: InterpolatedStep[] = [
			{ x: Math.round(args.start_x), y: Math.round(args.start_y), delayMs: 0 },
		];
		for (let i = 1; i <= steps; i++) {
			const ratio = i / steps;
			result.push({
				x: Math.round(args.start_x + (args.end_x - args.start_x) * ratio),
				y: Math.round(args.start_y + (args.end_y - args.start_y) * ratio),
				delayMs: stepDelay,
			});
		}
		return result;
	}

	throw new Error(
		"drag_trajectory/scrub requires either points (>= 2 waypoints) or start_x/start_y/end_x/end_y.",
	);
}

export interface DesktopDriver {
	readonly backendName: string;
	call(action: DesktopRpcMethod, args?: Record<string, unknown>): Promise<DesktopToolResult>;
	close(): Promise<void>;
}
