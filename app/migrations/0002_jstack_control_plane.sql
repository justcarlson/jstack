-- Additive control-plane tables and columns. 0001 is already applied; never edit it.

-- Lifecycle state lives on the epic row so a cold start can resume from it.
ALTER TABLE epics ADD COLUMN mode TEXT NOT NULL DEFAULT 'default';
ALTER TABLE epics ADD COLUMN stage TEXT NOT NULL DEFAULT 'wave_running';
ALTER TABLE epics ADD COLUMN wake_reason TEXT;
ALTER TABLE epics ADD COLUMN wake_payload TEXT NOT NULL DEFAULT '{}';
ALTER TABLE epics ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE epics ADD COLUMN aborted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE epics ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE epics ADD COLUMN premise TEXT;
ALTER TABLE epics ADD COLUMN resume_note TEXT;
ALTER TABLE epics ADD COLUMN taste_round_id TEXT;

ALTER TABLE tasks ADD COLUMN surface TEXT NOT NULL DEFAULT 'backend';

ALTER TABLE review_ledger ADD COLUMN category TEXT NOT NULL DEFAULT 'uncategorized';

-- Append-only audit trail: logged decisions, council rounds, wakes, pauses.
CREATE TABLE epic_events (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX epic_events_by_epic ON epic_events (epic_id, created_at);

CREATE TABLE taste_rounds (
  id TEXT PRIMARY KEY,
  epic_id TEXT NOT NULL,
  round INTEGER NOT NULL DEFAULT 1,
  brief TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  picked_key TEXT,
  steer TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  picked_at TEXT
);
CREATE INDEX taste_rounds_by_epic ON taste_rounds (epic_id, round);

ALTER TABLE taste_variants ADD COLUMN round_id TEXT;
ALTER TABLE taste_variants ADD COLUMN variant_key TEXT;
ALTER TABLE taste_variants ADD COLUMN model_family TEXT;
ALTER TABLE taste_variants ADD COLUMN direction TEXT NOT NULL DEFAULT '';
ALTER TABLE taste_variants ADD COLUMN html_preview TEXT NOT NULL DEFAULT '';
ALTER TABLE taste_variants ADD COLUMN verified_mobile INTEGER NOT NULL DEFAULT 0;
ALTER TABLE taste_variants ADD COLUMN verified_desktop INTEGER NOT NULL DEFAULT 0;
ALTER TABLE taste_variants ADD COLUMN revealed INTEGER NOT NULL DEFAULT 0;
CREATE INDEX taste_by_round ON taste_variants (round_id, variant_key);

CREATE TABLE task_leases (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  runner_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  file_scope TEXT NOT NULL DEFAULT '[]',
  claimed_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  released_at TEXT,
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE INDEX leases_by_task ON task_leases (task_id, status);
CREATE INDEX leases_by_status ON task_leases (status, lease_expires_at);

-- One state per reviewer, so one reviewer's approval cannot clear another's requested changes.
ALTER TABLE pr_watches ADD COLUMN reviews_json TEXT NOT NULL DEFAULT '{}';

CREATE TABLE hindsight_digests (
  id TEXT PRIMARY KEY,
  window_days INTEGER NOT NULL,
  epics INTEGER NOT NULL,
  tasks_done INTEGER NOT NULL,
  tasks_total INTEGER NOT NULL,
  findings INTEGER NOT NULL,
  accepted INTEGER NOT NULL,
  declined INTEGER NOT NULL,
  deferred INTEGER NOT NULL,
  verified_proofs INTEGER NOT NULL,
  active_leases INTEGER NOT NULL,
  top_categories_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX digests_by_time ON hindsight_digests (created_at);
