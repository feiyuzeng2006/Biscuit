CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  plan_key TEXT NOT NULL,
  plan_name TEXT NOT NULL,
  cny_fen INTEGER NOT NULL,
  limit_units INTEGER NOT NULL,
  days INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  claim_secret_hash TEXT NOT NULL,
  provider TEXT,
  external_order_id TEXT UNIQUE,
  subscription_id TEXT,
  issued_token TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
