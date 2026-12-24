-- Store invoice timestamps as timezone-aware instants so values round-trip in
-- UTC regardless of the database session time zone. Existing values were
-- written as UTC wall-clock timestamps, so interpret them as UTC.

ALTER TABLE users
  ALTER COLUMN created_at DROP DEFAULT,
  ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC',
  ALTER COLUMN created_at SET DEFAULT NOW(),
  ALTER COLUMN updated_at DROP DEFAULT,
  ALTER COLUMN updated_at TYPE TIMESTAMPTZ USING updated_at AT TIME ZONE 'UTC',
  ALTER COLUMN updated_at SET DEFAULT NOW();

ALTER TABLE invoices
  ALTER COLUMN created_at DROP DEFAULT,
  ALTER COLUMN expires_at DROP DEFAULT,
  ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC',
  ALTER COLUMN paid_at TYPE TIMESTAMPTZ USING paid_at AT TIME ZONE 'UTC',
  ALTER COLUMN expires_at TYPE TIMESTAMPTZ USING expires_at AT TIME ZONE 'UTC',
  ALTER COLUMN original_expires_at TYPE TIMESTAMPTZ USING original_expires_at AT TIME ZONE 'UTC',
  ALTER COLUMN refunded_at TYPE TIMESTAMPTZ USING refunded_at AT TIME ZONE 'UTC',
  ALTER COLUMN created_at SET DEFAULT NOW(),
  ALTER COLUMN expires_at SET DEFAULT NOW() + INTERVAL '7 days';

ALTER TABLE transactions
  ALTER COLUMN processed_at DROP DEFAULT,
  ALTER COLUMN processed_at TYPE TIMESTAMPTZ USING processed_at AT TIME ZONE 'UTC',
  ALTER COLUMN processed_at SET DEFAULT NOW();

ALTER TABLE payment_events
  ALTER COLUMN created_at DROP DEFAULT,
  ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC',
  ALTER COLUMN created_at SET DEFAULT NOW();
