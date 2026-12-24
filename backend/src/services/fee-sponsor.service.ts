import * as Stellar from '@stellar/stellar-sdk';
import { pool } from '../config/database';
import { getConfig } from '../config/env';
import { NETWORK_PASSPHRASE, STELLAR_NETWORK, server } from '../config/stellar';
import { amountToStroops, compareDecimals } from '../utils/amount-compare';
import { textMemoMatchesInvoice } from '../utils/memo-normalize';
import { remainingInvoiceAmount } from '../utils/verify-invoice-payment';
import logger from '../utils/log';

export class FeeSponsorError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'FeeSponsorError';
  }
}

/** Longest validity, in seconds from now, of an inner transaction the sponsor wraps. */
export const FEE_SPONSOR_WINDOW_SECONDS = 300;
/** Native balance the sponsor keeps beyond the fee: two base reserves. */
const SPONSOR_MIN_BALANCE = 10_000_000n;

export type SponsorInvoice = {
  id: string;
  status: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  amount: bigint | number | string;
  receivedAmount?: bigint | number | string;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  expiresAt: Date;
  feeSponsorshipEnabled?: boolean;
  payees?: Array<{ address: string; bps: number }>;
};

export type FeeSponsorRecord = {
  innerHash: string;
  invoiceId: string;
  payer: string;
  sponsor: string;
  feeStroops: bigint;
  signedXdr: string;
};

export type FeeSponsorLimits = {
  perInvoice: number;
  perPayerDaily: number;
  dailyBudgetStroops: bigint;
};

export interface FeeSponsorStore {
  /** The signed fee bump already issued for this inner hash, if any. */
  find(innerHash: string): Promise<string | undefined>;
  /**
   * Check every limit and record the envelope in one atomic step. Returns the
   * stored envelope, which is an earlier one when the inner hash already exists.
   */
  reserve(record: FeeSponsorRecord, limits: FeeSponsorLimits): Promise<string>;
}

/** True when a sponsor key and a database are configured. */
export function feeSponsorshipConfigured(): boolean {
  const config = getConfig();
  return Boolean(config.feeSponsorSecretKey && config.databaseUrl);
}

function sellerOptedIn(invoice: Pick<SponsorInvoice, 'feeSponsorshipEnabled' | 'sellerPublicKey' | 'payees'>): boolean {
  return invoice.feeSponsorshipEnabled === true &&
    !(invoice.payees && invoice.payees.length > 0) &&
    getConfig().feeSponsorSellerAllowlist.includes(invoice.sellerPublicKey);
}

/** True when this deployment can sponsor the network fee for the invoice. */
export function feeSponsorshipEnabled(
  invoice: Pick<SponsorInvoice, 'feeSponsorshipEnabled' | 'sellerPublicKey' | 'payees'>,
): boolean {
  return feeSponsorshipConfigured() && sellerOptedIn(invoice);
}

function utcDayStart(now: number): Date {
  const day = new Date(now);
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
}

let schemaReady: Promise<unknown> | undefined;
async function ensureFeeSponsorTable() {
  if (!schemaReady) {
    schemaReady = pool.query(`CREATE TABLE IF NOT EXISTS fee_sponsorships (
      network VARCHAR(12) NOT NULL, inner_hash VARCHAR(64) NOT NULL,
      invoice_id TEXT NOT NULL, payer VARCHAR(56) NOT NULL, sponsor VARCHAR(56) NOT NULL,
      fee_stroops BIGINT NOT NULL, signed_xdr TEXT NOT NULL,
      issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (network, inner_hash)
    );
    CREATE INDEX IF NOT EXISTS idx_fee_sponsorships_invoice ON fee_sponsorships (network, invoice_id);
    CREATE INDEX IF NOT EXISTS idx_fee_sponsorships_payer ON fee_sponsorships (network, payer, issued_at);
    CREATE INDEX IF NOT EXISTS idx_fee_sponsorships_day ON fee_sponsorships (network, issued_at)`)
      .catch((error) => { schemaReady = undefined; throw error; });
  }
  await schemaReady;
}

