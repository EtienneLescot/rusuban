-- Allow STALLED run status persisted by RunDO stall watchdog
-- Migration: 0002_runs_stalled_status.sql

PRAGMA foreign_keys = OFF;

CREATE TABLE IF NOT EXISTS runs_new (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	feature_ref TEXT NOT NULL,
	runner_id TEXT,
	engine TEXT NOT NULL CHECK (engine IN ('acp', 'refract', 'e2e-computer-use', 'dev-probe', 'ci')),
	title TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'PASS', 'WARN', 'FAIL', 'STALLED', 'cancelled')),
	satisfaction_score REAL,
	duration_sec REAL NOT NULL DEFAULT 0,
	summary_json TEXT NOT NULL DEFAULT '{}',
	started_at TEXT NOT NULL,
	finished_at TEXT
);

INSERT INTO runs_new (
	id, project_id, feature_ref, runner_id, engine, title, status,
	satisfaction_score, duration_sec, summary_json, started_at, finished_at
)
SELECT
	id, project_id, feature_ref, runner_id, engine, title, status,
	satisfaction_score, duration_sec, summary_json, started_at, finished_at
FROM runs;

DROP TABLE runs;
ALTER TABLE runs_new RENAME TO runs;

CREATE INDEX IF NOT EXISTS idx_runs_project_started ON runs(project_id, started_at DESC);

PRAGMA foreign_keys = ON;
