-- Rusuban Cloud Control Plane — Initial D1 Schema
-- Migration: 0001_init.sql

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	repo TEXT NOT NULL,
	default_branch TEXT NOT NULL DEFAULT 'main',
	config_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS features (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	ref TEXT NOT NULL,
	title TEXT NOT NULL,
	tier INTEGER NOT NULL CHECK (tier IN (0, 1, 2)),
	phase TEXT NOT NULL CHECK (phase IN ('discovery', 'mockup', 'spec', 'dev', 'ci', 'qa_critical', 'rc', 'delivered')),
	owner_agent TEXT NOT NULL,
	branch TEXT NOT NULL DEFAULT '',
	summary TEXT NOT NULL DEFAULT '',
	gates_json TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	UNIQUE(project_id, ref)
);

CREATE INDEX IF NOT EXISTS idx_features_project_phase ON features(project_id, phase);

CREATE TABLE IF NOT EXISTS cards (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	feature_ref TEXT NOT NULL,
	kind TEXT NOT NULL CHECK (kind IN ('brief', 'mockup', 'waiver', 'rule', 'spec')),
	title TEXT NOT NULL,
	context TEXT NOT NULL,
	author_agent TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'replaced')),
	options_json TEXT NOT NULL DEFAULT '[]',
	preview_meta TEXT,
	answer_decision TEXT CHECK (answer_decision IN ('approve', 'reject', 'custom')),
	answer_option_id TEXT,
	answer_note TEXT,
	answered_by TEXT,
	answered_at TEXT,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cards_project_status ON cards(project_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS runners (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	os TEXT NOT NULL CHECK (os IN ('macos', 'windows', 'linux')),
	os_version TEXT NOT NULL DEFAULT '',
	arch TEXT NOT NULL,
	trust TEXT NOT NULL CHECK (trust IN ('dedicated-qa', 'ephemeral-vm', 'personal')),
	os_control TEXT NOT NULL CHECK (os_control IN ('root-daemon', 'standard')),
	status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'busy')),
	capabilities_json TEXT NOT NULL DEFAULT '[]',
	hardware TEXT NOT NULL DEFAULT '',
	tcc_ready INTEGER NOT NULL DEFAULT 0,
	token_hash TEXT NOT NULL,
	heartbeat_at TEXT NOT NULL,
	lease_json TEXT,
	vnc_url TEXT,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runners_os_status ON runners(os, trust, status);

CREATE TABLE IF NOT EXISTS enroll_tokens (
	id TEXT PRIMARY KEY,
	token_hash TEXT NOT NULL UNIQUE,
	os TEXT NOT NULL CHECK (os IN ('macos', 'windows', 'linux')),
	trust TEXT NOT NULL CHECK (trust IN ('dedicated-qa', 'ephemeral-vm', 'personal')),
	name TEXT,
	created_by TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	used_at TEXT,
	used_by_runner_id TEXT REFERENCES runners(id) ON DELETE SET NULL,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_enroll_tokens_expires ON enroll_tokens(expires_at);

CREATE TABLE IF NOT EXISTS runs (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	feature_ref TEXT NOT NULL,
	runner_id TEXT REFERENCES runners(id) ON DELETE SET NULL,
	engine TEXT NOT NULL CHECK (engine IN ('acp', 'refract', 'e2e-computer-use', 'dev-probe', 'ci')),
	title TEXT NOT NULL,
	status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'PASS', 'WARN', 'FAIL', 'cancelled')),
	satisfaction_score REAL,
	duration_sec REAL NOT NULL DEFAULT 0,
	summary_json TEXT NOT NULL DEFAULT '{}',
	started_at TEXT NOT NULL,
	finished_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_runs_project_started ON runs(project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS holdout_scenarios (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	domain TEXT NOT NULL,
	title TEXT NOT NULL,
	priority TEXT NOT NULL CHECK (priority IN ('P0', 'P1', 'P2', 'P3')),
	gate TEXT NOT NULL CHECK (gate IN ('smoke-core', 'release-blocker', 'core', 'advisory')),
	mode TEXT NOT NULL CHECK (mode IN ('static', 'animated-sequence', 'measurement', 'human-only')),
	watch_paths_json TEXT NOT NULL DEFAULT '[]',
	platforms_json TEXT NOT NULL DEFAULT '[]',
	spec_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_holdout_project_priority ON holdout_scenarios(project_id, priority);

CREATE TABLE IF NOT EXISTS evidence_bundles (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	scenario_id TEXT NOT NULL,
	title TEXT NOT NULL DEFAULT '',
	feature_ref TEXT NOT NULL DEFAULT '',
	release_tag TEXT NOT NULL DEFAULT '',
	platform TEXT NOT NULL CHECK (platform IN ('macos', 'windows', 'linux')),
	runner_name TEXT NOT NULL DEFAULT '',
	engine TEXT NOT NULL CHECK (engine IN ('refract', 'e2e-computer-use', 'dev-probe', 'ci')),
	binary_sha256 TEXT NOT NULL,
	expected_sha256 TEXT NOT NULL DEFAULT '',
	sha256_verified INTEGER NOT NULL DEFAULT 0,
	artifacts_json TEXT NOT NULL DEFAULT '[]',
	mechanical_checks_json TEXT NOT NULL DEFAULT '[]',
	critical_review_json TEXT,
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evidence_project_release ON evidence_bundles(project_id, release_tag, scenario_id, platform);

CREATE TABLE IF NOT EXISTS rc_campaigns (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	tag TEXT NOT NULL,
	commit_sha TEXT NOT NULL,
	verdict TEXT NOT NULL CHECK (verdict IN ('PROMOTE_READY', 'BLOCKED_CUT_NEXT_RC', 'NEEDS_OWNER_DECISION')),
	blocking_reasons_json TEXT NOT NULL DEFAULT '[]',
	github_issue_number INTEGER,
	github_issue_url TEXT,
	expected_sha256_json TEXT NOT NULL DEFAULT '{}',
	counts_json TEXT NOT NULL DEFAULT '{}',
	matrix_json TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	UNIQUE(project_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_rc_campaigns_project_tag ON rc_campaigns(project_id, tag);

CREATE TABLE IF NOT EXISTS waivers (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	release_tag TEXT NOT NULL,
	scenario_id TEXT NOT NULL,
	platform TEXT NOT NULL CHECK (platform IN ('macos', 'windows', 'linux')),
	reason TEXT NOT NULL,
	granted_by TEXT NOT NULL,
	granted_at TEXT NOT NULL,
	expires_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_waivers_project_release ON waivers(project_id, release_tag, scenario_id, platform);

CREATE TABLE IF NOT EXISTS audit_log (
	id TEXT PRIMARY KEY,
	project_id TEXT,
	actor TEXT NOT NULL,
	actor_role TEXT NOT NULL,
	action TEXT NOT NULL,
	target_type TEXT NOT NULL,
	target_id TEXT NOT NULL,
	payload_json TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_log_project_time ON audit_log(project_id, created_at DESC);
