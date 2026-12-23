import { type ChildProcess, spawn } from "node:child_process";
import type { TrustMode, VncTunnelParams, VncTunnelResult } from "./protocol-bridge.js";
import { assertRootControlAllowed } from "./trust.js";

export type SpawnTunnelFn = (command: string, args: string[]) => ChildProcess;

export class VncTunnelManager {
	private child: ChildProcess | null = null;
	private activeProtocol: "vnc" | "rdp" = "vnc";
	private activePort = 5900;
	private activeHostname: string | undefined;
	private expiresAt: string | undefined;
	private ttlTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly spawnFn: SpawnTunnelFn = (cmd, args) =>
			spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }),
	) {}

	async handle(trust: TrustMode, params: VncTunnelParams): Promise<VncTunnelResult> {
		assertRootControlAllowed(trust, "supervisor.vnc_tunnel");

		const protocol = params.protocol ?? this.activeProtocol;
		const port = params.localPort ?? (protocol === "rdp" ? 3389 : 5900);
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new Error(`Invalid localPort: ${port}`);
		}

		if (params.action === "status") {
			return {
				ok: true,
				running: this.child !== null && !this.child.killed,
				protocol: this.activeProtocol,
				localEndpoint: `127.0.0.1:${this.activePort}`,
				hostname: this.activeHostname,
				expiresAt: this.expiresAt,
				details: this.child ? "cloudflared VNC/RDP tunnel is active" : "Tunnel is stopped",
			};
		}

		if (params.action === "stop") {
			this.stopInternal();
			return {
				ok: true,
				running: false,
				protocol,
				localEndpoint: `127.0.0.1:${port}`,
				details: "cloudflared VNC/RDP tunnel stopped",
			};
		}

		// Always bind strictly to loopback (127.0.0.1) behind Cloudflare Access Browser Rendering.
		this.stopInternal();

		const args = ["tunnel", "--no-autoupdate"];
		if (params.tunnelToken) {
			args.push("run", "--token", params.tunnelToken);
		} else {
			const urlScheme = protocol === "rdp" ? "rdp" : "tcp";
			args.push("--url", `${urlScheme}://127.0.0.1:${port}`);
			if (params.hostname) {
				args.push("--hostname", params.hostname);
			}
		}

		const proc = this.spawnFn("cloudflared", args);
		this.child = proc;
		this.activeProtocol = protocol;
		this.activePort = port;
		this.activeHostname = params.hostname;

		proc.once("exit", () => {
			if (this.child === proc) {
				this.child = null;
				this.expiresAt = undefined;
				if (this.ttlTimer) {
					clearTimeout(this.ttlTimer);
					this.ttlTimer = null;
				}
			}
		});

		const ttl = params.ttlSeconds ?? 900;
		if (ttl > 0) {
			this.expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
			this.ttlTimer = setTimeout(() => this.stopInternal(), ttl * 1000);
			this.ttlTimer.unref?.();
		} else {
			this.expiresAt = undefined;
		}

		return {
			ok: true,
			running: true,
			protocol,
			localEndpoint: `127.0.0.1:${port}`,
			hostname: params.hostname,
			expiresAt: this.expiresAt,
			details: `Started loopback-only cloudflared ${protocol.toUpperCase()} tunnel (127.0.0.1:${port})`,
		};
	}

	stopInternal(): void {
		if (this.ttlTimer) {
			clearTimeout(this.ttlTimer);
			this.ttlTimer = null;
		}
		if (this.child && !this.child.killed) {
			this.child.kill("SIGTERM");
		}
		this.child = null;
		this.expiresAt = undefined;
	}
}
