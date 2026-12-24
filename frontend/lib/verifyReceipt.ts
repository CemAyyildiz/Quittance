/**
 * Wallet-free, independent verification of a Quittance receipt.
 *
 * The receipt (from the public invoice API or an exported proof JSON) is
 * checked against Stellar itself: the payment transaction on Horizon, the
 * canonical digest recomputed in the browser, and the seller-keyed anchor
 * read from the receipt contract through Soroban RPC.
 *
 * Results carry codes and raw values only; the page renders all copy through
 * the message catalog.
 */
import { extractBaseAddress, MuxedAccount, StrKey } from '@stellar/stellar-sdk';

import { getTransaction, server } from './stellar';
import {
  findAnchorInvocation,
  readAnchoredReceipt,
  type AnchorReadResult,
  type ReadAnchoredReceiptOptions,
} from './anchor';
import {
  computeReceiptDigest,
  getCanonicalDigestInputs,
  getConfiguredNetworkName,
  isValidDigestHex,
  networkPassphraseFor,
  normalizeNetworkName,
  receiptAmountStroops,
  type CanonicalDigestFields,
  type StellarNetworkName,
} from './receiptDigest';

const TX_HASH_REGEX = /^[0-9a-fA-F]{64}$/;

/** Largest proof JSON accepted (pasted or uploaded), in bytes. */
export const MAX_PROOF_JSON_BYTES = 256 * 1024;

/** Invoice statuses that have a settled payment receipt to verify. */
export const VERIFIABLE_STATUSES: readonly string[] = ['PAID', 'REFUNDED'];

export interface ReceiptPayment {
  txHash: string;
  amount: string;
  payerPublicKey?: string;
  ledger?: number;
}

/**
 * Sanitized public receipt fields used for verification.
 * Intentionally excludes customerEmail, sellerEmail, and payerEmail.
 */
export interface PublicReceiptRecord {
  id?: string;
  invoiceNumber?: string;
  network?: string;
  networkPassphrase?: string;
  status?: string;
  amount: number | string;
  assetCode: string;
  assetIssuer?: string;
  memo?: string;
  sellerPublicKey: string;
  sellerMuxedAddress?: string;
  sellerName?: string;
  payerPublicKey?: string;
  paymentTxHash?: string;
  ledger?: number;
  paymentLedger?: number;
  payments?: ReceiptPayment[];
  paidAt?: string;
  createdAt?: string;
  anchoringTxHash?: string;
  claimedCanonicalDigest?: string;
}

export type MismatchField =
  | 'network'
  | 'transaction'
  | 'success'
  | 'destination'
  | 'payer'
  | 'asset'
  | 'amount'
  | 'memo'
  | 'ledger'
  | 'digest'
  | 'anchorTransaction'
  | 'anchorDigest'
  | 'anchorInvoice';

export interface VerificationMismatch {
  field: MismatchField;
  /** Raw expected value; empty when there is none. */
  expected: string;
  /** Raw observed value; empty when there is none. */
  actual: string;
}

export type HorizonCheckField =
  | 'success'
  | 'destination'
  | 'payer'
  | 'asset'
  | 'amount'
  | 'memo'
  | 'ledger';

export interface HorizonFieldCheck {
  field: HorizonCheckField;
  expected: string;
  actual: string;
  matched: boolean;
}

export type HorizonVerificationResult =
  | { status: 'verified'; txHash: string; ledger?: number; createdAt?: string; checks: HorizonFieldCheck[] }
  | {
      status: 'mismatch';
      txHash: string;
      ledger?: number;
      createdAt?: string;
      checks: HorizonFieldCheck[];
      mismatches: VerificationMismatch[];
    }
  | { status: 'unavailable'; txHash: string; detail?: string };

export type VerificationOutcome =
  | 'verified_and_anchored'
  | 'verified_not_anchored'
  | 'mismatch'
  | 'unavailable'
  | 'not_paid';

export interface ReceiptVerificationReport {
  outcome: VerificationOutcome;
  source: 'api' | 'json';
  receipt: PublicReceiptRecord;
  configuredNetwork: StellarNetworkName;
  computedDigest?: string;
  digestInputs?: CanonicalDigestFields;
  horizon?: HorizonVerificationResult;
  anchor?: AnchorReadResult;
  mismatches: VerificationMismatch[];
  /** Technical error text from a network call, shown verbatim. */
  detail?: string;
}

