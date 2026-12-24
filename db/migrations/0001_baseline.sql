-- Baseline: the effective schema that existed before versioned migrations
-- (db/schema.sql plus every runtime ALTER from PostgresStorage.ensureSchema).
-- Every statement is idempotent so an existing database converges with a new one.

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE,
  stellar_public_key VARCHAR(56) UNIQUE NOT NULL,
  name VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  seller_public_key VARCHAR(56) NOT NULL,
  seller_muxed_address VARCHAR(69),
  seller_name VARCHAR(255),
  seller_email VARCHAR(255),
  amount DECIMAL(20, 7) NOT NULL,
  asset_code VARCHAR(12) DEFAULT 'XLM',
  asset_issuer VARCHAR(56),
  sponsorship_enabled BOOLEAN NOT NULL DEFAULT false,
  memo TEXT NOT NULL UNIQUE,
  description TEXT,
  customer_name VARCHAR(255),
  customer_email VARCHAR(255),
  status VARCHAR(20) DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE')),
  payment_tx_hash VARCHAR(64),
  payer_public_key VARCHAR(56),
  payer_name VARCHAR(255),
  payer_email VARCHAR(255),
  ledger BIGINT,
  created_at TIMESTAMP DEFAULT NOW(),
  paid_at TIMESTAMP,
  expires_at TIMESTAMP DEFAULT NOW() + INTERVAL '7 days',
  original_expires_at TIMESTAMP,
  expiry_extended BOOLEAN NOT NULL DEFAULT false,
  fee_sponsorship_enabled BOOLEAN NOT NULL DEFAULT false,
  anchoring_tx_hash VARCHAR(64),
  payees JSONB,
  metadata JSONB,
  refund_tx_hash VARCHAR(64),
  refunded_at TIMESTAMP,
  refund_ledger BIGINT,
  payments JSONB NOT NULL DEFAULT '[]'::jsonb,
  received_amount NUMERIC NOT NULL DEFAULT 0
);

-- Columns added at runtime by older builds.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_muxed_address VARCHAR(69);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_name VARCHAR(255);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS fee_sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS ledger BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS original_expires_at TIMESTAMP;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS expiry_extended BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_ledger BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchoring_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payees JSONB;

CREATE TABLE IF NOT EXISTS transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
  from_address VARCHAR(56) NOT NULL,
  to_address VARCHAR(56) NOT NULL,
  amount DECIMAL(20, 7) NOT NULL,
  asset_code VARCHAR(12) DEFAULT 'XLM',
  asset_issuer VARCHAR(56),
  tx_hash VARCHAR(64) UNIQUE NOT NULL,
  memo TEXT,
  ledger BIGINT,
  processed_at TIMESTAMP DEFAULT NOW(),
  metadata JSONB
);

CREATE TABLE IF NOT EXISTS payment_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID REFERENCES invoices(id),
  event_type VARCHAR(50) NOT NULL,
  event_data JSONB,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invoices_seller ON invoices(seller_public_key);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
CREATE INDEX IF NOT EXISTS idx_invoices_memo ON invoices(memo);
CREATE INDEX IF NOT EXISTS idx_invoices_created_at ON invoices(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_tx_hash ON transactions(tx_hash);
CREATE INDEX IF NOT EXISTS idx_transactions_invoice_id ON transactions(invoice_id);
CREATE INDEX IF NOT EXISTS idx_users_stellar_public_key ON users(stellar_public_key);
CREATE INDEX IF NOT EXISTS idx_invoices_payment_tx_hash ON invoices(payment_tx_hash);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_refund_tx_hash ON invoices(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ language 'plpgsql';

DROP TRIGGER IF EXISTS update_users_updated_at ON users;
CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- Seller authentication sessions and one-time challenge nonces.
CREATE TABLE IF NOT EXISTS seller_auth_nonces (
  nonce_id TEXT PRIMARY KEY,
  client_key TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_seller_auth_nonces_client ON seller_auth_nonces(client_key);

CREATE OR REPLACE VIEW invoice_stats AS
SELECT
  seller_public_key,
  COUNT(*) as total_invoices,
  SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END) as paid_invoices,
  SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending_invoices,
  SUM(CASE WHEN status = 'PAID' THEN amount ELSE 0 END) as total_revenue,
  asset_code
FROM invoices
GROUP BY seller_public_key, asset_code;

-- Outbound email outbox (issue #1261).
CREATE TABLE IF NOT EXISTS email_outbox (
  id UUID PRIMARY KEY,
  dedupe_key TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  seller_public_key TEXT NOT NULL,
  template TEXT NOT NULL,
  audience TEXT NOT NULL,
  recipient TEXT NOT NULL,
  content_version TEXT NOT NULL,
  subject TEXT NOT NULL,
  text_body TEXT NOT NULL,
  html_body TEXT NOT NULL,
  headers JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL,
  trigger TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  not_before TIMESTAMPTZ NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  lease_until TIMESTAMPTZ,
  last_error TEXT,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  sent_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS email_outbox_dedupe_live
  ON email_outbox (dedupe_key) WHERE status IN ('queued', 'sending', 'sent');
CREATE INDEX IF NOT EXISTS email_outbox_due
  ON email_outbox (next_attempt_at) WHERE status IN ('queued', 'sending');
CREATE INDEX IF NOT EXISTS email_outbox_invoice ON email_outbox (invoice_id);
CREATE INDEX IF NOT EXISTS email_outbox_seller_created ON email_outbox (seller_public_key, created_at);

CREATE TABLE IF NOT EXISTS email_suppressions (
  seller_public_key TEXT NOT NULL,
  email TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (seller_public_key, email)
);

CREATE TABLE IF NOT EXISTS email_preferences (
  seller_public_key TEXT PRIMARY KEY,
  receipt_on_paid BOOLEAN NOT NULL DEFAULT false,
  notify_seller_on_paid BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS seller_profiles (
  network TEXT NOT NULL,
  wallet VARCHAR(56) NOT NULL,
  settings JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (network, wallet)
);

-- Status history written by the runtime trigger.
CREATE TABLE IF NOT EXISTS invoice_status_history (
  event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  tx_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_invoice_status_history_invoice
  ON invoice_status_history(invoice_id, occurred_at, event_id);

CREATE OR REPLACE FUNCTION record_invoice_status() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO invoice_status_history (invoice_id, status, occurred_at, tx_hash)
    VALUES (
      NEW.id,
      CASE NEW.status WHEN 'PENDING' THEN 'CREATED' WHEN 'CANCELLED' THEN 'VOIDED' ELSE NEW.status END,
      clock_timestamp(),
      CASE WHEN NEW.status = 'PAID' THEN NEW.payment_tx_hash
           WHEN NEW.status = 'REFUNDED' THEN NEW.refund_tx_hash END
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = 'invoices'::regclass
      AND tgname = 'invoice_status_history_write'
  ) THEN
    CREATE TRIGGER invoice_status_history_write AFTER INSERT OR UPDATE OF status ON invoices
      FOR EACH ROW EXECUTE FUNCTION record_invoice_status();
  END IF;
END
$$;
