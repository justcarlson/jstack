-- Additive hill-climb control-plane tables. 0001 and 0002 are already applied; never edit them.

CREATE TABLE climbs (
  id TEXT PRIMARY KEY,
  epic_id TEXT,
  title TEXT NOT NULL,
  charter_hash TEXT NOT NULL,
  goal TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  metric_direction TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'pareto_island',
  budget_rungs INTEGER NOT NULL,
  holdout_cadence INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'active',
  stall_count INTEGER NOT NULL DEFAULT 0,
  kept_since_holdout INTEGER NOT NULL DEFAULT 0,
  kept_since_simplify INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE climb_rungs (
  id TEXT PRIMARY KEY,
  climb_id TEXT NOT NULL,
  rung_index INTEGER NOT NULL,
  lane TEXT NOT NULL,
  hypothesis TEXT NOT NULL,
  parent_rung_id TEXT,
  commit_sha TEXT,
  dev_score REAL NOT NULL,
  dev_delta REAL NOT NULL,
  secondary_metrics_json TEXT NOT NULL DEFAULT '{}',
  complexity_delta REAL NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX climb_rungs_by_climb ON climb_rungs (climb_id, rung_index);

CREATE TABLE climb_holdouts (
  id TEXT PRIMARY KEY,
  climb_id TEXT NOT NULL,
  rung_id TEXT NOT NULL,
  dev_delta REAL NOT NULL,
  holdout_delta REAL NOT NULL,
  goodhart_gap REAL NOT NULL,
  goodhart_alert INTEGER NOT NULL DEFAULT 0,
  critic_verdict TEXT NOT NULL DEFAULT 'pass',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX climb_holdouts_by_climb ON climb_holdouts (climb_id, created_at);
