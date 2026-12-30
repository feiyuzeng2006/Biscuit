CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL,
  models TEXT,
  limit_units INTEGER NOT NULL CHECK (limit_units > 0),
  used_units INTEGER NOT NULL DEFAULT 0 CHECK (used_units >= 0),
  expires_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  reserved_units INTEGER NOT NULL DEFAULT 0
);
