export interface GitHubAppManifest {
	name: string;
	url: string;
	hook_attributes: {
		url: string;
		active: boolean;
	};
	redirect_url: string;
	callback_urls: string[];
	public: boolean;
	default_permissions: Record<string, "read" | "write">;
	default_events: string[];
}

export interface GitHubAppConversionResult {
	id: number;
	slug: string;
	name: string;
	client_id: string;
	client_secret: string;
	webhook_secret: string;
	pem: string;
	html_url: string;
}

/**
 * Generates the official GitHub App Manifest payload for 1-click self-hosted installation
 * (https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).
 */
export function buildGitHubAppManifest(options: {
	origin: string;
	appName?: string;
	publicApp?: boolean;
}): GitHubAppManifest {
	const origin = options.origin.replace(/\/+$/, "");
	return {
		name: options.appName?.trim() || "Rusuban Cloud",
		url: origin,
		hook_attributes: {
			url: `${origin}/api/v1/webhooks/github`,
			active: true,
		},
		redirect_url: `${origin}/api/v1/plugins/github/callback`,
		callback_urls: [`${origin}/api/v1/plugins/github/callback`],
		// Public by default so a single GitHub App can be installed across a personal account
		// AND multiple GitHub organizations (selecting exact repos per org). Rusuban Cloud
		// ignores webhooks for any repo not explicitly registered in the user's workspace.
		public: options.publicApp ?? true,
		default_permissions: {
			metadata: "read",
			contents: "read",
			issues: "write",
			pull_requests: "write",
			checks: "read",
			statuses: "read",
			actions: "write",
			administration: "read",
		},
		default_events: [
			"issues",
			"issue_comment",
			"pull_request",
			"pull_request_review",
			"pull_request_review_comment",
			"check_suite",
			"check_run",
			"status",
			"push",
			"release",
			"workflow_run",
		],
	};
}

export async function exchangeGitHubAppManifestCode(
	code: string,
	options: { apiBaseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<GitHubAppConversionResult> {
	const apiBase = (options.apiBaseUrl ?? "https://api.github.com").replace(/\/+$/, "");
	const fetchFn = options.fetchImpl ?? ((input, init) => fetch(input, init));
	const res = await fetchFn(`${apiBase}/app-manifests/${encodeURIComponent(code)}/conversions`, {
		method: "POST",
		headers: {
			Accept: "application/vnd.github+json",
			"User-Agent": "rusuban-cloud",
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	if (!res.ok) {
		const txt = await res.text().catch(() => "");
		throw new Error(
			`GitHub App manifest conversion failed (HTTP ${res.status}): ${txt.slice(0, 200)}`,
		);
	}
	return (await res.json()) as GitHubAppConversionResult;
}
