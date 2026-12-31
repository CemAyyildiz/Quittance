-- The statements PostgresStorage.ensureSchema() runs on first use
-- (backend/src/storage/postgres-storage.ts), recorded as a migration so a
-- database built by `npm run db:migrate` alone has the schema the invoice
-- store expects. Every statement is guarded: on a database the API has
-- already used this changes nothing.
--
-- ensureSchema() still runs at startup. A schema change added there needs a
-- new migration file as well; backend/tests/db-migrate.test.ts compares the
-- two paths and fails when they differ. The text below is kept exactly as it
-- appears in the source, indentation included, so the function body stored
-- by either path is identical.

        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;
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
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_pending_memo ON invoices(memo) WHERE status = 'PENDING';
        ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_memo_key;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS ledger BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_muxed_address VARCHAR(69);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS original_expires_at TIMESTAMP;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS expiry_extended BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMP;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refund_ledger BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunds JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC NOT NULL DEFAULT 0;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_balance_id TEXT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claim_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaim_at TIMESTAMPTZ;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS claimable_reclaimed_at TIMESTAMPTZ;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchoring_tx_hash VARCHAR(64);
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchor_ledger_key TEXT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchor_live_until_ledger BIGINT;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS anchor_expires_at TIMESTAMP;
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
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount NUMERIC NOT NULL DEFAULT 0;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS fee_sponsorship_enabled BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE invoices ADD COLUMN IF NOT EXISTS payees JSONB;
        CREATE TABLE IF NOT EXISTS invoice_status_history (
          event_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
          status TEXT NOT NULL,
          occurred_at TIMESTAMPTZ NOT NULL,
          tx_hash TEXT
        );
        CREATE TABLE IF NOT EXISTS invoice_refunds (
          tx_hash VARCHAR(64) PRIMARY KEY,
          invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
          payment_tx_hash VARCHAR(64) NOT NULL,
          amount NUMERIC NOT NULL CHECK (amount > 0),
          ledger BIGINT NOT NULL,
          refunded_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_invoice_refunds_invoice
          ON invoice_refunds(invoice_id, payment_tx_hash);
        CREATE INDEX IF NOT EXISTS idx_invoice_status_history_invoice
          ON invoice_status_history(invoice_id, occurred_at, event_id);
        CREATE TABLE IF NOT EXISTS unmatched_payments (
          id UUID PRIMARY KEY, seller_public_key TEXT NOT NULL, tx_hash VARCHAR(64) NOT NULL UNIQUE,
          ledger BIGINT NOT NULL, payer_public_key TEXT NOT NULL, asset_code TEXT NOT NULL, asset_issuer TEXT,
          amount NUMERIC NOT NULL, memo TEXT, invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
          reason TEXT NOT NULL CHECK (reason IN ('overpaid', 'wrong-asset', 'late', 'invoice-closed', 'unknown-memo')),
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'refunded', 'dismissed', 'applied')),
          resolution_note TEXT, refund_tx_hash VARCHAR(64), created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), resolved_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS idx_unmatched_payments_seller_created
          ON unmatched_payments(seller_public_key, created_at DESC, id DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_unmatched_payments_refund_hash
          ON unmatched_payments(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;
        CREATE OR REPLACE FUNCTION record_invoice_status() RETURNS TRIGGER AS $$
        BEGIN
          IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
            INSERT INTO invoice_status_history (invoice_id, status, occurred_at, tx_hash)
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
        CREATE INDEX IF NOT EXISTS idx_invoices_payment_tx_hash ON invoices(payment_tx_hash);
        CREATE INDEX IF NOT EXISTS idx_invoices_payer_public_key ON invoices(payer_public_key);
        CREATE INDEX IF NOT EXISTS idx_invoices_payments_gin ON invoices USING GIN (payments jsonb_path_ops);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_refund_tx_hash ON invoices(refund_tx_hash) WHERE refund_tx_hash IS NOT NULL;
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
        CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_claim_tx_hash ON invoices(claim_tx_hash) WHERE claim_tx_hash IS NOT NULL;
        CREATE TABLE IF NOT EXISTS webhook_outbox (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          event_id UUID NOT NULL,
          type VARCHAR(64) NOT NULL,
          payload TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          seller_public_key VARCHAR(69) NOT NULL,
          invoice_id TEXT,
          destination_id UUID,
          status VARCHAR(20) NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          lease_owner TEXT,
          lease_expires_at TIMESTAMPTZ,
          last_error TEXT,
          delivered_at TIMESTAMPTZ,
          dead_lettered_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS idx_webhook_outbox_due ON webhook_outbox(status, next_attempt_at);
        CREATE INDEX IF NOT EXISTS idx_webhook_outbox_seller ON webhook_outbox(seller_public_key, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_webhook_outbox_invoice_order ON webhook_outbox(invoice_id, destination_id, created_at);
        CREATE TABLE IF NOT EXISTS webhook_attempts (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          delivery_id UUID NOT NULL REFERENCES webhook_outbox(id) ON DELETE CASCADE,
          attempt_number INTEGER NOT NULL,
          attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          outcome VARCHAR(20) NOT NULL,
          status_code INTEGER,
          error TEXT,
          duration_ms INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_webhook_attempts_delivery ON webhook_attempts(delivery_id, attempt_number);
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
        CREATE INDEX IF NOT EXISTS idx_webhook_destinations_seller ON webhook_destinations(seller_public_key);
