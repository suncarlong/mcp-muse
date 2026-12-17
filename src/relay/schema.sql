-- D1 schema for the council guest relay queue.
-- dedupe_key is UNIQUE, which is what makes INSERT OR IGNORE dedupe
-- guest retries (same key re-sent after a network failure).
CREATE TABLE IF NOT EXISTS entries (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key  TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL,
  actor_name  TEXT NOT NULL,
  content     TEXT,
  choice      TEXT,
  guest_hash  TEXT,
  meeting_id  TEXT,
  stance      TEXT,
  condition   TEXT,
  created_at  INTEGER NOT NULL,
  acked_at    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_entries_pending
  ON entries (acked_at, seq);

-- Key/value store: join_code, meeting_id, board snapshot JSON,
-- board_updated_at. Config lives here so the join code can rotate
-- per meeting without redeploying the Worker.
CREATE TABLE IF NOT EXISTS kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Invite-code brute-force rate limit: failed attempts per hashed IP.
CREATE TABLE IF NOT EXISTS code_attempts (
  ip_hash      TEXT NOT NULL,
  attempted_at INTEGER NOT NULL
);
