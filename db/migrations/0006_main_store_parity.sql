-- Bring the versioned schema up to parity with the store features added on
-- main (escrow, batch anchors, claimable payments and unmatched payments).

CREATE TABLE IF NOT EXISTS seller_delegates (
  seller_account VARCHAR(56) NOT NULL,
  delegate_account VARCHAR(56) NOT NULL,
  role VARCHAR(16) NOT NULL CHECK (role IN ('viewer', 'operator', 'manager')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (seller_account, delegate_account)
);
CREATE INDEX IF NOT EXISTS idx_seller_delegates_delegate
  ON seller_delegates(delegate_account);

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_name VARCHAR(255);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_balance_id TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claim_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaim_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaimed_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS batch_anchor JSONB;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS settlement VARCHAR(16) NOT NULL DEFAULT 'classic';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_contract_id TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS token_contract_address TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_invoice_key VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS hold_secs BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS release_after BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS escrow_create_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS funding_tx_hash VARCHAR(64);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS release_tx_hash VARCHAR(64);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'invoices'::regclass AND conname = 'invoices_status_check'
  ) THEN
    ALTER TABLE invoices DROP CONSTRAINT invoices_status_check;
  END IF;
  ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
    CHECK (status IN (
      'PENDING', 'PAID', 'CLAIMABLE', 'REFUNDED', 'EXPIRED',
      'CANCELLED', 'UNCOLLECTIBLE', 'ESCROWED'
    ));
END
$$;

CREATE INDEX IF NOT EXISTS idx_invoices_payer_public_key ON invoices(payer_public_key);
CREATE INDEX IF NOT EXISTS idx_invoices_payments_gin ON invoices USING GIN (payments jsonb_path_ops);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_claim_tx_hash
  ON invoices(claim_tx_hash) WHERE claim_tx_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS unmatched_payments (
  id UUID PRIMARY KEY,
  seller_public_key TEXT NOT NULL,
  tx_hash VARCHAR(64) NOT NULL UNIQUE,
  ledger BIGINT NOT NULL,
  payer_public_key TEXT NOT NULL,
  asset_code TEXT NOT NULL,
  asset_issuer TEXT,
  amount NUMERIC(20, 0) NOT NULL,
  memo TEXT,
  invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
  reason TEXT NOT NULL CHECK (reason IN ('overpaid', 'wrong-asset', 'late', 'invoice-closed', 'unknown-memo')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'refunded', 'dismissed', 'applied')),
  resolution_note TEXT,
  refund_tx_hash VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  resolved_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_unmatched_payments_seller_created
  ON unmatched_payments(seller_public_key, created_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_unmatched_payments_refund_hash
  ON unmatched_payments(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION record_invoice_status_event() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO invoice_status_events (invoice_id, status, occurred_at, tx_hash)
    VALUES (
      NEW.id,
      CASE NEW.status WHEN 'PENDING' THEN 'CREATED' WHEN 'CANCELLED' THEN 'VOIDED' ELSE NEW.status END,
      clock_timestamp(),
      CASE WHEN NEW.status = 'PAID' THEN COALESCE(NEW.claim_tx_hash, NEW.payment_tx_hash)
           WHEN NEW.status = 'CLAIMABLE' THEN NEW.payment_tx_hash
           WHEN NEW.status = 'EXPIRED' THEN NEW.claim_tx_hash
           WHEN NEW.status = 'REFUNDED' THEN NEW.refund_tx_hash END
    );
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
