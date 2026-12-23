import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { JsonRpcId, JsonRpcResponse } from "./protocol-bridge.js";
import { isJsonRpcRequest, isJsonRpcResponse } from "./protocol-bridge.js";

export function defaultIpcEndpoint(platform: NodeJS.Platform = process.platform): string {
	if (platform === "win32") {
		return "\\\\.\\pipe\\RusubanRunnerGUI";
	}
	if (platform === "darwin") {
		return "/var/run/rusuban/gui-agent.sock";
	}
	return "/run/rusuban/gui-agent.sock";
}

export type IpcHandler = (
	method: string,
	params: Record<string, unknown>,
) => Promise<unknown> | unknown;

export class IpcServer {
	private server: net.Server | null = null;
	private sockets = new Set<net.Socket>();

	constructor(
		private readonly endpoint: string,
		private readonly handler: IpcHandler,
	) {}

	async start(): Promise<void> {
		if (!this.endpoint.startsWith("\\\\.\\pipe\\")) {
			await fsp.mkdir(path.dirname(this.endpoint), { recursive: true, mode: 0o755 });
			await fsp.rm(this.endpoint, { force: true });
		}

		await new Promise<void>((resolve, reject) => {
			const srv = net.createServer((socket) => {
				this.sockets.add(socket);
				socket.on("close", () => this.sockets.delete(socket));
				const rl = readline.createInterface({ input: socket, crlfDelay: Infinity });
				rl.on("line", (line) => {
					if (!line.trim()) return;
					void this.handleLine(socket, line);
				});
			});
			srv.once("error", reject);
			srv.listen(this.endpoint, () => {
				this.server = srv;
				if (!this.endpoint.startsWith("\\\\.\\pipe\\") && fs.existsSync(this.endpoint)) {
					// Allow root supervisor and gui-agent user to communicate over the socket
					fs.chmodSync(this.endpoint, 0o660);
				}
				resolve();
			});
		});
	}

	private async handleLine(socket: net.Socket, line: string): Promise<void> {
		let id: JsonRpcId = 0;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (!isJsonRpcRequest(parsed)) {
				this.writeJson(socket, {
					jsonrpc: "2.0",
					id,
					error: { code: -32600, message: "Invalid JSON-RPC request" },
				});
				return;
			}
			id = parsed.id;
			const result = await this.handler(parsed.method, parsed.params ?? {});
			this.writeJson(socket, { jsonrpc: "2.0", id, result });
		} catch (error) {
			const err = error as { code?: number; message?: string };
			this.writeJson(socket, {
				jsonrpc: "2.0",
				id,
				error: {
					code: typeof err.code === "number" ? err.code : -32000,
					message: err.message ?? String(error),
				},
			});
		}
	}

	private writeJson(socket: net.Socket, payload: JsonRpcResponse): void {
		if (!socket.destroyed && socket.writable) {
			socket.write(`${JSON.stringify(payload)}\n`);
		}
	}

	async stop(): Promise<void> {
		for (const socket of this.sockets) {
			socket.destroy();
		}
		this.sockets.clear();
		if (this.server) {
			const srv = this.server;
			this.server = null;
			await new Promise<void>((resolve) => srv.close(() => resolve()));
		}
		if (!this.endpoint.startsWith("\\\\.\\pipe\\")) {
			await fsp.rm(this.endpoint, { force: true }).catch(() => {});
		}
	}
}

export class IpcClient {
	private socket: net.Socket | null = null;
	private nextId = 0;
	private pending = new Map<
		JsonRpcId,
		{ resolve: (value: unknown) => void; reject: (err: Error) => void }
	>();

	constructor(private readonly endpoint: string = defaultIpcEndpoint()) {}

	async connect(timeoutMs = 5000): Promise<void> {
		if (this.socket && !this.socket.destroyed) return;
		await new Promise<void>((resolve, reject) => {
			const sock = net.createConnection(this.endpoint);
			const timer = setTimeout(() => {
				sock.destroy();
				reject(new Error(`Timed out connecting to GUI agent IPC at ${this.endpoint}`));
			}, timeoutMs);

			sock.once("error", (err) => {
				clearTimeout(timer);
				reject(err);
			});
			sock.once("connect", () => {
				clearTimeout(timer);
				this.socket = sock;
				const rl = readline.createInterface({ input: sock, crlfDelay: Infinity });
				rl.on("line", (line) => {
					if (!line.trim()) return;
					try {
						const msg = JSON.parse(line) as unknown;
						if (!isJsonRpcResponse(msg) || msg.id === null) return;
						const entry = this.pending.get(msg.id);
						if (!entry) return;
						this.pending.delete(msg.id);
						if ("error" in msg) {
							entry.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
						} else {
							entry.resolve(msg.result);
						}
					} catch {
						// ignore malformed line
					}
				});
				sock.once("close", () => {
					this.socket = null;
					for (const entry of this.pending.values()) {
						entry.reject(new Error("GUI agent IPC socket closed"));
					}
					this.pending.clear();
				});
				resolve();
			});
		});
	}

	async call<T = unknown>(
		method: string,
		params: Record<string, unknown> = {},
		timeoutMs = 30_000,
	): Promise<T> {
		await this.connect(Math.min(timeoutMs, 5000));
		const sock = this.socket;
		if (!sock || sock.destroyed) {
			throw new Error("GUI agent IPC is not connected");
		}
		const id = ++this.nextId;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`IPC call timed out (${method})`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (v) => {
					clearTimeout(timer);
					resolve(v as T);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			sock.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
		});
	}

	close(): void {
		if (this.socket) {
			this.socket.destroy();
			this.socket = null;
		}
	}
}

export function fallbackUserIpcEndpoint(): string {
	return path.join(os.homedir(), "rusuban", "runner", "gui-agent.sock");
}
