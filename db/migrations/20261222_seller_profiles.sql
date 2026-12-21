BEGIN;

CREATE TABLE IF NOT EXISTS seller_profiles (
  network TEXT NOT NULL,
  wallet VARCHAR(56) NOT NULL,
  settings JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (network, wallet)
);

CREATE TABLE IF NOT EXISTS seller_profile_sessions (
  network TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  wallet VARCHAR(56) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (network, token_hash)
);

CREATE TABLE IF NOT EXISTS seller_profile_used_challenges (
  network TEXT NOT NULL,
  challenge_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (network, challenge_hash)
);

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_name VARCHAR(255);

-- Preserve any historical invoice foreign keys while adopting the old
-- contact details on the selected Stellar network.
INSERT INTO seller_profiles (network, wallet, settings)
SELECT current_setting('quittance.stellar_network', true), stellar_public_key, jsonb_build_object(
  'displayName', coalesce(left(name, 80), ''),
  'contactEmail', email, 'defaultAsset', jsonb_build_object('code', 'XLM'),
  'defaultExpiryDays', 7, 'acceptedAssets', '[]'::jsonb,
  'receiptEmail', false, 'preferredMuxedAddress', null
)
FROM users
WHERE current_setting('quittance.stellar_network', true) IN ('TESTNET', 'PUBLIC')
ON CONFLICT (network, wallet) DO NOTHING;

COMMIT;
