-- jstack v1.0.0. 0001 and 0002 are already applied; never edit them.
-- SQLite cannot drop NOT NULL in place, so each table is rebuilt and its rows are copied.

-- proof_packets: task_id becomes optional; a packet is keyed by the PR head it proves.
CREATE TABLE proof_packets_v3 (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  repo TEXT,
  pr_number INTEGER,
  head_sha TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  level TEXT NOT NULL DEFAULT 'L1',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
INSERT INTO proof_packets_v3 (id, task_id, head_sha, verified, level, summary, created_at)
  SELECT id, task_id, head_sha, verified, level, summary, created_at FROM proof_packets;
DROP TABLE proof_packets;
ALTER TABLE proof_packets_v3 RENAME TO proof_packets;
CREATE INDEX proof_by_task ON proof_packets (task_id, created_at);
CREATE INDEX proof_by_pr ON proof_packets (repo, pr_number, head_sha);

-- decisions: epic_id and task_id become optional; Tier-2 clearance is bound to one head SHA and one base branch.
CREATE TABLE decisions_v3 (
  id TEXT PRIMARY KEY,
  epic_id TEXT,
  task_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  repo TEXT,
  pr_number INTEGER,
  head_sha TEXT,
  base_ref TEXT,
  risk_tier INTEGER NOT NULL DEFAULT 0,
  protected_paths_json TEXT NOT NULL DEFAULT '[]',
  cleared_by TEXT,
  cleared_at TEXT,
  auto_merge_pending INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
INSERT INTO decisions_v3 (id, epic_id, task_id, kind, status, note, repo, pr_number, head_sha, created_at, resolved_at)
  SELECT id, epic_id, task_id, kind, status, note, repo, pr_number, head_sha, created_at, resolved_at FROM decisions;
DROP TABLE decisions;
ALTER TABLE decisions_v3 RENAME TO decisions;
CREATE INDEX decisions_by_status ON decisions (status, kind);
CREATE INDEX decisions_by_task ON decisions (task_id);
CREATE INDEX decisions_by_pr ON decisions (repo, pr_number, head_sha);

-- pr_watches: task_id becomes optional; one watch per (repo, pr_number, head_sha).
CREATE TABLE pr_watches_v3 (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  task_id TEXT,
  head_sha TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  checks TEXT NOT NULL DEFAULT 'pending',
  review TEXT NOT NULL DEFAULT 'pending',
  checks_json TEXT NOT NULL DEFAULT '{}',
  reviews_json TEXT NOT NULL DEFAULT '{}',
  threads_unresolved INTEGER NOT NULL DEFAULT 0,
  base_ref TEXT,
  default_branch TEXT,
  mergeable_state TEXT,
  pr_body TEXT NOT NULL DEFAULT '',
  hydrated INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE (repo, pr_number, head_sha)
);
INSERT INTO pr_watches_v3 (id, repo, pr_number, task_id, head_sha, state, checks, review, checks_json, reviews_json, updated_at)
  SELECT id, repo, pr_number, task_id, head_sha, state, checks, review, checks_json, reviews_json, updated_at FROM pr_watches;
DROP TABLE pr_watches;
ALTER TABLE pr_watches_v3 RENAME TO pr_watches;
CREATE INDEX watches_by_task ON pr_watches (task_id);
CREATE INDEX watches_by_pr ON pr_watches (repo, pr_number, updated_at);

-- epics: optional T3 thread binding.
ALTER TABLE epics ADD COLUMN orchestrator_thread_id TEXT;
ALTER TABLE epics ADD COLUMN main_thread_id TEXT;
ALTER TABLE epics ADD COLUMN environment_id TEXT;

-- Retired surfaces: hindsight digests and task leases.
DROP TABLE IF EXISTS hindsight_digests;
DROP TABLE IF EXISTS task_leases;
