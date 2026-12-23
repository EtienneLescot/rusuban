import type { MouseEvent } from "react";
import type { PillarId, QualitySubTab } from "../types/factory";

export interface DashboardRouteState {
	projectId?: string;
	intentRef?: string;
	pillar: PillarId;
	qualitySubTab: QualitySubTab;
	bundleId?: string;
	releaseTag?: string;
	seekSec: number | null;
	demo: boolean;
}

function safeDecode(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

export function parseDashboardLocation(pathname: string, search: string): DashboardRouteState {
	const params = new URLSearchParams(search);
	const demoParam = params.get("demo");
	const demo = demoParam === "1" || demoParam === "true";
	const rawSeek = params.get("t");
	const parsedSeek = rawSeek !== null && rawSeek !== "" ? Number(rawSeek) : Number.NaN;
	const seekSec = Number.isFinite(parsedSeek) && parsedSeek >= 0 ? parsedSeek : null;
	const queryIntent = params.get("intent")?.trim() || undefined;

	const segments = pathname
		.split("/")
		.filter(Boolean)
		.map((s) => safeDecode(s));

	let projectId: string | undefined;
	let rest = segments;

	if (segments[0] === "p" && segments[1]) {
		projectId = segments[1];
		rest = segments.slice(2);
	}

	let pillar: PillarId = "workflow";
	let qualitySubTab: QualitySubTab = "evidence";
	let intentRef: string | undefined = queryIntent;
	let bundleId: string | undefined;
	let releaseTag: string | undefined;

	const head = rest[0];
	if (head === "intents" && rest[1]) {
		pillar = "workflow";
		intentRef = rest[1];
	} else if (head === "workflow") {
		pillar = "workflow";
		if (rest[1]) {
			intentRef = rest[1];
		}
	} else if (head === "runners") {
		pillar = "runners";
	} else if (head === "quality") {
		pillar = "quality";
		const sub = rest[1];
		if (sub === "refract" || sub === "e2e" || sub === "evidence") {
			qualitySubTab = sub;
		}
		if (qualitySubTab === "evidence" && rest[2]) {
			bundleId = rest.slice(2).join("/");
		}
	} else if (head === "releases" || head === "rc") {
		pillar = "rc";
		if (rest[1]) {
			releaseTag = rest[1];
		}
	} else if (head === "plugins" || head === "settings") {
		pillar = "plugins";
	}

	return {
		projectId,
		intentRef,
		pillar,
		qualitySubTab,
		bundleId,
		releaseTag,
		seekSec,
		demo,
	};
}

export function buildDashboardHref(route: DashboardRouteState): string {
	const projectSegment = route.projectId ? `/p/${encodeURIComponent(route.projectId)}` : "";
	let path = `${projectSegment}/workflow`;
	const params = new URLSearchParams();

	if (route.pillar === "workflow") {
		if (route.intentRef) {
			path = `${projectSegment}/intents/${encodeURIComponent(route.intentRef)}`;
		} else {
			path = `${projectSegment}/workflow`;
		}
	} else if (route.pillar === "runners") {
		path = `${projectSegment}/runners`;
		if (route.intentRef) params.set("intent", route.intentRef);
	} else if (route.pillar === "quality") {
		if (route.qualitySubTab === "evidence" && route.bundleId) {
			path = `${projectSegment}/quality/evidence/${encodeURIComponent(route.bundleId)}`;
		} else {
			path = `${projectSegment}/quality/${route.qualitySubTab}`;
		}
		if (route.intentRef) params.set("intent", route.intentRef);
		if (route.qualitySubTab === "evidence" && route.seekSec !== null && route.seekSec > 0) {
			params.set("t", route.seekSec.toFixed(1));
		}
	} else if (route.pillar === "rc") {
		path = route.releaseTag
			? `${projectSegment}/releases/${encodeURIComponent(route.releaseTag)}`
			: `${projectSegment}/releases`;
		if (route.intentRef) params.set("intent", route.intentRef);
	} else if (route.pillar === "plugins") {
		path = `${projectSegment}/plugins`;
	}

	if (route.demo) {
		params.set("demo", "1");
	}
	const qs = params.toString();
	return qs ? `${path}?${qs}` : path;
}

export function isModifiedNavigationClick(event: MouseEvent): boolean {
	return event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0;
}
