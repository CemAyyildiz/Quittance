import * as Stellar from '@stellar/stellar-sdk';
import { pool } from '../config/database';
import { getConfig } from '../config/env';
import { NETWORK_PASSPHRASE, STELLAR_NETWORK, server } from '../config/stellar';
import { amountToStroops } from '../utils/amount-compare';
import type { Invoice } from '../storage/memory-storage';

export class SponsorshipError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const DAILY_CAP = 10;
const PAYER_DAILY_CAP = 1;
const VALID_FOR_SECONDS = 120;
const fee = BigInt(Stellar.BASE_FEE) * 3n;

type Account = Stellar.Horizon.AccountResponse & { num_sponsoring?: number; num_sponsored?: number };
type Permit = {
  hash: string;
  invoiceId: string;
  payer: string;
  sponsor: string;
  assetCode: string;
  assetIssuer: string;
  expiresAt: Date;
};

/** True when a sponsor seed and a database are configured. */
export function sponsorshipConfigured(): boolean {
  const config = getConfig();
  return Boolean(config.sponsoredTrustlineSeed && config.databaseUrl);
}

export function sponsorshipEnabled(invoice: Pick<Invoice, 'sponsorshipEnabled' | 'assetCode' | 'assetIssuer' | 'sellerPublicKey'>) {
  const config = getConfig();
  const allowed = config.sponsoredTrustlineSellers;
  return Boolean(sponsorshipConfigured() &&
    invoice.sponsorshipEnabled && invoice.assetCode !== 'XLM' && invoice.assetIssuer &&
    allowed.includes(invoice.sellerPublicKey));
}

function nativeAvailable(account: Account, reserve: bigint): bigint {
  const native = account.balances.find((line) => line.asset_type === 'native');
  if (!native) return 0n;
  if (!Number.isSafeInteger(account.num_sponsoring) || !Number.isSafeInteger(account.num_sponsored)) {
    throw new SponsorshipError(503, 'Account reserve details are unavailable.');
  }
  const count = 2 + account.subentry_count + Number(account.num_sponsoring) - Number(account.num_sponsored);
  return amountToStroops(native.balance) - amountToStroops(native.selling_liabilities ?? '0') - reserve * BigInt(count);
}

export function buildSponsoredTrustline(input: {
  invoice: Invoice;
  payer: Account;
  sponsor: Account;
  signer: Stellar.Keypair;
  reserve: bigint;
  now: number;
  passphrase: string;
}) {
  const { invoice, payer, sponsor, signer, reserve, now, passphrase } = input;
  const payerId = payer.accountId();
  const sponsorId = signer.publicKey();
  if (!invoice.sponsorshipEnabled || invoice.status !== 'PENDING' ||
      invoice.expiresAt.getTime() <= now * 1000 || invoice.assetCode === 'XLM' || !invoice.assetIssuer) {
    throw new SponsorshipError(409, 'This invoice cannot receive sponsored trustlines.');
  }
  if (payerId === sponsorId || payerId === invoice.sellerPublicKey || payerId === invoice.assetIssuer ||
      sponsor.accountId() !== sponsorId) {
    throw new SponsorshipError(400, 'Invalid payer or sponsor.');
  }
  if (payer.balances.some((line) => 'asset_code' in line &&
      line.asset_code === invoice.assetCode && line.asset_issuer === invoice.assetIssuer)) {
    throw new SponsorshipError(409, 'The payer already has this trustline.');
  }
  const available = nativeAvailable(payer, reserve);
  if (available < fee) throw new SponsorshipError(409, 'Fund enough XLM for the transaction fee first.');
  if (available >= reserve + fee) throw new SponsorshipError(409, 'The payer has enough XLM to open its own trustline.');
  const sponsorCapacity = nativeAvailable(sponsor, reserve);
  if (sponsorCapacity < reserve) throw new SponsorshipError(503, 'The sponsor has insufficient reserve.');

  const expires = Math.min(now + VALID_FOR_SECONDS, Math.floor(invoice.expiresAt.getTime() / 1000));
  if (expires <= now) throw new SponsorshipError(409, 'Invoice has expired.');
  const asset = new Stellar.Asset(invoice.assetCode, invoice.assetIssuer);
  const tx = new Stellar.TransactionBuilder(new Stellar.Account(payerId, payer.sequenceNumber()), {
    fee: Stellar.BASE_FEE, networkPassphrase: passphrase,
  })
    .addOperation(Stellar.Operation.beginSponsoringFutureReserves({ sponsoredId: payerId, source: sponsorId }))
    .addOperation(Stellar.Operation.changeTrust({ asset }))
    .addOperation(Stellar.Operation.endSponsoringFutureReserves({}))
    .setTimebounds(now, expires)
    .build();
  // The payer signs the same immutable three-operation envelope in Freighter.
  // Opening a trustline does not fund it, so payment is a subsequent transaction.
  tx.sign(signer);
  return {
    xdr: tx.toXDR(), hash: tx.hash().toString('hex'),
    expiresAt: new Date(expires * 1000), sponsorCapacity,
  };
}

