-- jstack v2.0.0. 0001..0004 are already applied; never edit them.
-- Tier 2 merges natively in GitHub, so the risk tier lives on the watch row, not on a decisions gate.
ALTER TABLE pr_watches ADD COLUMN risk_tier INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pr_watches ADD COLUMN protected_paths_json TEXT NOT NULL DEFAULT '[]';
