-- Carry every invoice amount as an integer stroop total (issue #1213).
-- Existing decimals are multiplied by 10,000,000 exactly. The migration is
-- safe to run again: when invoices.amount already has scale 0 it does nothing,
-- including the JSON compatibility columns.

DO $$
DECLARE
  amount_scale INTEGER;
BEGIN
  SELECT numeric_scale
    INTO amount_scale
    FROM information_schema.columns
   WHERE table_schema = current_schema()
     AND table_name = 'invoices'
     AND column_name = 'amount';

  -- Scale 0 means the database is already on integer stroops. Scale 7 (or any
  -- positive decimal scale) is the old decimal-unit schema that must convert.
  IF amount_scale IS NOT NULL AND amount_scale > 0 THEN
    -- The stats view reads invoices.amount, so it must be dropped before
    -- changing the column type and recreated afterwards.
    DROP VIEW IF EXISTS invoice_stats;

    ALTER TABLE invoices
      ALTER COLUMN amount TYPE NUMERIC(20, 0)
      USING ROUND(amount * 10000000)::NUMERIC(20, 0);
    ALTER TABLE invoices
      ALTER COLUMN received_amount TYPE NUMERIC(20, 0)
      USING ROUND(received_amount * 10000000)::NUMERIC(20, 0);
    ALTER TABLE transactions
      ALTER COLUMN amount TYPE NUMERIC(20, 0)
      USING ROUND(amount * 10000000)::NUMERIC(20, 0);

    -- Move legacy partial payments from the JSON column into invoice_payments.
    INSERT INTO invoice_payments (tx_hash, invoice_id, amount, payer_public_key, ledger, paid_at)
    SELECT DISTINCT ON (p->>'txHash')
      p->>'txHash',
      i.id,
      ROUND((p->>'amount')::NUMERIC * 10000000)::NUMERIC(20, 0),
      p->>'payerPublicKey',
      (p->>'ledger')::BIGINT,
      (p->>'paidAt')::TIMESTAMPTZ
    FROM invoices i
    CROSS JOIN LATERAL jsonb_array_elements(i.payments) p
    WHERE p->>'txHash' IS NOT NULL
      AND p->>'amount' IS NOT NULL
      AND p->>'paidAt' IS NOT NULL
    ORDER BY p->>'txHash'
    ON CONFLICT (tx_hash) DO NOTHING;

    -- Canonical stroop strings in the compatibility JSON columns.
    UPDATE invoices
    SET payments = (
      SELECT COALESCE(jsonb_agg(
        jsonb_set(p, '{amount}', to_jsonb(ROUND((p->>'amount')::NUMERIC * 10000000)::BIGINT::TEXT))
      ), '[]'::jsonb)
      FROM jsonb_array_elements(payments) p
    )
    WHERE jsonb_typeof(payments) = 'array';

    UPDATE invoices
    SET metadata = jsonb_set(metadata, '{lineItems}', (
      SELECT COALESCE(jsonb_agg(
        jsonb_set(li, '{unitPrice}', to_jsonb(ROUND((li->>'unitPrice')::NUMERIC * 10000000)::BIGINT::TEXT))
      ), '[]'::jsonb)
      FROM jsonb_array_elements(metadata->'lineItems') li
    ))
    WHERE metadata ? 'lineItems' AND jsonb_typeof(metadata->'lineItems') = 'array';

    -- Keep the stats view on the decimal unit scale for dashboards.
    CREATE OR REPLACE VIEW invoice_stats AS
    SELECT
      seller_public_key,
      COUNT(*) as total_invoices,
      SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END) as paid_invoices,
      SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending_invoices,
      SUM(CASE WHEN status = 'PAID' THEN amount / 10000000.0 ELSE 0 END) as total_revenue,
      asset_code
    FROM invoices
    GROUP BY seller_public_key, asset_code;
  END IF;
END
$$;
