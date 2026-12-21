import 'dotenv/config';
import { pool } from '../src/config/database';
import { STELLAR_NETWORK } from '../src/config/stellar';
import { confirmSponsoredTrustline, ensureSponsorshipTable } from '../src/services/trustline-sponsor';

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
  await ensureSponsorshipTable();
  const result = await pool.query(
    'SELECT * FROM trustline_sponsorships WHERE network = $1 ORDER BY issued_at DESC',
    [STELLAR_NETWORK],
  );
  for (const row of result.rows) {
    if (row.ledger === null && process.argv.includes('--reconcile')) {
      try {
        const confirmed = await confirmSponsoredTrustline(row.invoice_id, row.tx_hash);
        row.ledger = confirmed.ledger;
      } catch {
        // Not yet confirmed, expired, or temporarily unavailable.
      }
    }
    console.log(JSON.stringify({
      payer: row.payer, sponsor: row.sponsor, asset: `${row.asset_code}:${row.asset_issuer}`,
      ledger: row.ledger, txHash: row.tx_hash, expiresAt: row.expires_at,
    }));
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; })
  .finally(() => pool.end());
