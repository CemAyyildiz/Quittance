-- Partial refunds (#1361) with amounts stored in stroops.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunds JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(20, 0) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS invoice_refunds (
  tx_hash VARCHAR(64) PRIMARY KEY,
  invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  payment_tx_hash VARCHAR(64) NOT NULL,
  amount NUMERIC(20, 0) NOT NULL CHECK (amount > 0),
  ledger BIGINT NOT NULL,
  refunded_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_invoice_refunds_invoice
  ON invoice_refunds(invoice_id, payment_tx_hash);

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'invoices'::regclass AND conname = 'invoices_status_check'
      AND pg_get_constraintdef(oid) NOT LIKE '%PARTIALLY_REFUNDED%'
  ) THEN
    ALTER TABLE invoices DROP CONSTRAINT invoices_status_check;
    ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
      CHECK (status IN ('PENDING', 'ESCROWED', 'PAID', 'CLAIMABLE', 'PARTIALLY_REFUNDED', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE'));
  END IF;
END
$$;
