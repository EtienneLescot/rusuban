import type { NormalizedPr, RepoLocksConfig } from "@rusuban/protocol";

const OWN_FOLDER = /^\.rusuban(\/|$)/;

export function isRulesPr(pr: Pick<NormalizedPr, "files">): boolean {
	return pr.files.some((f) => OWN_FOLDER.test(f.path));
}

export function globToRegExp(glob: string): RegExp {
	const g = glob.includes("/") ? glob.replace(/^\//, "") : `**/${glob}`;
	let re = "";
	for (let i = 0; i < g.length; i++) {
		const c = g[i];
		if (c === "*" && g[i + 1] === "*") {
			if (g[i + 2] === "/") {
				re += "(?:.*/)?";
				i += 2;
			} else {
				re += ".*";
				i += 1;
			}
		} else if (c === "*") {
			re += "[^/]*";
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += (c ?? "").replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${re}$`);
}

export function makeGlobMatcher(globs?: readonly string[]): (path: string) => boolean {
	const compiled = (globs ?? []).map(globToRegExp);
	return (p: string) => compiled.some((r) => r.test(p));
}

const isNonEmptyStringArray = (v: unknown): v is string[] =>
	Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);

const isPositiveInt = (v: unknown): v is number =>
	typeof v === "number" && Number.isInteger(v) && v > 0;

/**
 * Strict fail-closed validation of `.rusuban/locks.json`.
 * Any typo or invalid field returns `locks: null` + non-empty `errors`, halting autonomous merges.
 */
export function validateLocksConfig(text: string): {
	locks: RepoLocksConfig | null;
	errors: string[];
} {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		return {
			locks: null,
			errors: [`locks.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`],
		};
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { locks: null, errors: ["locks.json must be an object"] };
	}

	const obj = raw as Record<string, unknown>;
	const validators: Record<string, (v: unknown) => true | string> = {
		mergeMethod: (v) =>
			(typeof v === "string" && ["merge", "squash", "rebase"].includes(v)) ||
			'must be "merge", "squash" or "rebase"',
		lockedPaths: (v) => isNonEmptyStringArray(v) || "must be a list of non-empty strings",
		sizeExempt: (v) => isNonEmptyStringArray(v) || "must be a list of non-empty strings",
		requiredChecks: (v) => isNonEmptyStringArray(v) || "must be a list of non-empty strings",
		ignoredChecks: (v) => isNonEmptyStringArray(v) || "must be a list of non-empty strings",
		requiredReviewers: (v) => isNonEmptyStringArray(v) || "must be a list of non-empty strings",
		maxLines: (v) => isPositiveInt(v) || "must be a positive integer",
		maxFiles: (v) => isPositiveInt(v) || "must be a positive integer",
		evidence: (v) =>
			(Array.isArray(v) &&
				v.every((e) => {
					if (!e || typeof e !== "object") return false;
					const rec = e as Record<string, unknown>;
					return (
						isNonEmptyStringArray(rec.paths) &&
						rec.paths.length > 0 &&
						typeof rec.what === "string" &&
						rec.what.trim().length > 0
					);
				})) ||
			"must be a list of { paths: [globs], what: text }",
	};

	const errors: string[] = [];
	for (const [k, v] of Object.entries(obj)) {
		const check = validators[k];
		const verdict = check
			? check(v)
			: `is not a known field (${Object.keys(validators).join(", ")})`;
		if (verdict !== true) {
			errors.push(`locks.json: ${k} ${verdict}`);
		}
	}

	const reqList = Array.isArray(obj.requiredChecks) ? (obj.requiredChecks as string[]) : [];
	const ignList = Array.isArray(obj.ignoredChecks) ? (obj.ignoredChecks as string[]) : [];
	const both = reqList.filter((n) => ignList.includes(n));
	if (both.length > 0) {
		errors.push(`locks.json: ${both.join(", ")} both required and ignored`);
	}

	return errors.length > 0
		? { locks: null, errors }
		: { locks: obj as RepoLocksConfig, errors: [] };
}

export function sizeOfPr(
	pr: Pick<NormalizedPr, "files">,
	locks: RepoLocksConfig = {},
): { lines: number; files: number } {
	const exempt = makeGlobMatcher(locks.sizeExempt);
	const counted = pr.files.filter((f) => !exempt(f.path));
	return {
		lines: counted.reduce((sum, f) => sum + f.additions + f.deletions, 0),
		files: counted.length,
	};
}

export function matchedEvidenceZones(
	pr: Pick<NormalizedPr, "files">,
	locks: RepoLocksConfig = {},
): Array<{ paths: string[]; what: string }> {
	const exempt = makeGlobMatcher(locks.sizeExempt);
	return (locks.evidence ?? []).filter((zone) => {
		const inZone = makeGlobMatcher(zone.paths);
		return pr.files.some((f) => !exempt(f.path) && inZone(f.path));
	});
}
