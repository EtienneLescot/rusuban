# Rusuban Cloud and Runners

Rusuban Cloud extends the local Rusuban daemon (`src/`) into a distributed, MIT-licensed architecture across four standalone workspace packages under `packages/`:

| Package | Role | Runtime |
|---|---|---|
| [`@rusuban/protocol`](../packages/protocol/package.json) | Shared TypeScript + Zod contracts, FR-091 / FR-063 guards, JSON-RPC 2.0 wire schemas, CTRF-compatible evidence bundles, MCP role profiles, and deterministic RC gate evaluation (`evaluateRcGate`). | Any JS runtime (Workers, Node.js, browser) |
| [`@rusuban/cloud`](../packages/cloud/package.json) | MCP-native control plane on Cloudflare Workers (`FleetCoordinatorDO`, `ProjectDO`, `RunDO`), D1 SQLite schema, R2 streaming media & Range playback, OpenAPI 3.1 REST API, and role-scoped Streamable HTTP `/mcp`. | Cloudflare Workers |
| [`@rusuban/web`](../packages/web/package.json) | Single-page dashboard covering Workflow, Runners & machines, Quality Control (Refract, E2E computer-use, 3-OS synchronized `<video>` evidence viewer), and RC & Promotion. | Browser (static assets in `packages/web/dist`) |
| [`@rusuban/runner`](../packages/runner/package.json) | Outbound-WSS supervisor daemon (`rusuban-supervisor`), active-session GUI agent (`rusuban-gui-agent`), ACP harness launcher, FFmpeg/SSIM capture pipeline, and root bootstrap scripts for macOS, Linux, and Windows. | Node.js 22+ |

## Architecture overview

1. **Workflow & Human Authority (FR-091)**
   - Features progress through `discovery -> mockup -> spec -> dev -> ci -> qa_critical -> rc -> delivered` under tier-aware deterministic gates (`evaluateFeatureGate`).
   - Decision cards and RC waivers can **only** be approved by a human owner (`actor.kind === "human"`) via the dashboard, CLI, or human-authenticated API — never through MCP or by an agent (`Fr091ViolationError`).

2. **Machines & Runners**
   - Runners connect **outbound** over WebSockets (`/ws/runner`) to `FleetCoordinatorDO` using signed runner tokens (no inbound SSH or Tailscale ports required).
   - Trust modes (`dedicated-qa`, `ephemeral-vm`, `personal`) enforce strict isolation: privileged `supervisor.*` operations require `dedicated-qa` or `ephemeral-vm` with `root-daemon`, while `personal` machines reject root operations and require a human-approved `desktop_lease` card (FR-063).
   - `acp.start` spawns standard ACP harnesses (`codex`, `claude`, `opencode`) in isolated git worktrees with role-scoped Remote MCP access.

3. **Quality Control & Evidence**
   - Unified `EvidenceBundleSchema` captures Refract parity runs, outer-loop computer-use E2E reviews, dev probes, and CI results with CTRF summaries, R2 artifact keys, `ffprobe` / SSIM metrics, and timestamped critical-review defects.
   - Holdout scenarios (`HoldoutScenarioSchema`) are isolated from `dev` and `discovery` MCP roles via `filterCatalogForRole` and `redactEvidenceForRole`.

4. **RC Qualification & Smart Carry-Over**
   - `evaluateRcGate` deterministically verifies binary SHA-256 digests per platform, enforces fresh `P0` and `smoke-core` passes, invalidates scenarios whose `watchPaths` match `changedFiles` (`STALE`), carries over untouched passing `P1`/`P2`/`P3` checks from `rc.(N-1)` (`CARRIED_OVER`), and applies non-expired human-signed waivers on non-blocker gates.

## Local development

Install workspace dependencies from the repository root using npm:

```bash
npm install
```

Run checks per package:

```bash
npm --workspace=@rusuban/protocol run build && npm --workspace=@rusuban/protocol test
npm --workspace=@rusuban/cloud run typecheck && npm --workspace=@rusuban/cloud test
npm --workspace=@rusuban/runner run build && npm --workspace=@rusuban/runner test
npm --workspace=@rusuban/web run build && npm --workspace=@rusuban/web test
```

All configuration (Cloudflare account/zone, domains, Access JWKS, R2/D1 bindings, and OTA signing keys) is supplied through environment variables and deployment config — no personal identifiers or credentials belong in tracked source files.
