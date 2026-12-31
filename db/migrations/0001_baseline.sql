-- Baseline: db/schema.sql as it stood when versioned migrations were
-- introduced (issue #1211). Every statement is guarded, so on a database
-- that was created from db/schema.sql this changes nothing.
--
-- Do not edit an applied migration; the runner compares checksums. Add a new
-- file instead and mirror the change in db/schema.sql.

-- Quittance Database Schema
-- PostgreSQL Database

-- Seller delegates: a seller account grants a scoped role to another wallet.
CREATE TABLE IF NOT EXISTS seller_delegates (
  seller_account VARCHAR(56) NOT NULL,
  delegate_account VARCHAR(56) NOT NULL,
  role VARCHAR(16) NOT NULL CHECK (role IN ('viewer', 'operator', 'manager')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (seller_account, delegate_account)
);

CREATE INDEX IF NOT EXISTS idx_seller_delegates_delegate
  ON seller_delegates(delegate_account);

-- Users Table
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email VARCHAR(255) UNIQUE,
  stellar_public_key VARCHAR(56) UNIQUE NOT NULL,
  name VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Invoices Table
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
  memo TEXT NOT NULL,
  description TEXT,
  customer_name VARCHAR(255),
  customer_email VARCHAR(255),
  status VARCHAR(20) DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ESCROWED', 'PAID', 'CLAIMABLE', 'PARTIALLY_REFUNDED', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE')),
  payment_tx_hash VARCHAR(64),
  claimable_balance_id TEXT,
  claim_tx_hash VARCHAR(64),
  claimable_reclaim_at TIMESTAMPTZ,
  claimable_reclaimed_at TIMESTAMPTZ,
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
  batch_anchor JSONB,
  payees JSONB,
  metadata JSONB,
  settlement VARCHAR(16) NOT NULL DEFAULT 'classic',
  escrow_contract_id TEXT,
  token_contract_address TEXT,
  escrow_invoice_key VARCHAR(64),
  hold_secs BIGINT,
  release_after BIGINT,
  escrow_create_tx_hash VARCHAR(64),
  funding_tx_hash VARCHAR(64),
  release_tx_hash VARCHAR(64),
  refund_tx_hash VARCHAR(64),
  refunded_at TIMESTAMP,
  refund_ledger BIGINT
);

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_muxed_address VARCHAR(69);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS settlement VARCHAR(16) NOT NULL DEFAULT 'classic';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_contract_id TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS token_contract_address TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_invoice_key VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS hold_secs BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS release_after BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_create_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS funding_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS release_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS fee_sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;

-- Transactions Table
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

-- Payment Events Log
CREATE TABLE IF NOT EXISTS payment_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id UUID REFERENCES invoices(id),
  event_type VARCHAR(50) NOT NULL,
  event_data JSONB,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_invoices_seller ON invoices(seller_public_key);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
CREATE INDEX IF NOT EXISTS idx_invoices_memo ON invoices(memo);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_pending_memo ON invoices(memo) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_invoices_created_at ON invoices(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_payer_public_key ON invoices(payer_public_key);
CREATE INDEX IF NOT EXISTS idx_transactions_tx_hash ON transactions(tx_hash);
CREATE INDEX IF NOT EXISTS idx_transactions_invoice_id ON transactions(invoice_id);
CREATE INDEX IF NOT EXISTS idx_users_stellar_public_key ON users(stellar_public_key);

-- Update timestamp trigger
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

-- Seller authentication sessions and one-time challenge nonces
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

-- Sample view for invoice statistics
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


-- Outbound email outbox (issue #1261). The API also creates these tables on
-- first use (backend/src/email/outbox-store.ts).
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

-- Seller settings and invoice defaults (issue #1269), per network and account.
CREATE TABLE IF NOT EXISTS seller_profiles (
  network TEXT NOT NULL,
  wallet VARCHAR(56) NOT NULL,
  settings JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (network, wallet)
);

-- Webhook outbox, attempt logs and per-seller destinations (issues #1257, #1258)
CREATE TABLE IF NOT EXISTS webhook_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL,
  type VARCHAR(64) NOT NULL,
  payload TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  seller_public_key VARCHAR(69) NOT NULL,
  invoice_id TEXT,
  destination_id UUID,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'leased', 'delivered', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  dead_lettered_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_webhook_outbox_due
  ON webhook_outbox(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_webhook_outbox_seller
  ON webhook_outbox(seller_public_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_outbox_invoice_order
  ON webhook_outbox(invoice_id, destination_id, created_at);

CREATE TABLE IF NOT EXISTS webhook_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id UUID NOT NULL REFERENCES webhook_outbox(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  outcome VARCHAR(20) NOT NULL CHECK (outcome IN ('delivered', 'failed')),
  status_code INTEGER,
  error TEXT,
  duration_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_webhook_attempts_delivery
  ON webhook_attempts(delivery_id, attempt_number);

CREATE TABLE IF NOT EXISTS webhook_destinations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_public_key VARCHAR(69) NOT NULL,
  url TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  enabled BOOLEAN NOT NULL DEFAULT true,
  event_types JSONB NOT NULL DEFAULT '[]'::jsonb,
  secret TEXT NOT NULL,
  previous_secret TEXT,
  previous_secret_expires_at TIMESTAMPTZ,
  pinned_ip VARCHAR(64),
  auto_disabled_at TIMESTAMPTZ,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_webhook_destinations_seller
  ON webhook_destinations(seller_public_key);

-- Contract event cursor (issue #1232). The API also creates these tables on
-- first use (backend/src/storage/postgres-storage.ts).
CREATE TABLE IF NOT EXISTS event_cursors (
  contract_id TEXT PRIMARY KEY,
  last_ledger BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Anchor mismatch findings: an `anchored` event whose digest differs from the
-- backend's canonical digest is recorded here and never written to the invoice.
CREATE TABLE IF NOT EXISTS anchor_mismatch_findings (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id TEXT NOT NULL,
  seller_public_key TEXT NOT NULL,
  claimed_digest VARCHAR(64) NOT NULL,
  expected_digest VARCHAR(64),
  tx_hash VARCHAR(64) NOT NULL,
  ledger BIGINT NOT NULL,
  contract_id TEXT NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (contract_id, tx_hash, invoice_id, claimed_digest)
);
CREATE INDEX IF NOT EXISTS idx_anchor_mismatch_findings_invoice
  ON anchor_mismatch_findings(invoice_id, detected_at);
