CREATE TABLE epics (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  rev INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE waves (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);
CREATE INDEX waves_by_epic ON waves (epic_id, ordinal);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL,
  wave_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  file_scope TEXT NOT NULL DEFAULT '[]',
  pr_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX tasks_by_epic ON tasks (epic_id, status);
CREATE INDEX tasks_by_wave ON tasks (wave_id);

CREATE TABLE proof_packets (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0,
  level TEXT NOT NULL DEFAULT 'L1',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX proof_by_task ON proof_packets (task_id, created_at);

CREATE TABLE taste_variants (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL,
  label TEXT NOT NULL,
  body TEXT NOT NULL,
  chosen INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX taste_by_epic ON taste_variants (epic_id);

CREATE TABLE review_ledger (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  finding_text TEXT NOT NULL DEFAULT '',
  reviewer TEXT NOT NULL,
  round INTEGER NOT NULL,
  severity TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX ledger_by_task ON review_ledger (task_id, round);

CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL,
  task_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  note TEXT NOT NULL DEFAULT '',
  repo TEXT,
  pr_number INTEGER,
  head_sha TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX decisions_by_status ON decisions (status, kind);
CREATE INDEX decisions_by_task ON decisions (task_id);

CREATE TABLE pr_watches (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open',
  checks TEXT NOT NULL DEFAULT 'pending',
  review TEXT NOT NULL DEFAULT 'pending',
  checks_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE (repo, pr_number)
);
CREATE INDEX watches_by_task ON pr_watches (task_id);
