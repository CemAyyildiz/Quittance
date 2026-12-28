-- Bring existing development volumes up to the schema used by the MVP adapter.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_name VARCHAR(255);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS ledger BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_muxed_address VARCHAR(69);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS original_expires_at TIMESTAMP;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS expiry_extended BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_ledger BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchoring_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_status_check CHECK (
  status IN ('PENDING', 'PAID', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE')
);
CREATE INDEX IF NOT EXISTS idx_invoices_payment_tx_hash ON invoices(payment_tx_hash);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_refund_tx_hash ON invoices(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;

-- Contract event indexer cursor and anchor mismatch findings (issue #1232).
CREATE TABLE IF NOT EXISTS event_cursors (
  contract_id TEXT PRIMARY KEY,
  last_ledger BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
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