/** Postgres store: one advisory lock serializes every limit check and insert. */
export const postgresFeeSponsorStore: FeeSponsorStore = {
  async find(innerHash) {
    await ensureFeeSponsorTable();
    const { rows: [row] } = await pool.query(
      'SELECT signed_xdr FROM fee_sponsorships WHERE network = $1 AND inner_hash = $2',
      [STELLAR_NETWORK, innerHash],
    );
    return row?.signed_xdr;
  },

  async reserve(record, limits) {
    await ensureFeeSponsorTable();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`fee-sponsor:${STELLAR_NETWORK}`]);
      const { rows: [existing] } = await client.query(
        'SELECT signed_xdr FROM fee_sponsorships WHERE network = $1 AND inner_hash = $2',
        [STELLAR_NETWORK, record.innerHash],
      );
      if (existing) {
        await client.query('COMMIT');
        return existing.signed_xdr as string;
      }
      const { rows: [counts] } = await client.query(
        `SELECT
          (SELECT COUNT(*) FROM fee_sponsorships WHERE network = $1 AND invoice_id = $2) AS invoice_count,
          (SELECT COUNT(*) FROM fee_sponsorships WHERE network = $1 AND payer = $3 AND issued_at >= $4) AS payer_daily,
          (SELECT COALESCE(SUM(fee_stroops), 0) FROM fee_sponsorships WHERE network = $1 AND issued_at >= $4) AS spent`,
        [STELLAR_NETWORK, record.invoiceId, record.payer, utcDayStart(Date.now())],
      );
      if (Number(counts.invoice_count) >= limits.perInvoice ||
          Number(counts.payer_daily) >= limits.perPayerDaily ||
          BigInt(counts.spent) + record.feeStroops > limits.dailyBudgetStroops) {
        throw new FeeSponsorError(429, 'Fee sponsorship limit reached. Try again later.');
      }
      await client.query(
        `INSERT INTO fee_sponsorships
          (network, inner_hash, invoice_id, payer, sponsor, fee_stroops, signed_xdr)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [STELLAR_NETWORK, record.innerHash, record.invoiceId, record.payer, record.sponsor,
          record.feeStroops.toString(), record.signedXdr],
      );
      await client.query('COMMIT');
      return record.signedXdr;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  },
};

function sameAsset(asset: Stellar.Asset, invoice: SponsorInvoice): boolean {
  if (invoice.assetCode === 'XLM') return asset.isNative();
  return !asset.isNative() && asset.getCode() === invoice.assetCode && asset.getIssuer() === invoice.assetIssuer;
}

function memoText(memo: Stellar.Memo): string | undefined {
  if (memo.type !== 'text') return undefined;
  const value = memo.value as unknown;
  return Buffer.isBuffer(value) ? value.toString('utf8') : typeof value === 'string' ? value : undefined;
}

function decodeInner(xdr: string): Stellar.Transaction {
  let decoded: Stellar.Transaction | Stellar.FeeBumpTransaction;
  try {
    decoded = Stellar.TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
  } catch {
    throw new FeeSponsorError(400, 'Invalid inner transaction envelope.');
  }
  if (!(decoded instanceof Stellar.Transaction)) {
    throw new FeeSponsorError(400, 'Only a regular transaction can be sponsored.');
  }
  return decoded;
}

/** The inner transaction must be exactly this invoice's payment, from the payer. */
function checkInnerPayment(
  invoice: SponsorInvoice,
  inner: Stellar.Transaction,
  payer: string,
  sponsor: string,
  nowSeconds: number,
): void {
  if (!Stellar.StrKey.isValidEd25519PublicKey(inner.source) || inner.source !== payer) {
    throw new FeeSponsorError(400, 'The payer must be the inner transaction source.');
  }
  if (payer === invoice.sellerPublicKey || payer === sponsor) {
    throw new FeeSponsorError(400, 'Invalid payer.');
  }
  if (inner.operations.length !== 1) {
    throw new FeeSponsorError(400, 'Only a single invoice payment can be sponsored.');
  }
  const [operation] = inner.operations;
  if (operation.source !== undefined && operation.source !== payer) {
    throw new FeeSponsorError(400, 'Only a single invoice payment can be sponsored.');
  }

  const remaining = remainingInvoiceAmount(invoice.amount, invoice.receivedAmount ?? '0');
  if (compareDecimals(remaining, '0') <= 0) {
    throw new FeeSponsorError(409, 'This invoice has no remaining balance.');
  }
  const destination = invoice.sellerMuxedAddress || invoice.sellerPublicKey;
  const matches =
    (operation.type === 'payment' &&
      operation.destination === destination &&
      sameAsset(operation.asset, invoice) &&
      compareDecimals(operation.amount, remaining) === 0) ||
    (operation.type === 'pathPaymentStrictReceive' &&
      operation.destination === destination &&
      sameAsset(operation.destAsset, invoice) &&
      compareDecimals(operation.destAmount, remaining) === 0);
  if (!matches) {
    throw new FeeSponsorError(400, 'The payment does not match this invoice.');
  }

  const text = memoText(inner.memo);
  if (text === undefined || !textMemoMatchesInvoice(text, 'text', invoice.memo)) {
    throw new FeeSponsorError(400, 'The payment does not carry this invoice memo.');
  }

  const minTime = Number(inner.timeBounds?.minTime ?? 0);
  const maxTime = Number(inner.timeBounds?.maxTime ?? 0);
  if (!Number.isSafeInteger(maxTime) || maxTime <= nowSeconds || minTime > nowSeconds ||
      maxTime > nowSeconds + FEE_SPONSOR_WINDOW_SECONDS ||
      maxTime > Math.floor(invoice.expiresAt.getTime() / 1000)) {
    throw new FeeSponsorError(400, 'The payment time bounds are missing or too long.');
  }
}

/** Payments need the medium threshold; only ed25519 signers can sign here. */
function meetsPaymentThreshold(transaction: Stellar.Transaction, account: Stellar.Horizon.AccountResponse): boolean {
  const threshold = Math.max(1, Number(account.thresholds.med_threshold));
  const hash = transaction.hash();
  let weight = 0;
  for (const signer of account.signers) {
    if (signer.type !== 'ed25519_public_key' || signer.weight <= 0) continue;
    const key = Stellar.Keypair.fromPublicKey(signer.key);
    const hint = key.signatureHint();
    if (transaction.signatures.some((signature) =>
      signature.hint().equals(hint) && key.verify(hash, signature.signature()))) {
      weight += signer.weight;
    }
  }
  return weight >= threshold;
}

function signatureSet(transaction: Stellar.Transaction): string {
  return transaction.signatures.map((signature) => signature.toXDR('base64')).sort().join(',');
}

/** Return an earlier envelope only to a caller presenting the same signed payment. */
function earlierEnvelope(signedXdr: string, inner: Stellar.Transaction) {
  const bump = Stellar.TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  if (!(bump instanceof Stellar.FeeBumpTransaction) ||
      signatureSet(bump.innerTransaction) !== signatureSet(inner)) {
    throw new FeeSponsorError(409, 'This payment was already sponsored.');
  }
  return { signedXdr, hash: bump.hash().toString('hex') };
}

export class FeeSponsorService {
  constructor(private readonly store: FeeSponsorStore = postgresFeeSponsorStore) {}

  async sponsor(
    invoice: SponsorInvoice,
    innerXdr: string,
    payer: string,
    now: number = Date.now(),
  ): Promise<{ signedXdr: string; hash: string }> {
    const config = getConfig();
    if (!config.feeSponsorSecretKey || !sellerOptedIn(invoice)) {
      throw new FeeSponsorError(404, 'Fee sponsorship is not enabled for this invoice.');
    }
    if (invoice.status !== 'PENDING' || invoice.expiresAt.getTime() <= now) {
      throw new FeeSponsorError(409, 'This invoice cannot receive a sponsored payment.');
    }
    const signer = Stellar.Keypair.fromSecret(config.feeSponsorSecretKey);
    const inner = decodeInner(innerXdr);
    checkInnerPayment(invoice, inner, payer, signer.publicKey(), Math.floor(now / 1000));
    const innerHash = inner.hash().toString('hex');

    const issued = await this.store.find(innerHash);
    if (issued) return earlierEnvelope(issued, inner);

    const payerAccount = await server.loadAccount(payer);
    if (BigInt(inner.sequence) !== BigInt(payerAccount.sequence) + 1n) {
      throw new FeeSponsorError(400, 'The payment sequence number is not current.');
    }
    if (!meetsPaymentThreshold(inner, payerAccount)) {
      throw new FeeSponsorError(400, 'The payment is not signed by the payer.');
    }

    const [stats, sponsorAccount] = await Promise.all([
      server.feeStats(),
      server.loadAccount(signer.publicKey()),
    ]);
    const cap = BigInt(config.feeSponsorMaxFeeStroops);
    const p90 = Number(stats.fee_charged?.p90);
    const networkFee = BigInt(Number.isSafeInteger(p90) && p90 > 0 ? Math.max(p90, Number(Stellar.BASE_FEE)) : Number(Stellar.BASE_FEE));
    const innerRate = BigInt(inner.fee) / BigInt(inner.operations.length);
    let baseFee = networkFee < cap ? networkFee : cap;
    if (innerRate > baseFee) baseFee = innerRate;
    if (baseFee > cap) {
      throw new FeeSponsorError(400, 'The payment fee is above the sponsored limit.');
    }
    const feeStroops = baseFee * BigInt(inner.operations.length + 1);
    const native = sponsorAccount.balances.find((line) => line.asset_type === 'native');
    const available = native
      ? amountToStroops(native.balance) - amountToStroops(('selling_liabilities' in native && native.selling_liabilities) || '0')
      : 0n;
    if (available < feeStroops + SPONSOR_MIN_BALANCE) {
      throw new FeeSponsorError(503, 'Fee sponsorship is temporarily unavailable.');
    }

    const bump = Stellar.TransactionBuilder.buildFeeBumpTransaction(
      signer.publicKey(), baseFee.toString(), inner, NETWORK_PASSPHRASE,
    );
    bump.sign(signer);
    const signedXdr = bump.toXDR();
    const stored = await this.store.reserve(
      { innerHash, invoiceId: invoice.id, payer, sponsor: signer.publicKey(), feeStroops, signedXdr },
      {
        perInvoice: config.feeSponsorMaxInvoiceAttempts,
        perPayerDaily: config.feeSponsorMaxPayerDaily,
        dailyBudgetStroops: BigInt(config.feeSponsorDailyBudgetStroops),
      },
    );
    if (stored !== signedXdr) return earlierEnvelope(stored, inner);
    logger.info('Fee sponsorship signed', { invoiceId: invoice.id, innerHash });
    return { signedXdr, hash: bump.hash().toString('hex') };
  }
}

export const feeSponsorService = new FeeSponsorService();
