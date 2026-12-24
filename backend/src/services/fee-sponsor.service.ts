import { createHash } from 'crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import { pool } from '../config/database';
import { NETWORK_PASSPHRASE, server } from '../config/stellar';
import { amountToStroops, compareDecimals } from '../utils/amount-compare';
import { remainingInvoiceAmount } from '../utils/verify-invoice-payment';
import { textMemoMatchesInvoice } from '../utils/memo-normalize';

type SponsorInvoice = {
  id: string;
  status: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  amount: number;
  receivedAmount?: string;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  expiresAt: Date;
  feeSponsorshipEnabled?: boolean;
};

type StoredSponsorship = {
  signedXdr: string | null;
  status: string;
};

export class FeeSponsorError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
  ) {
    super(message);
    this.name = 'FeeSponsorError';
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const memoryUsage = new Map<string, {
  invoiceId: string;
  innerHash: string;
  clientHash: string;
  day: string;
  feeStroops: bigint;
  status: string;
  signedXdr: string | null;
}>();

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function dailyBudgetStroops(): bigint {
  return BigInt(positiveInt(process.env.FEE_SPONSOR_DAILY_BUDGET_STROOPS, 5_000_000));
}

function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function hashClient(clientAddress: string): string {
  return createHash('sha256').update(clientAddress).digest('hex');
}

function sameAsset(asset: StellarSdk.Asset, invoice: SponsorInvoice): boolean {
  if (invoice.assetCode === 'XLM') return asset.isNative() && !invoice.assetIssuer;
  return !asset.isNative() && asset.code === invoice.assetCode && asset.issuer === invoice.assetIssuer;
}

function verifyInnerSignatures(
  transaction: StellarSdk.Transaction,
  account: StellarSdk.Horizon.AccountResponse,
): boolean {
  const threshold = account.thresholds.low_threshold;
  if (!Number.isInteger(threshold) || threshold <= 0) return false;

  const hash = transaction.hash();
  const validSigners = new Set<string>();
  for (const signature of transaction.signatures) {
    const hint = signature.hint().toString('hex');
    for (const signer of account.signers) {
      if (signer.type !== 'ed25519_public_key' || validSigners.has(signer.key)) continue;
      try {
        const keypair = StellarSdk.Keypair.fromPublicKey(signer.key);
        if (
          keypair.signatureHint().toString('hex') === hint &&
          keypair.verify(hash, signature.signature())
        ) {
          validSigners.add(signer.key);
        }
      } catch {
        // Hash-X and pre-authorized signers are not public-key signatures.
      }
    }
  }

  const weight = account.signers
    .filter((signer) => validSigners.has(signer.key))
    .reduce((sum, signer) => sum + signer.weight, 0);
  return weight >= threshold;
}

async function ensureUsageSchema(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS fee_sponsor_usage (
      invoice_id UUID NOT NULL,
      inner_hash VARCHAR(64) NOT NULL,
      client_hash VARCHAR(64) NOT NULL,
      usage_day DATE NOT NULL,
      fee_stroops BIGINT NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      signed_xdr TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (invoice_id, inner_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_fee_sponsor_daily_client
      ON fee_sponsor_usage (usage_day, client_hash);
  `);
}

async function getStored(invoiceId: string, innerHash: string): Promise<StoredSponsorship | undefined> {
  if (!process.env.DATABASE_URL) {
    const row = memoryUsage.get(`${invoiceId}:${innerHash}`);
    return row ? { signedXdr: row.signedXdr, status: row.status } : undefined;
  }
  await ensureUsageSchema();
  const result = await pool.query(
    'SELECT signed_xdr, status FROM fee_sponsor_usage WHERE invoice_id = $1 AND inner_hash = $2',
    [invoiceId, innerHash],
  );
  const row = result.rows[0];
  return row ? { signedXdr: row.signed_xdr, status: row.status } : undefined;
}

async function reserveUsage(
  invoiceId: string,
  innerHash: string,
  clientHash: string,
  feeStroops: bigint,
): Promise<StoredSponsorship | undefined> {
  const day = utcDay();
  const key = `${invoiceId}:${innerHash}`;
  if (!process.env.DATABASE_URL) {
    const existing = memoryUsage.get(key);
    if (existing) return { signedXdr: existing.signedXdr, status: existing.status };
    const rows = [...memoryUsage.values()].filter((row) => row.day === day);
    const invoiceCount = [...memoryUsage.values()].filter((row) => row.invoiceId === invoiceId).length;
    const clientCount = rows.filter((row) => row.clientHash === clientHash).length;
    const spent = rows.reduce((sum, row) => sum + row.feeStroops, 0n);
    if (
      invoiceCount >= positiveInt(process.env.FEE_SPONSOR_MAX_INVOICE_ATTEMPTS, 10) ||
      clientCount >= positiveInt(process.env.FEE_SPONSOR_MAX_CLIENT_DAILY, 10) ||
      spent + feeStroops > dailyBudgetStroops()
    ) {
      throw new FeeSponsorError('Sponsorship limit reached', 429);
    }
    memoryUsage.set(key, {
      invoiceId, innerHash, clientHash, day, feeStroops, status: 'pending', signedXdr: null,
    });
    return undefined;
  }

  await ensureUsageSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [day]);
    const existing = await client.query(
      'SELECT signed_xdr, status FROM fee_sponsor_usage WHERE invoice_id = $1 AND inner_hash = $2',
      [invoiceId, innerHash],
    );
    if (existing.rows[0]) {
      await client.query('COMMIT');
      return { signedXdr: existing.rows[0].signed_xdr, status: existing.rows[0].status };
    }
    const limits = await client.query(
      `SELECT
        (SELECT COUNT(*) FROM fee_sponsor_usage WHERE invoice_id = $1) AS invoice_count,
        (SELECT COUNT(*) FROM fee_sponsor_usage WHERE client_hash = $2 AND usage_day = $3) AS client_count,
        COALESCE(SUM(fee_stroops), 0) AS spent
       FROM fee_sponsor_usage WHERE usage_day = $3`,
      [invoiceId, clientHash, day],
    );
    const counts = limits.rows[0];
    if (
      Number(counts.invoice_count) >= positiveInt(process.env.FEE_SPONSOR_MAX_INVOICE_ATTEMPTS, 10) ||
      Number(counts.client_count) >= positiveInt(process.env.FEE_SPONSOR_MAX_CLIENT_DAILY, 10) ||
      BigInt(counts.spent) + feeStroops > dailyBudgetStroops()
    ) {
      await client.query('ROLLBACK');
      throw new FeeSponsorError('Sponsorship limit reached', 429);
    }
    await client.query(
      `INSERT INTO fee_sponsor_usage
        (invoice_id, inner_hash, client_hash, usage_day, fee_stroops, status)
       VALUES ($1, $2, $3, $4, $5, 'pending')`,
      [invoiceId, innerHash, clientHash, day, feeStroops.toString()],
    );
    await client.query('COMMIT');
    return undefined;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* transaction may already be closed */ }
    throw error;
  } finally {
    client.release();
  }
}

async function finishUsage(invoiceId: string, innerHash: string, signedXdr: string): Promise<void> {
  if (!process.env.DATABASE_URL) {
    const row = memoryUsage.get(`${invoiceId}:${innerHash}`);
    if (row) {
      row.status = 'signed';
      row.signedXdr = signedXdr;
    }
    return;
  }
  await ensureUsageSchema();
  await pool.query(
    `UPDATE fee_sponsor_usage SET status = 'signed', signed_xdr = $3
     WHERE invoice_id = $1 AND inner_hash = $2`,
    [invoiceId, innerHash, signedXdr],
  );
}

export class FeeSponsorService {
  async sponsor(
    invoice: SponsorInvoice,
    innerXdr: string,
    clientAddress: string,
  ): Promise<{ signedXdr: string; hash: string }> {
    const secret = process.env.FEE_SPONSOR_SECRET_KEY?.trim();
    if (!secret) throw new FeeSponsorError('Fee sponsorship is not configured', 503);
    const sponsor = StellarSdk.Keypair.fromSecret(secret);
    if (invoice.status !== 'PENDING' || !invoice.feeSponsorshipEnabled) {
      throw new FeeSponsorError('This invoice is not eligible for fee sponsorship', 409);
    }

    let inner: StellarSdk.Transaction;
    try {
      const decoded = StellarSdk.TransactionBuilder.fromXDR(innerXdr, NETWORK_PASSPHRASE);
      if (!(decoded instanceof StellarSdk.Transaction)) {
        throw new FeeSponsorError('Nested fee-bump transactions are not supported');
      }
      inner = decoded;
    } catch (error) {
      if (error instanceof FeeSponsorError) throw error;
      throw new FeeSponsorError('Invalid inner transaction envelope');
    }

    const innerHash = inner.hash().toString('hex');
    const cached = await getStored(invoice.id, innerHash);
    if (cached?.signedXdr) {
      const bump = StellarSdk.TransactionBuilder.fromXDR(cached.signedXdr, NETWORK_PASSPHRASE);
      return { signedXdr: cached.signedXdr, hash: bump.hash().toString('hex') };
    }
    if (cached) throw new FeeSponsorError('Sponsorship request is already being processed', 409);

    if (inner.source === invoice.sellerPublicKey || inner.source === sponsor.publicKey()) {
      throw new FeeSponsorError('Seller and sponsor accounts cannot be the payer');
    }
    const maxTime = Number(inner.timeBounds?.maxTime ?? 0);
    const minTime = Number(inner.timeBounds?.minTime ?? 0);
    const now = Math.floor(Date.now() / 1000);
    if (
      !Number.isSafeInteger(maxTime) ||
      maxTime <= now ||
      maxTime > Math.floor(invoice.expiresAt.getTime() / 1000) ||
      minTime > now
    ) {
      throw new FeeSponsorError('Inner transaction time bounds are missing or exceed invoice expiry');
    }

    const remaining = remainingInvoiceAmount(invoice.amount, invoice.receivedAmount ?? '0');
    const operations = inner.operations;
    const payments = operations.filter((operation) => operation.type === 'payment');
    if (payments.length !== 1 || operations.length < 1 || operations.length > 2) {
      throw new FeeSponsorError('Only one invoice payment and an optional payer trustline operation are allowed');
    }
    const payment = payments[0];
    if (
      payment.destination !== (invoice.sellerMuxedAddress || invoice.sellerPublicKey) ||
      !(payment.asset instanceof StellarSdk.Asset) ||
      !sameAsset(payment.asset, invoice) ||
      compareDecimals(payment.amount, '0') <= 0 ||
      compareDecimals(payment.amount, remaining) > 0
    ) {
      throw new FeeSponsorError('Payment operation does not match the invoice or remaining amount');
    }
    if (operations.some((operation) =>
      operation !== payment &&
      (operation.type !== 'changeTrust' ||
        operation.source !== undefined && operation.source !== inner.source ||
        !(operation.line instanceof StellarSdk.Asset) ||
        !sameAsset(operation.line, invoice))
    )) {
      throw new FeeSponsorError('Only the payer trustline for this invoice asset may accompany payment');
    }
    if (
      inner.memo.type !== 'text' ||
      !textMemoMatchesInvoice(String(inner.memo.value), 'text', invoice.memo)
    ) {
      throw new FeeSponsorError('Inner transaction must use this invoice text memo');
    }

    const payer = await server.loadAccount(inner.source);
    if (BigInt(inner.sequence) !== BigInt(payer.sequence) + 1n) {
      throw new FeeSponsorError('Inner transaction sequence is not current');
    }
    if (!verifyInnerSignatures(inner, payer)) {
      throw new FeeSponsorError('Inner transaction does not meet the payer account signature threshold');
    }

    const [stats, sponsorAccount] = await Promise.all([
      server.feeStats(),
      server.loadAccount(sponsor.publicKey()),
    ]);
    const cap = positiveInt(process.env.FEE_SPONSOR_MAX_FEE_STROOPS, 100_000);
    const percentile = Number(stats.fee_charged?.p90 ?? StellarSdk.BASE_FEE);
    if (!Number.isSafeInteger(percentile) || percentile <= 0) {
      throw new FeeSponsorError('Current network fee statistics are unavailable', 503);
    }
    const baseFee = Math.min(cap, Math.max(Number(StellarSdk.BASE_FEE), percentile));
    const feeStroops = BigInt(baseFee) * BigInt(operations.length + 1);
    const nativeBalance = sponsorAccount.balances.find((balance) => balance.asset_type === 'native');
    if (!nativeBalance || amountToStroops(nativeBalance.balance) < feeStroops) {
      throw new FeeSponsorError('Fee sponsor account has insufficient XLM', 503);
    }

    const reservation = await reserveUsage(
      invoice.id,
      innerHash,
      hashClient(clientAddress),
      feeStroops,
    );
    if (reservation?.signedXdr) {
      const bump = StellarSdk.TransactionBuilder.fromXDR(reservation.signedXdr, NETWORK_PASSPHRASE);
      return { signedXdr: reservation.signedXdr, hash: bump.hash().toString('hex') };
    }
    if (reservation) throw new FeeSponsorError('Sponsorship request is already being processed', 409);

    const feeBump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
      sponsor.publicKey(),
      String(baseFee),
      inner,
      NETWORK_PASSPHRASE,
    );
    feeBump.sign(sponsor);
    const signedXdr = feeBump.toXDR();
    try {
      await finishUsage(invoice.id, innerHash, signedXdr);
    } catch (error) {
      throw new FeeSponsorError('Could not persist the sponsored transaction', 503);
    }
    console.info('Fee sponsorship signed', { invoiceId: invoice.id, innerHash });
    return { signedXdr, hash: feeBump.hash().toString('hex') };
  }
}

export const feeSponsorService = new FeeSponsorService();

export async function getFeeSponsorHealthDetail(): Promise<{
  configured: boolean;
  sponsorBalance?: string;
  remainingDailyBudgetStroops?: string;
}> {
  if (!process.env.FEE_SPONSOR_SECRET_KEY?.trim()) return { configured: false };
  const sponsor = StellarSdk.Keypair.fromSecret(process.env.FEE_SPONSOR_SECRET_KEY.trim());
  const account = await server.loadAccount(sponsor.publicKey());
  const balance = account.balances.find((item) => item.asset_type === 'native')?.balance ?? '0';
  let spent = 0n;
  if (process.env.DATABASE_URL) {
    await ensureUsageSchema();
    const result = await pool.query(
      'SELECT COALESCE(SUM(fee_stroops), 0) AS spent FROM fee_sponsor_usage WHERE usage_day = $1',
      [utcDay()],
    );
    spent = BigInt(result.rows[0]?.spent ?? 0);
  } else {
    spent = [...memoryUsage.values()]
      .filter((row) => row.day === utcDay())
      .reduce((sum, row) => sum + row.feeStroops, 0n);
  }
  const budget = dailyBudgetStroops();
  return {
    configured: true,
    sponsorBalance: balance,
    remainingDailyBudgetStroops: (spent >= budget ? 0n : budget - spent).toString(),
  };
}
