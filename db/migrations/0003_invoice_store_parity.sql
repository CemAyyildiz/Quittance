-- Invoice store parity (issue #1212): append-only status events keyed to the
-- invoice store and a normalized partial-payment table with unique hashes.

CREATE TABLE IF NOT EXISTS invoice_status_events (
  event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  tx_hash TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_invoice_status_events_invoice
  ON invoice_status_events(invoice_id, occurred_at, event_id);

-- Carry rows written by the previous trigger table into the new table.
DO $$
BEGIN
  IF TO_REGCLASS('invoice_status_history') IS NOT NULL THEN
    INSERT INTO invoice_status_events (invoice_id, status, occurred_at, tx_hash)
    SELECT h.invoice_id, h.status, h.occurred_at, h.tx_hash
    FROM invoice_status_history h
    WHERE NOT EXISTS (
      SELECT 1 FROM invoice_status_events e
      WHERE e.invoice_id = h.invoice_id AND e.occurred_at = h.occurred_at AND e.status = h.status
    )
    ORDER BY h.event_id;
  END IF;
END
$$;

DROP TRIGGER IF EXISTS invoice_status_history_write ON invoices;
DROP FUNCTION IF EXISTS record_invoice_status();
DROP TABLE IF EXISTS invoice_status_history;

CREATE OR REPLACE FUNCTION record_invoice_status_event() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO invoice_status_events (invoice_id, status, occurred_at, tx_hash)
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

DROP TRIGGER IF EXISTS invoice_status_events_write ON invoices;
CREATE TRIGGER invoice_status_events_write AFTER INSERT OR UPDATE OF status ON invoices
  FOR EACH ROW EXECUTE FUNCTION record_invoice_status_event();

CREATE TABLE IF NOT EXISTS invoice_payments (
  tx_hash TEXT PRIMARY KEY,
  invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  amount NUMERIC(20, 0) NOT NULL,
  payer_public_key VARCHAR(56),
  ledger BIGINT,
  paid_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice ON invoice_payments(invoice_id);