export interface HorizonOperationRecord {
  type?: string;
  to?: string;
  to_muxed?: string;
  to_muxed_id?: string | number;
  from?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  transaction_successful?: boolean;
}

export interface HorizonTransactionRecord {
  hash?: string;
  successful?: boolean;
  source_account?: string;
  envelope_xdr?: string;
  memo?: string | null;
  memo_type?: string | null;
  ledger_attr?: number;
  ledger?: number;
  created_at?: string;
}

export interface VerifyReceiptOptions {
  source?: 'api' | 'json';
  configuredNetwork?: StellarNetworkName;
  anchorOptions?: ReadAnchoredReceiptOptions;
  /** Payment transaction and its operations (defaults to Horizon). */
  fetchHorizonTx?: (txHash: string) => Promise<{
    transaction: HorizonTransactionRecord;
    operations: HorizonOperationRecord[];
  }>;
  /** A transaction record by hash, used for the anchoring transaction. */
  fetchTransaction?: (txHash: string) => Promise<HorizonTransactionRecord>;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function asOptionalRawString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asOptionalLedger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return undefined;
}

function sanitizePayments(value: unknown): ReceiptPayment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const payments: ReceiptPayment[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const txHash = asTrimmedString(record.txHash);
    const amount =
      typeof record.amount === 'number' ? String(record.amount) : asTrimmedString(record.amount);
    if (!txHash || !amount) continue;
    const payerPublicKey = asTrimmedString(record.payerPublicKey);
    const ledger = asOptionalLedger(record.ledger);
    payments.push({
      txHash,
      amount,
      ...(payerPublicKey ? { payerPublicKey } : {}),
      ...(ledger !== undefined ? { ledger } : {}),
    });
  }
  return payments;
}

/**
 * Pick only safe public verification fields from an invoice or proof object.
 * Never retains customerEmail, sellerEmail, or payerEmail.
 */
export function sanitizePublicReceipt(raw: Record<string, unknown>): PublicReceiptRecord {
  const id = asOptionalRawString(raw.id ?? raw.invoiceId);
  const amountRaw = raw.amount;
  const amount: number | string =
    typeof amountRaw === 'number' || typeof amountRaw === 'string' ? amountRaw : '';
  const assetIssuer = asTrimmedString(raw.assetIssuer);
  const sellerMuxedAddress = asTrimmedString(raw.sellerMuxedAddress);
  const payerPublicKey = asTrimmedString(raw.payerPublicKey);
  const paymentTxHash = asTrimmedString(raw.paymentTxHash);
  const ledger = asOptionalLedger(raw.ledger);
  const paymentLedger = asOptionalLedger(raw.paymentLedger);
  const memo = asOptionalRawString(raw.memo);
  const status = asTrimmedString(raw.status)?.toUpperCase();
  const network = asTrimmedString(raw.network);
  const networkPassphrase = asTrimmedString(raw.networkPassphrase);
  const payments = sanitizePayments(raw.payments);
  const invoiceNumber = asTrimmedString(raw.invoiceNumber);
  const sellerName = asTrimmedString(raw.sellerName);
  const paidAt = asTrimmedString(raw.paidAt);
  const createdAt = asTrimmedString(raw.createdAt);
  const anchoringTxHash = asTrimmedString(raw.anchoringTxHash);
  const claimed = raw.canonicalDigest ?? raw.digest;
  const claimedCanonicalDigest = isValidDigestHex(claimed) ? claimed.trim().toLowerCase() : undefined;

  return {
    ...(id !== undefined ? { id } : {}),
    ...(invoiceNumber ? { invoiceNumber } : {}),
    ...(network ? { network } : {}),
    ...(networkPassphrase ? { networkPassphrase } : {}),
    ...(status ? { status } : {}),
    amount,
    assetCode: asTrimmedString(raw.assetCode) ?? '',
    ...(assetIssuer ? { assetIssuer } : {}),
    ...(memo !== undefined ? { memo } : {}),
    sellerPublicKey: asTrimmedString(raw.sellerPublicKey) ?? '',
    ...(sellerMuxedAddress ? { sellerMuxedAddress } : {}),
    ...(sellerName ? { sellerName } : {}),
    ...(payerPublicKey ? { payerPublicKey } : {}),
    ...(paymentTxHash ? { paymentTxHash } : {}),
    ...(ledger !== undefined ? { ledger } : {}),
    ...(paymentLedger !== undefined ? { paymentLedger } : {}),
    ...(payments ? { payments } : {}),
    ...(paidAt ? { paidAt } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(anchoringTxHash ? { anchoringTxHash } : {}),
    ...(claimedCanonicalDigest ? { claimedCanonicalDigest } : {}),
  };
}

export type ProofJsonError =
  | 'tooLarge'
  | 'empty'
  | 'invalidJson'
  | 'notObject'
  | 'missingFields'
  | 'invalidTxHash'
  | 'invalidAmount';

export type ParseProofJsonResult =
  | { ok: true; receipt: PublicReceiptRecord }
  | { ok: false; error: ProofJsonError; fields?: string[] };

/** Parse and validate a pasted or uploaded proof JSON without contacting any API. */
export function parseProofJson(rawText: string): ParseProofJsonResult {
  if (new TextEncoder().encode(rawText).length > MAX_PROOF_JSON_BYTES) {
    return { ok: false, error: 'tooLarge' };
  }
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, error: 'empty' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'invalidJson' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'notObject' };
  }

  const envelope = parsed as Record<string, unknown>;
  const nested = [envelope.data, envelope.invoice, envelope.receipt].find(
    (value) => value && typeof value === 'object' && !Array.isArray(value),
  ) as Record<string, unknown> | undefined;
  const receipt = sanitizePublicReceipt(nested ?? envelope);

  // An explicitly unsettled invoice passes through so the page can explain
  // that there is nothing to verify.
  if (receipt.status && !VERIFIABLE_STATUSES.includes(receipt.status)) {
    return { ok: true, receipt };
  }

  const missing: string[] = [];
  if (!receipt.paymentTxHash) missing.push('paymentTxHash');
  if (!receipt.sellerPublicKey) missing.push('sellerPublicKey');
  if (receipt.amount === '') missing.push('amount');
  if (!receipt.assetCode) missing.push('assetCode');
  if (missing.length > 0) return { ok: false, error: 'missingFields', fields: missing };

  if (!TX_HASH_REGEX.test(receipt.paymentTxHash!)) return { ok: false, error: 'invalidTxHash' };
  try {
    receiptAmountStroops(receipt.amount);
  } catch {
    return { ok: false, error: 'invalidAmount' };
  }
  return { ok: true, receipt };
}

function isHorizonNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: string; status?: number; response?: { status?: number } };
  return err.response?.status === 404 || err.status === 404 || err.name === 'NotFoundError';
}

function errorDetail(error: unknown): string | undefined {
  return error instanceof Error && error.message ? error.message : undefined;
}

async function defaultFetchHorizonTx(txHash: string): Promise<{
  transaction: HorizonTransactionRecord;
  operations: HorizonOperationRecord[];
}> {
  const transaction = (await getTransaction(txHash)) as HorizonTransactionRecord;
  const page = await server.operations().forTransaction(txHash).call();
  const operations = Array.isArray(page?.records)
    ? (page.records as unknown as HorizonOperationRecord[])
    : [];
  return { transaction, operations };
}

async function defaultFetchTransaction(txHash: string): Promise<HorizonTransactionRecord> {
  return (await getTransaction(txHash)) as HorizonTransactionRecord;
}

function baseAccount(address: string): string {
  return StrKey.isValidMed25519PublicKey(address) ? extractBaseAddress(address) : address;
}

const PAYMENT_TYPES = new Set(['payment', 'path_payment_strict_receive', 'path_payment_strict_send']);

function destinationMatches(
  op: HorizonOperationRecord,
  expectedSeller: string,
  expectedMuxed?: string,
): boolean {
  const paymentTo = op.to?.trim() ?? '';
  if (!paymentTo) return false;
  const toIsMuxed = StrKey.isValidMed25519PublicKey(paymentTo);
  if (baseAccount(paymentTo) !== expectedSeller) return false;

  if (expectedMuxed) {
    const muxedAddress = op.to_muxed ?? (toIsMuxed ? paymentTo : undefined);
    if (muxedAddress !== expectedMuxed) return false;
    if (op.to_muxed_id !== undefined && op.to_muxed_id !== null) {
      try {
        if (String(op.to_muxed_id) !== MuxedAccount.fromAddress(expectedMuxed, '0').id()) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

function assetLabel(code: string, issuer?: string): string {
  return issuer ? `${code}:${issuer}` : code;
}

function assetMatches(
  op: HorizonOperationRecord,
  invoiceAssetCode: string,
  invoiceAssetIssuer?: string,
): { matched: boolean; expected: string; actual: string } {
  const expectedCode = invoiceAssetCode.trim() || 'XLM';
  const expectedIssuer = invoiceAssetIssuer?.trim() || undefined;
  const expectedIsNative = expectedCode.toUpperCase() === 'XLM' && !expectedIssuer;
  const expected = expectedIsNative ? 'XLM' : assetLabel(expectedCode, expectedIssuer);

  const paymentIsNative = op.asset_type === 'native';
  const paymentCode = paymentIsNative ? 'XLM' : (op.asset_code ?? '').trim();
  const paymentIssuer = paymentIsNative ? undefined : op.asset_issuer?.trim() || undefined;
  const actual = paymentIsNative ? 'XLM' : paymentCode ? assetLabel(paymentCode, paymentIssuer) : '';

  if (expectedIsNative) return { matched: paymentIsNative, expected, actual };
  const matched =
    !paymentIsNative &&
    paymentCode === expectedCode &&
    !!expectedIssuer &&
    paymentIssuer === expectedIssuer;
  return { matched, expected, actual };
}

function stroopsEqual(expected: string | number | undefined, actual: string | undefined): boolean {
  if (expected === undefined || expected === '' || actual === undefined) return false;
  try {
    return receiptAmountStroops(expected) === receiptAmountStroops(actual);
  } catch {
    return false;
  }
}

/**
 * Independently fetch the payment transaction from Horizon and check success,
 * destination, payer, asset, amount (the `payments[]` entry for this hash),
 * memo and ledger against the receipt.
 */
export async function verifyPaymentOnHorizon(
  receipt: PublicReceiptRecord,
  fetchHorizonTx: NonNullable<VerifyReceiptOptions['fetchHorizonTx']> = defaultFetchHorizonTx,
): Promise<HorizonVerificationResult> {
  const txHash = receipt.paymentTxHash?.trim() ?? '';
  if (!TX_HASH_REGEX.test(txHash)) {
    return {
      status: 'mismatch',
      txHash,
      checks: [],
      mismatches: [{ field: 'transaction', expected: '', actual: txHash }],
    };
  }

  let transaction: HorizonTransactionRecord;
  let operations: HorizonOperationRecord[];
  try {
    ({ transaction, operations } = await fetchHorizonTx(txHash));
  } catch (error) {
    if (isHorizonNotFoundError(error)) {
      return {
        status: 'mismatch',
        txHash,
        checks: [],
        mismatches: [{ field: 'transaction', expected: txHash, actual: '' }],
      };
    }
    return { status: 'unavailable', txHash, detail: errorDetail(error) };
  }

  const ledger = transaction?.ledger_attr ?? transaction?.ledger;
  const createdAt = transaction?.created_at;
  const payments = (operations ?? []).filter((op) => PAYMENT_TYPES.has(op?.type ?? ''));
  const paymentOp =
    payments.find((op) => destinationMatches(op, receipt.sellerPublicKey, receipt.sellerMuxedAddress)) ??
    payments[0];

  // What the receipt says this transaction paid: the matching payments[]
  // entry when the receipt lists its payments, otherwise the invoice itself.
  const entry = receipt.payments?.find((payment) => payment.txHash.toLowerCase() === txHash.toLowerCase());
  const expectedAmount = receipt.payments ? entry?.amount : String(receipt.amount);
  const expectedPayer = entry?.payerPublicKey ?? receipt.payerPublicKey ?? '';
  const expectedLedger = entry?.ledger ?? receipt.paymentLedger ?? receipt.ledger;
  const expectedMemo = receipt.memo ?? '';

  const checks: HorizonFieldCheck[] = [];
  const add = (field: HorizonCheckField, expected: string, actual: string, matched: boolean) =>
    checks.push({ field, expected, actual, matched });

  const succeeded =
    transaction?.successful === true && (paymentOp ? paymentOp.transaction_successful !== false : true);
  add('success', 'true', succeeded ? 'true' : 'false', succeeded);

  if (!paymentOp) {
    return {
      status: 'mismatch',
      txHash,
      ledger,
      createdAt,
      checks,
      mismatches: [
        ...(succeeded ? [] : [{ field: 'success' as const, expected: 'true', actual: 'false' }]),
        {
          field: 'destination',
          expected: receipt.sellerMuxedAddress || receipt.sellerPublicKey,
          actual: '',
        },
      ],
    };
  }

  add(
    'destination',
    receipt.sellerMuxedAddress || receipt.sellerPublicKey,
    paymentOp.to_muxed || paymentOp.to || '',
    destinationMatches(paymentOp, receipt.sellerPublicKey, receipt.sellerMuxedAddress),
  );

  const from = paymentOp.from?.trim() ?? '';
  add(
    'payer',
    expectedPayer,
    from,
    !!expectedPayer && !!from && baseAccount(from) === baseAccount(expectedPayer),
  );

  const asset = assetMatches(paymentOp, receipt.assetCode, receipt.assetIssuer);
  add('asset', asset.expected, asset.actual, asset.matched);

  add('amount', expectedAmount ?? '', paymentOp.amount ?? '', stroopsEqual(expectedAmount, paymentOp.amount));

  // A receipt without a memo must not verify: every Quittance payment carries
  // the invoice's text memo, and dropping it would match unrelated payments.
  const memoType = transaction?.memo_type ?? undefined;
  const memoValue = typeof transaction?.memo === 'string' ? transaction.memo : '';
  add(
    'memo',
    expectedMemo,
    memoValue,
    expectedMemo !== '' && (memoType === undefined || memoType === 'text') && memoValue === expectedMemo,
  );

  add(
    'ledger',
    expectedLedger === undefined ? '' : String(expectedLedger),
    ledger === undefined ? '' : String(ledger),
    expectedLedger !== undefined && ledger !== undefined && Number(ledger) === expectedLedger,
  );

  const mismatches = checks
    .filter((check) => !check.matched)
    .map(({ field, expected, actual }) => ({ field, expected, actual }));
  if (mismatches.length > 0) {
    return { status: 'mismatch', txHash, ledger, createdAt, checks, mismatches };
  }
  return { status: 'verified', txHash, ledger, createdAt, checks };
}

function checkReceiptNetwork(
  receipt: PublicReceiptRecord,
  configuredNetwork: StellarNetworkName,
): VerificationMismatch | null {
  if (receipt.network && normalizeNetworkName(receipt.network) !== configuredNetwork) {
    return { field: 'network', expected: configuredNetwork, actual: receipt.network };
  }
  const passphrase = networkPassphraseFor(configuredNetwork);
  if (receipt.networkPassphrase && receipt.networkPassphrase !== passphrase) {
    return { field: 'network', expected: passphrase, actual: receipt.networkPassphrase };
  }
  return null;
}

/**
 * Check the anchor: the recorded anchoring transaction must be the seller's
 * successful `anchor(seller, invoice_id, digest)` call, and the contract it
 * called must return the same digest from `get_anchor(seller, invoice_id)`.
 */
async function verifyAnchor(
  receipt: PublicReceiptRecord,
  computedDigest: string,
  networkPassphrase: string,
  options: VerifyReceiptOptions | undefined,
): Promise<{ anchor: AnchorReadResult; mismatches: VerificationMismatch[] }> {
  if (!receipt.id || !receipt.anchoringTxHash) return { anchor: { status: 'not_anchored' }, mismatches: [] };
  const invoiceId: string = receipt.id;
  const anchorTxHash: string = receipt.anchoringTxHash;
  const notTheAnchor = (actual = '') => ({
    anchor: { status: 'not_anchored' as const },
    mismatches: [{ field: 'anchorTransaction' as const, expected: anchorTxHash, actual }],
  });
  if (!TX_HASH_REGEX.test(anchorTxHash)) return notTheAnchor();

  let transaction: HorizonTransactionRecord;
  try {
    transaction = await (options?.fetchTransaction ?? defaultFetchTransaction)(anchorTxHash);
  } catch (error) {
    if (isHorizonNotFoundError(error)) return notTheAnchor();
    return { anchor: { status: 'unavailable', detail: errorDetail(error) }, mismatches: [] };
  }
  if (transaction?.successful !== true || typeof transaction.envelope_xdr !== 'string') {
    return notTheAnchor(anchorTxHash);
  }
  const invocation = findAnchorInvocation(
    transaction.envelope_xdr,
    { seller: receipt.sellerPublicKey, invoiceId },
    networkPassphrase,
  );
  if (!invocation) return notTheAnchor(anchorTxHash);

  const mismatches: VerificationMismatch[] = [];
  if (invocation.digest !== computedDigest) {
    mismatches.push({ field: 'anchorDigest', expected: computedDigest, actual: invocation.digest });
  }

  const anchor = await readAnchoredReceipt(
    { contractId: invocation.contractId, seller: receipt.sellerPublicKey, invoiceId },
    { ...options?.anchorOptions, networkPassphrase },
  );
  if (anchor.status === 'anchored' && anchor.digest !== computedDigest && invocation.digest === computedDigest) {
    mismatches.push({ field: 'anchorDigest', expected: computedDigest, actual: anchor.digest });
  }
  if (anchor.status === 'invoice_mismatch') {
    mismatches.push({ field: 'anchorInvoice', expected: invoiceId, actual: anchor.invoiceId });
  }
  return { anchor, mismatches };
}

/**
 * Run the complete independent verification for a sanitized receipt:
 * 1. Only a settled (PAID or REFUNDED) receipt with a payment hash is checked.
 * 2. A receipt for another network is rejected before any network call.
 * 3. The canonical SHA-256 digest is recomputed in the browser.
 * 4. The payment is checked on Horizon.
 * 5. The anchor is checked through its transaction and `get_anchor`.
 */
export async function verifyReceipt(
  receipt: PublicReceiptRecord,
  options?: VerifyReceiptOptions,
): Promise<ReceiptVerificationReport> {
  const source = options?.source ?? 'api';
  const configuredNetwork = options?.configuredNetwork ?? getConfiguredNetworkName();
  const base = { source, receipt, configuredNetwork };

  if ((receipt.status && !VERIFIABLE_STATUSES.includes(receipt.status)) || !receipt.paymentTxHash) {
    return { ...base, outcome: 'not_paid', mismatches: [] };
  }

  const networkMismatch = checkReceiptNetwork(receipt, configuredNetwork);
  if (networkMismatch) return { ...base, outcome: 'mismatch', mismatches: [networkMismatch] };

  const networkPassphrase = networkPassphraseFor(configuredNetwork);
  const canonicalInput = {
    id: receipt.id,
    paymentTxHash: receipt.paymentTxHash,
    paymentLedger: receipt.paymentLedger,
    ledger: receipt.ledger,
    sellerPublicKey: receipt.sellerPublicKey,
    payerPublicKey: receipt.payerPublicKey,
    amount: receipt.amount,
    assetCode: receipt.assetCode,
    assetIssuer: receipt.assetIssuer,
    memo: receipt.memo,
    networkPassphrase,
  };

  let computedDigest: string;
  let digestInputs: CanonicalDigestFields;
  try {
    digestInputs = getCanonicalDigestInputs(canonicalInput);
    computedDigest = await computeReceiptDigest(canonicalInput);
  } catch (error) {
    return {
      ...base,
      outcome: 'mismatch',
      mismatches: [{ field: 'digest', expected: '', actual: errorDetail(error) ?? '' }],
    };
  }

  const mismatches: VerificationMismatch[] = [];
  if (receipt.claimedCanonicalDigest && receipt.claimedCanonicalDigest !== computedDigest) {
    mismatches.push({ field: 'digest', expected: computedDigest, actual: receipt.claimedCanonicalDigest });
  }

  const [horizon, anchorCheck] = await Promise.all([
    verifyPaymentOnHorizon(receipt, options?.fetchHorizonTx),
    verifyAnchor(receipt, computedDigest, networkPassphrase, options),
  ]);
  const { anchor } = anchorCheck;
  if (horizon.status === 'mismatch') mismatches.push(...horizon.mismatches);
  mismatches.push(...anchorCheck.mismatches);

  const report = { ...base, computedDigest, digestInputs, horizon, anchor };
  if (mismatches.length > 0) return { ...report, outcome: 'mismatch', mismatches };
  if (horizon.status === 'unavailable') {
    return { ...report, outcome: 'unavailable', mismatches: [], detail: horizon.detail };
  }
  if (anchor.status === 'unavailable') {
    return { ...report, outcome: 'unavailable', mismatches: [], detail: anchor.detail };
  }
  if (anchor.status === 'anchored') return { ...report, outcome: 'verified_and_anchored', mismatches: [] };
  return { ...report, outcome: 'verified_not_anchored', mismatches: [] };
}
