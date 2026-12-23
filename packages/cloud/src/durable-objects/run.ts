import { DurableObject } from "cloudflare:workers";
import type { CloudEnv } from "../types/env.js";

export type RpcJsonLeaf = string | number | boolean | null | undefined;
export type RpcJsonObject = Record<
	string,
	RpcJsonLeaf | RpcJsonLeaf[] | Record<string, RpcJsonLeaf>
>;

export interface RunSummary {
	id: string;
	projectId: string;
	featureRef: string;
	runnerId?: string;
	engine: "acp" | "refract" | "e2e-computer-use" | "dev-probe" | "ci";
	title: string;
	status: "queued" | "running" | "PASS" | "WARN" | "FAIL" | "cancelled";
	satisfactionScore?: number;
	durationSec: number;
	summary: RpcJsonObject;
	startedAt: string;
	finishedAt?: string;
}

export interface RunEventRecord {
	seq: number;
	eventType: string;
	payload: RpcJsonObject;
	createdAt: string;
}

/**
 * RunDO (sharded one per run via `env.RUN_DO.getByName(runId)`):
 * Streams live ACP/QA events via WebSocket Hibernation or SSE and persists run summaries.
 */
export class RunDO extends DurableObject<CloudEnv> {
	constructor(ctx: DurableObjectState, env: CloudEnv) {
		super(ctx, env);
		this.ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS run_meta (
					id TEXT PRIMARY KEY,
					project_id TEXT NOT NULL,
					feature_ref TEXT NOT NULL,
					runner_id TEXT,
					engine TEXT NOT NULL,
					title TEXT NOT NULL,
					status TEXT NOT NULL,
					satisfaction_score REAL,
					duration_sec REAL NOT NULL DEFAULT 0,
					summary_json TEXT NOT NULL DEFAULT '{}',
					started_at TEXT NOT NULL,
					finished_at TEXT
				);
				CREATE TABLE IF NOT EXISTS run_events (
					seq INTEGER PRIMARY KEY AUTOINCREMENT,
					event_type TEXT NOT NULL,
					payload_json TEXT NOT NULL,
					created_at TEXT NOT NULL
				);
			`);
		});
	}

	async initRun(
		input: Omit<RunSummary, "durationSec" | "summary" | "startedAt"> & {
			summary?: RpcJsonObject;
		},
	): Promise<RunSummary> {
		const now = new Date().toISOString();
		const summaryJson = JSON.stringify(input.summary ?? {});
		this.ctx.storage.sql.exec(
			`INSERT INTO run_meta (id, project_id, feature_ref, runner_id, engine, title, status, satisfaction_score, duration_sec, summary_json, started_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   status = excluded.status,
			   runner_id = COALESCE(excluded.runner_id, run_meta.runner_id),
			   title = excluded.title`,
			input.id,
			input.projectId,
			input.featureRef,
			input.runnerId ?? null,
			input.engine,
			input.title,
			input.status,
			input.satisfactionScore ?? null,
			summaryJson,
			now,
		);
		const meta = this.getSummary();
		if (!meta) {
			throw new Error(`Run ${input.id} missing after init`);
		}
		await this.persistToD1(meta);
		return meta;
	}

	async appendEvent(eventType: string, payload: RpcJsonObject | string): Promise<RunEventRecord> {
		const normalizedPayload: RpcJsonObject =
			typeof payload === "string" ? (JSON.parse(payload) as RpcJsonObject) : payload;
		const now = new Date().toISOString();
		const row = this.ctx.storage.sql
			.exec<{ seq: number }>(
				"INSERT INTO run_events (event_type, payload_json, created_at) VALUES (?, ?, ?) RETURNING seq",
				eventType,
				JSON.stringify(normalizedPayload),
				now,
			)
			.one();
		const record: RunEventRecord = {
			seq: row.seq,
			eventType,
			payload: normalizedPayload,
			createdAt: now,
		};
		const frame = JSON.stringify({ type: "run.event", event: record });
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(frame);
			} catch {
				// Ignore closed socket
			}
		}
		return record;
	}

	async completeRun(input: {
		status: "PASS" | "WARN" | "FAIL" | "cancelled";
		satisfactionScore?: number;
		durationSec: number;
		summary?: RpcJsonObject;
	}): Promise<RunSummary | null> {
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`UPDATE run_meta
			 SET status = ?, satisfaction_score = COALESCE(?, satisfaction_score),
			     duration_sec = ?, summary_json = COALESCE(?, summary_json), finished_at = ?`,
			input.status,
			input.satisfactionScore ?? null,
			input.durationSec,
			input.summary ? JSON.stringify(input.summary) : null,
			now,
		);
		const meta = this.getSummary();
		if (meta) {
			await this.appendEvent("run.completed", {
				status: meta.status,
				durationSec: meta.durationSec,
				satisfactionScore: meta.satisfactionScore,
			});
			await this.persistToD1(meta);
		}
		return meta;
	}

	getSummary(): RunSummary | null {
		const rows = this.ctx.storage.sql
			.exec<{
				id: string;
				project_id: string;
				feature_ref: string;
				runner_id: string | null;
				engine: RunSummary["engine"];
				title: string;
				status: RunSummary["status"];
				satisfaction_score: number | null;
				duration_sec: number;
				summary_json: string;
				started_at: string;
				finished_at: string | null;
			}>("SELECT * FROM run_meta LIMIT 1")
			.toArray();
		const row = rows[0];
		if (!row) return null;
		return {
			id: row.id,
			projectId: row.project_id,
			featureRef: row.feature_ref,
			runnerId: row.runner_id ?? undefined,
			engine: row.engine,
			title: row.title,
			status: row.status,
			satisfactionScore: row.satisfaction_score ?? undefined,
			durationSec: row.duration_sec,
			summary: JSON.parse(row.summary_json) as RpcJsonObject,
			startedAt: row.started_at,
			finishedAt: row.finished_at ?? undefined,
		};
	}

	listEvents(afterSeq = 0, limit = 200): RunEventRecord[] {
		const rows = this.ctx.storage.sql
			.exec<{ seq: number; event_type: string; payload_json: string; created_at: string }>(
				"SELECT seq, event_type, payload_json, created_at FROM run_events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
				afterSeq,
				limit,
			)
			.toArray();
		return rows.map((r) => ({
			seq: r.seq,
			eventType: r.event_type,
			payload: JSON.parse(r.payload_json) as RpcJsonObject,
			createdAt: r.created_at,
		}));
	}

	private async persistToD1(meta: RunSummary): Promise<void> {
		try {
			await this.env.DB.prepare(
				`INSERT INTO runs (id, project_id, feature_ref, runner_id, engine, title, status, satisfaction_score, duration_sec, summary_json, started_at, finished_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   status = excluded.status,
				   satisfaction_score = excluded.satisfaction_score,
				   duration_sec = excluded.duration_sec,
				   summary_json = excluded.summary_json,
				   finished_at = excluded.finished_at`,
			)
				.bind(
					meta.id,
					meta.projectId,
					meta.featureRef,
					meta.runnerId ?? null,
					meta.engine,
					meta.title,
					meta.status,
					meta.satisfactionScore ?? null,
					meta.durationSec,
					JSON.stringify(meta.summary),
					meta.startedAt,
					meta.finishedAt ?? null,
				)
				.run();
		} catch {
			// Best-effort D1 sync; DO SQLite remains source of truth
		}
	}

	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (request.headers.get("Upgrade") === "websocket") {
			const pair = new WebSocketPair();
			const client = pair[0];
			const server = pair[1];
			this.ctx.acceptWebSocket(server);
			const sinceSeq = Number.parseInt(url.searchParams.get("since") ?? "0", 10) || 0;
			const backlog = this.listEvents(sinceSeq, 100);
			server.send(
				JSON.stringify({ type: "run.backlog", summary: this.getSummary(), events: backlog }),
			);
			return new Response(null, { status: 101, webSocket: client });
		}

		if (url.pathname.endsWith("/events")) {
			const sinceSeq = Number.parseInt(url.searchParams.get("since") ?? "0", 10) || 0;
			const events = this.listEvents(sinceSeq, 200);
			const encoder = new TextEncoder();
			const stream = new ReadableStream({
				start(controller) {
					for (const ev of events) {
						controller.enqueue(
							encoder.encode(
								`id: ${ev.seq}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev)}\n\n`,
							),
						);
					}
					controller.close();
				},
			});
			return new Response(stream, {
				headers: {
					"Content-Type": "text/event-stream",
					"Cache-Control": "no-cache",
				},
			});
		}

		return Response.json({ summary: this.getSummary(), events: this.listEvents() });
	}

	override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (typeof message === "string" && message === "ping") {
			ws.send("pong");
		}
	}

	override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
		ws.close(code, reason);
	}
}
