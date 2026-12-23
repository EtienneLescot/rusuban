import type { ExecFn } from "./capabilities.js";
import { defaultExec, mapNodePlatform } from "./capabilities.js";
import { CuaDriverAdapter } from "./drivers/cua-adapter.js";
import { NativeDesktopDriver } from "./drivers/native-driver.js";
import type { DesktopDriver, DesktopToolResult } from "./drivers/types.js";
import { defaultIpcEndpoint, IpcServer } from "./ipc.js";
import { OmniParserClient } from "./omniparser.js";
import type { DesktopRpcMethod, RunnerOs, TccReadiness } from "./protocol-bridge.js";
import { runRefractCapture } from "./refract-runner.js";

export interface GuiAgentConfig {
	ipcEndpoint?: string;
	os?: RunnerOs;
	preferCua?: boolean;
	cuaAvailable?: boolean;
	cuaBin?: string;
	macosGuiBinary?: string;
	macosGuiSocket?: string;
	omniparserUrl?: string;
	omniparserApiKey?: string;
	exec?: ExecFn;
	nativeDriver?: DesktopDriver;
	cuaDriver?: DesktopDriver;
}

export class RusubanGuiAgent {
	readonly ipcEndpoint: string;
	private readonly osName: RunnerOs;
	private readonly nativeDriver: DesktopDriver;
	private readonly cuaDriver: DesktopDriver | null;
	private readonly omniparser: OmniParserClient | null;
	private readonly exec: ExecFn;
	private readonly preferCua: boolean;
	private readonly ipcServer: IpcServer;

	constructor(config: GuiAgentConfig = {}) {
		this.osName = config.os ?? mapNodePlatform();
		this.ipcEndpoint = config.ipcEndpoint ?? defaultIpcEndpoint();
		this.exec = config.exec ?? defaultExec;
		this.preferCua = Boolean(config.preferCua);

		this.nativeDriver =
			config.nativeDriver ??
			new NativeDesktopDriver({
				os: this.osName,
				macosGuiBinary: config.macosGuiBinary,
				macosGuiSocket: config.macosGuiSocket,
				exec: this.exec,
			});

		this.cuaDriver =
			config.cuaDriver ??
			(config.cuaAvailable || config.preferCua || config.cuaBin
				? new CuaDriverAdapter({ cuaBin: config.cuaBin, exec: this.exec })
				: null);

		this.omniparser = config.omniparserUrl
			? new OmniParserClient({
					endpointUrl: config.omniparserUrl,
					apiKey: config.omniparserApiKey,
				})
			: null;

		this.ipcServer = new IpcServer(this.ipcEndpoint, (method, params) =>
			this.handleIpc(method, params),
		);
	}

	async start(): Promise<void> {
		await this.ipcServer.start();
	}

	async stop(): Promise<void> {
		await this.ipcServer.stop();
		await this.nativeDriver.close();
		await this.cuaDriver?.close();
	}

	async probeTcc(): Promise<TccReadiness> {
		if (this.osName !== "macos") {
			return { screenRecording: true, accessibility: true };
		}
		try {
			const res = await this.nativeDriver.call("doctor", {});
			const text = res.content.find((c) => c.type === "text")?.text ?? "{}";
			const parsed = JSON.parse(text) as {
				screenRecording?: boolean;
				accessibility?: boolean;
			};
			return {
				screenRecording: Boolean(parsed.screenRecording),
				accessibility: Boolean(parsed.accessibility),
			};
		} catch {
			return { screenRecording: false, accessibility: false };
		}
	}

	async handleIpc(method: string, params: Record<string, unknown>): Promise<unknown> {
		if (method === "tcc.status") {
			return this.probeTcc();
		}

		if (method === "omniparser.parse") {
			if (!this.omniparser) {
				throw new Error("OmniParser v2 endpoint is not configured on this GUI agent.");
			}
			const imageBase64 = String(params.imageBase64 ?? "");
			const width = Number(params.width ?? 1280);
			const height = Number(params.height ?? 720);
			return this.omniparser.parse(imageBase64, { width, height });
		}

		if (method === "desktop.rpc") {
			const action = String(params.action ?? "") as DesktopRpcMethod;
			const args =
				typeof params.args === "object" && params.args !== null
					? (params.args as Record<string, unknown>)
					: {};

			if (action === "parity_capture") {
				return runRefractCapture(
					{
						projectDir: String(args.project_dir ?? args.projectDir ?? process.cwd()),
						outputDir: String(args.output_dir ?? args.outputDir ?? "/tmp/refract-out"),
						platform: (args.platform as RunnerOs | undefined) ?? this.osName,
						sequences: Boolean(args.sequences),
						states: typeof args.states === "string" ? args.states : undefined,
						filter: typeof args.filter === "string" ? args.filter : undefined,
						uploadUrls:
							typeof args.upload_urls === "object" && args.upload_urls !== null
								? (args.upload_urls as Record<string, string>)
								: undefined,
					},
					{ exec: this.exec },
				);
			}

			const useCua =
				(args.backend === "cua-driver" || (this.preferCua && args.backend !== "native")) &&
				this.cuaDriver !== null;

			const driver = useCua && this.cuaDriver ? this.cuaDriver : this.nativeDriver;
			const result: DesktopToolResult = await driver.call(action, args);

			if (action === "screenshot" && args.omniparser === true && this.omniparser) {
				const img = result.content.find((c) => c.type === "image")?.data;
				if (img) {
					const parsed = await this.omniparser.parse(img, {
						width: Number(args.max_width ?? 1280),
						height: Number(args.max_height ?? 720),
					});
					return {
						...result,
						structuredContent: {
							...(result.structuredContent ?? {}),
							omniparser: parsed,
						},
					};
				}
			}

			return result;
		}

		throw Object.assign(new Error(`Unknown GUI agent IPC method: ${method}`), { code: -32601 });
	}
}
