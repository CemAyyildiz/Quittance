-- Fix the schema drift: include REFUNDED in the status check, replace the
-- unconditional memo uniqueness with a pending-only partial unique index, and
-- enforce one invoice per payment transaction hash.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'invoices'::regclass AND conname = 'invoices_status_check'
  ) THEN
    ALTER TABLE invoices DROP CONSTRAINT invoices_status_check;
  END IF;
  ALTER TABLE invoices ADD CONSTRAINT invoices_status_check
    CHECK (status IN ('PENDING', 'PAID', 'REFUNDED', 'EXPIRED', 'CANCELLED', 'UNCOLLECTIBLE'));
END
$$;

ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_memo_key;
DROP INDEX IF EXISTS idx_invoices_memo_unique;

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_pending_memo
  ON invoices(memo) WHERE status = 'PENDING';

DROP INDEX IF EXISTS idx_invoices_payment_tx_hash;
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_payment_tx_hash
  ON invoices(payment_tx_hash) WHERE payment_tx_hash IS NOT NULL;
