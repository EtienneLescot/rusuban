import type { RunStatus } from "../types/factory";

export function isRunCancellable(status: RunStatus): boolean {
	return status === "running" || status === "STALLED";
}

export function getRunStatusTagClass(status: RunStatus): string {
	switch (status) {
		case "PASS":
			return "green";
		case "WARN":
			return "amber";
		case "FAIL":
			return "red";
		case "STALLED":
			return "stalled";
		case "running":
			return "blue";
		case "cancelled":
			return "cancelled";
		default:
			return "";
	}
}

export function formatRunStatusLabel(status: RunStatus): string {
	if (status === "STALLED") return "STALLED";
	if (status === "running") return "En cours";
	if (status === "queued") return "En file";
	if (status === "cancelled") return "Annulé";
	return status;
}

export function formatDurationShort(durationSec: number): string {
	const safe = Math.max(0, Math.round(Number(durationSec) || 0));
	if (safe < 60) return `${safe}s`;
	const mins = Math.floor(safe / 60);
	const secs = safe % 60;
	return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}
