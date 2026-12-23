-- Migration: store invoice, payment, line item, and transaction amounts as exact integer stroops (BIGINT).
-- Converts existing DECIMAL(20, 7) / NUMERIC rows using exact fixed-point multiplication (zero float rounding).

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS amount_stroops BIGINT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount_stroops BIGINT NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS line_items JSONB;

UPDATE invoices
SET amount_stroops = TRUNC(amount * 10000000)::BIGINT
WHERE amount_stroops IS NULL AND amount IS NOT NULL;

UPDATE invoices
SET received_amount_stroops = TRUNC(received_amount * 10000000)::BIGINT
WHERE received_amount_stroops = 0 AND received_amount IS NOT NULL AND received_amount <> 0;

UPDATE invoices
SET payments = COALESCE(
  (
    SELECT jsonb_agg(
      CASE
        WHEN elem ? 'amountStroops' THEN elem
        WHEN elem ? 'amount' THEN elem || jsonb_build_object(
          'amountStroops',
          TRUNC((elem->>'amount')::NUMERIC * 10000000)::BIGINT::TEXT
        )
        ELSE elem
      END
    )
    FROM jsonb_array_elements(COALESCE(payments, '[]'::jsonb)) AS elem
  ),
  '[]'::jsonb
)
WHERE jsonb_typeof(payments) = 'array' AND jsonb_array_length(payments) > 0;

UPDATE invoices
SET line_items = (
  SELECT jsonb_agg(
    CASE
      WHEN elem ? 'unitPriceStroops' THEN elem
      WHEN elem ? 'unitPrice' THEN elem || jsonb_build_object(
        'unitPriceStroops',
        TRUNC((elem->>'unitPrice')::NUMERIC * 10000000)::BIGINT::TEXT
      )
      ELSE elem
    END
  )
  FROM jsonb_array_elements(line_items) AS elem
)
WHERE line_items IS NOT NULL AND jsonb_typeof(line_items) = 'array' AND jsonb_array_length(line_items) > 0;

ALTER TABLE invoices ALTER COLUMN amount_stroops SET NOT NULL;

ALTER TABLE transactions ADD COLUMN IF NOT EXISTS amount_stroops BIGINT;
UPDATE transactions
SET amount_stroops = TRUNC(amount * 10000000)::BIGINT
WHERE amount_stroops IS NULL AND amount IS NOT NULL;
