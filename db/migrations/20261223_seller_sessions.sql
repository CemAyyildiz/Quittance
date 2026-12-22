-- Seller session store for challenge replay protection and revocable sessions.
-- Memory storage does not use this file; apply it when DATABASE_URL is set.

CREATE TABLE IF NOT EXISTS seller_auth_nonces (
  nonce_id TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS seller_sessions (
  token_id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  account VARCHAR(56) NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  previous_refresh_token_hash TEXT UNIQUE,
  refresh_expires_at TIMESTAMPTZ NOT NULL,
  rotated_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_seller_sessions_account ON seller_sessions(account);
CREATE INDEX IF NOT EXISTS idx_seller_sessions_family ON seller_sessions(family_id);
CREATE INDEX IF NOT EXISTS idx_seller_auth_nonces_expires ON seller_auth_nonces(expires_at);