let schemaReady: Promise<unknown> | undefined;
export async function ensureSponsorshipTable() {
  if (!schemaReady) {
    schemaReady = pool.query(`CREATE TABLE IF NOT EXISTS trustline_sponsorships (
      tx_hash VARCHAR(64) PRIMARY KEY, network VARCHAR(12) NOT NULL,
      invoice_id UUID NOT NULL, payer VARCHAR(56) NOT NULL, sponsor VARCHAR(56) NOT NULL,
      asset_code VARCHAR(12) NOT NULL, asset_issuer VARCHAR(56) NOT NULL,
      issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL,
      ledger BIGINT
    )`).catch((e) => { schemaReady = undefined; throw e; });
  }
  await schemaReady;
}

export async function reservePermit(permit: Permit, reserve: bigint, capacity: bigint) {
  await ensureSponsorshipTable();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize all grants from this signing account, across server processes.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`trustline:${STELLAR_NETWORK}:${permit.sponsor}`]);
    const { rows: [counts] } = await client.query(
      `SELECT
        COUNT(*) FILTER (WHERE issued_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS daily,
        COUNT(*) FILTER (WHERE payer = $3 AND issued_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS payer_daily,
        COUNT(*) FILTER (WHERE ledger IS NULL AND expires_at > now()) AS pending,
        COUNT(*) FILTER (WHERE payer = $3 AND ledger IS NULL AND expires_at > now()) AS payer_pending
       FROM trustline_sponsorships WHERE network = $1 AND sponsor = $2`,
      [STELLAR_NETWORK, permit.sponsor, permit.payer],
    );
    if (Number(counts.daily) >= DAILY_CAP || Number(counts.payer_daily) >= PAYER_DAILY_CAP || Number(counts.payer_pending)) {
      throw new SponsorshipError(429, 'Sponsorship limit reached. Try again later.');
    }
    if (capacity < reserve * (BigInt(counts.pending) + 1n)) {
      throw new SponsorshipError(503, 'Sponsor reserve is temporarily unavailable.');
    }
    await client.query(`INSERT INTO trustline_sponsorships
      (tx_hash, network, invoice_id, payer, sponsor, asset_code, asset_issuer, expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [permit.hash, STELLAR_NETWORK, permit.invoiceId, permit.payer, permit.sponsor,
      permit.assetCode, permit.assetIssuer, permit.expiresAt]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function issueSponsoredTrustline(invoice: Invoice, address: string) {
  if (!sponsorshipEnabled(invoice)) throw new SponsorshipError(404, 'Sponsorship is not enabled.');
  if (!Stellar.StrKey.isValidEd25519PublicKey(address)) throw new SponsorshipError(400, 'Invalid payer address.');
  const signer = Stellar.Keypair.fromSecret(getConfig().sponsoredTrustlineSeed!);
  const [payer, sponsor, issuer, ledgers, root] = await Promise.all([
    server.loadAccount(address), server.loadAccount(signer.publicKey()),
    server.loadAccount(invoice.assetIssuer!), server.ledgers().order('desc').limit(1).call(), fetch(server.serverURL.toString(), { signal: AbortSignal.timeout(5000) }),
  ]);
  if (!root.ok || (await root.json() as { network_passphrase?: string }).network_passphrase !== NETWORK_PASSPHRASE) throw new SponsorshipError(503, 'Horizon network mismatch.');
  if (issuer.flags.auth_required) throw new SponsorshipError(409, 'The issuer requires authorization for this asset.');
  const reserve = BigInt(ledgers.records[0].base_reserve_in_stroops);
  if (reserve <= 0n) throw new SponsorshipError(503, "Invalid ledger reserve.");
  const grant = buildSponsoredTrustline({ invoice, payer, sponsor, signer, reserve,
    now: Math.floor(Date.now() / 1000), passphrase: NETWORK_PASSPHRASE });
  await reservePermit({ hash: grant.hash, invoiceId: invoice.id, payer: address, sponsor: signer.publicKey(),
    assetCode: invoice.assetCode, assetIssuer: invoice.assetIssuer!, expiresAt: grant.expiresAt }, reserve, grant.sponsorCapacity);
  return { xdr: grant.xdr, txHash: grant.hash, expiresAt: grant.expiresAt, sponsor: signer.publicKey() };
}

export async function confirmSponsoredTrustline(invoiceId: string, hash: string) {
  if (!sponsorshipConfigured()) throw new SponsorshipError(404, 'Sponsorship is not enabled.');
  await ensureSponsorshipTable();
  const { rows: [row] } = await pool.query(
    'SELECT * FROM trustline_sponsorships WHERE invoice_id = $1 AND tx_hash = $2 AND network = $3',
    [invoiceId, hash, STELLAR_NETWORK],
  );
  if (!row) throw new SponsorshipError(404, 'Unknown sponsorship.');
  const receipt = await server.transactions().transaction(hash).call();
  if (!receipt.successful || receipt.hash !== hash) throw new SponsorshipError(409, 'Sponsorship is not confirmed.');
  // Horizon's record exposes the ledger number as ledger_attr (ledger() fetches it).
  const ledger = Number(receipt.ledger_attr);
  await pool.query('UPDATE trustline_sponsorships SET ledger = $1 WHERE tx_hash = $2 AND network = $3',
    [ledger, hash, STELLAR_NETWORK]);
  return { txHash: hash, ledger };
}
