import { extractBaseAddress, MuxedAccount, StrKey } from '@stellar/stellar-sdk';
import { getTransaction, server } from './stellar';
import {
  readAnchoredReceipt,
  type AnchorReadResult,
  type ReadAnchoredReceiptOptions,
} from './anchor';
import {
  computeReceiptDigest,
  decimalAmountToStroops,
  getCanonicalDigestInputs,
  getConfiguredNetworkName,
  isValidDigestHex,
  networkPassphraseFor,
  normalizeNetworkName,
  type CanonicalDigestFields,
  type StellarNetworkName,
} from './receiptDigest';

const TX_HASH_REGEX = /^[0-9a-fA-F]{64}$/;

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
  paidAt?: string;
  createdAt?: string;
  anchoringTxHash?: string;
  claimedCanonicalDigest?: string;
}

export interface VerificationMismatch {
  field: string;
  expected: string;
  actual: string;
  detail: string;
}

export interface HorizonFieldCheck {
  field: 'success' | 'destination' | 'asset' | 'amount' | 'memo';
  label: string;
  expected: string;
  actual: string;
  matched: boolean;
}

export type HorizonVerificationResult =
  | {
      status: 'verified';
      txHash: string;
      ledger?: number;
      createdAt?: string;
      checks: HorizonFieldCheck[];
    }
  | {
      status: 'mismatch';
      txHash: string;
      ledger?: number;
      createdAt?: string;
      checks: HorizonFieldCheck[];
      mismatches: VerificationMismatch[];
    }
  | {
      status: 'unavailable';
      txHash: string;
      message: string;
    };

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
  notice?: string;
  errorMessage?: string;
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
  memo?: string | null;
  memo_type?: string | null;
  ledger_attr?: number;
  ledger?: number;
  created_at?: string;
  operations?: () => Promise<{ records?: HorizonOperationRecord[] }>;
}

export interface VerifyReceiptOptions {
  source?: 'api' | 'json';
  configuredNetwork?: StellarNetworkName;
  anchorOptions?: ReadAnchoredReceiptOptions;
  fetchHorizonTx?: (_txHash: string) => Promise<{
    transaction: HorizonTransactionRecord;
    operations: HorizonOperationRecord[];
  }>;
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
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

/**
 * Pick only safe public verification fields from an invoice or proof object.
 * Never retains customerEmail, sellerEmail, or payerEmail.
 */
export function sanitizePublicReceipt(raw: Record<string, unknown>): PublicReceiptRecord {
  const id = asOptionalRawString(raw.id ?? raw.invoiceId ?? raw.invoice_id);
  const amountRaw = raw.amount;
  const amount: number | string =
    typeof amountRaw === 'number' || typeof amountRaw === 'string' ? amountRaw : '';
  const assetCode = asTrimmedString(raw.assetCode ?? raw.asset_code) ?? '';
  const assetIssuer = asTrimmedString(raw.assetIssuer ?? raw.asset_issuer);
  const sellerPublicKey = asTrimmedString(raw.sellerPublicKey ?? raw.seller) ?? '';
  const sellerMuxedAddress = asTrimmedString(raw.sellerMuxedAddress);
  const payerPublicKey = asTrimmedString(raw.payerPublicKey ?? raw.payer);
  const paymentTxHash = asTrimmedString(raw.paymentTxHash ?? raw.txHash ?? raw.tx_hash);
  const ledger = asOptionalLedger(raw.ledger);
  const paymentLedger = asOptionalLedger(raw.paymentLedger ?? raw.payment_ledger);
  const memo = asOptionalRawString(raw.memo);
  const status = asTrimmedString(raw.status)?.toUpperCase();
  const network = asTrimmedString(raw.network);
  const networkPassphrase = asTrimmedString(raw.networkPassphrase ?? raw.network_passphrase);
  const claimedDigestCandidate = raw.canonicalDigest ?? raw.anchorDigest ?? raw.digest;
  const claimedCanonicalDigest = isValidDigestHex(claimedDigestCandidate)
    ? claimedDigestCandidate.trim().toLowerCase()
    : undefined;

  return {
    ...(id !== undefined ? { id } : {}),
    ...(asTrimmedString(raw.invoiceNumber) ? { invoiceNumber: asTrimmedString(raw.invoiceNumber) } : {}),
    ...(network ? { network } : {}),
    ...(networkPassphrase ? { networkPassphrase } : {}),
    ...(status ? { status } : {}),
    amount,
    assetCode,
    ...(assetIssuer ? { assetIssuer } : {}),
    ...(memo !== undefined ? { memo } : {}),
    sellerPublicKey,
    ...(sellerMuxedAddress ? { sellerMuxedAddress } : {}),
    ...(asTrimmedString(raw.sellerName) ? { sellerName: asTrimmedString(raw.sellerName) } : {}),
    ...(payerPublicKey ? { payerPublicKey } : {}),
    ...(paymentTxHash ? { paymentTxHash } : {}),
    ...(ledger !== undefined ? { ledger } : {}),
    ...(paymentLedger !== undefined ? { paymentLedger } : {}),
    ...(asTrimmedString(raw.paidAt) ? { paidAt: asTrimmedString(raw.paidAt) } : {}),
    ...(asTrimmedString(raw.createdAt) ? { createdAt: asTrimmedString(raw.createdAt) } : {}),
    ...(asTrimmedString(raw.anchoringTxHash)
      ? { anchoringTxHash: asTrimmedString(raw.anchoringTxHash) }
      : {}),
    ...(claimedCanonicalDigest ? { claimedCanonicalDigest } : {}),
  };
}

export type ParseProofJsonResult =
  | { ok: true; receipt: PublicReceiptRecord }
  | { ok: false; error: string };

/** Parse and validate a pasted or uploaded proof JSON without contacting any API. */
export function parseProofJson(rawText: string): ParseProofJsonResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: 'Paste or upload a proof JSON document to verify.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'Invalid JSON. Check the proof document syntax and try again.' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Proof JSON must be a JSON object.' };
  }

  const envelope = parsed as Record<string, unknown>;
  const candidate =
    envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
      ? (envelope.data as Record<string, unknown>)
      : envelope.invoice && typeof envelope.invoice === 'object' && !Array.isArray(envelope.invoice)
        ? (envelope.invoice as Record<string, unknown>)
        : envelope.receipt && typeof envelope.receipt === 'object' && !Array.isArray(envelope.receipt)
          ? (envelope.receipt as Record<string, unknown>)
          : envelope;

  const receipt = sanitizePublicReceipt(candidate);

  // If the proof explicitly says the invoice is not PAID, allow it through so
  // the verifier can explain that an unpaid invoice has nothing to verify.
  if (receipt.status && receipt.status !== 'PAID') {
    return { ok: true, receipt };
  }

  const missing: string[] = [];
  if (!receipt.paymentTxHash) missing.push('paymentTxHash');
  if (!receipt.sellerPublicKey) missing.push('sellerPublicKey');
  if (receipt.amount === '' || receipt.amount === undefined) missing.push('amount');
  if (!receipt.assetCode) missing.push('assetCode');

  if (missing.length > 0) {
    return {
      ok: false,
      error: `Proof JSON is missing required field(s): ${missing.join(', ')}.`,
    };
  }

  if (!TX_HASH_REGEX.test(receipt.paymentTxHash!)) {
    return {
      ok: false,
      error: 'Proof JSON has an invalid paymentTxHash (expected 64 hexadecimal characters).',
    };
  }

  try {
    decimalAmountToStroops(receipt.amount);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Proof JSON has an invalid amount.',
    };
  }

  return { ok: true, receipt };
}

function isHorizonNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    name?: string;
    status?: number;
    message?: string;
    response?: { status?: number };
  };
  if (err.response?.status === 404 || err.status === 404) return true;
  if (err.name === 'NotFoundError') return true;
  if (typeof err.message === 'string' && /\b404\b|not found/i.test(err.message)) return true;
  return false;
}

async function defaultFetchHorizonTx(txHash: string): Promise<{
  transaction: HorizonTransactionRecord;
  operations: HorizonOperationRecord[];
}> {
  const transaction = (await getTransaction(txHash)) as HorizonTransactionRecord;
  let operations: HorizonOperationRecord[] = [];
  if (typeof transaction?.operations === 'function') {
    const page = await transaction.operations();
    operations = Array.isArray(page?.records) ? page.records : [];
  } else {
    const page = await server.operations().forTransaction(txHash).call();
    operations = Array.isArray(page?.records) ? (page.records as HorizonOperationRecord[]) : [];
  }
  return { transaction, operations };
}

function findPaymentOperation(operations: HorizonOperationRecord[]): HorizonOperationRecord | undefined {
  if (operations.length === 1 && operations[0]?.type === 'path_payment_strict_receive') {
    return operations[0];
  }
  return operations.find(
    (op) => op?.type === 'payment' || op?.type === 'path_payment_strict_receive',
  );
}

function destinationMatches(
  op: HorizonOperationRecord,
  expectedSeller: string,
  expectedMuxed?: string,
): boolean {
  const paymentTo = op.to?.trim() ?? '';
  if (!paymentTo) return false;

  const toIsMuxed = StrKey.isValidMed25519PublicKey(paymentTo);
  const paymentBase = toIsMuxed ? extractBaseAddress(paymentTo) : paymentTo;
  if (paymentBase !== expectedSeller) return false;

  const muxedAddress = op.to_muxed ?? (toIsMuxed ? paymentTo : undefined);
  if (expectedMuxed) {
    if (toIsMuxed && paymentTo !== expectedMuxed) return false;
    if (muxedAddress && muxedAddress !== expectedMuxed) return false;
    if (op.to_muxed_id !== undefined && op.to_muxed_id !== null) {
      try {
        if (String(op.to_muxed_id) !== MuxedAccount.fromAddress(expectedMuxed, '0').id()) {
          return false;
        }
      } catch {
        return false;
      }
    }
  }
  return true;
}

function formatAssetLabel(code: string, issuer?: string | null): string {
  const cleanCode = code.trim();
  const cleanIssuer = issuer?.trim();
  if (cleanCode.toUpperCase() === 'XLM' && !cleanIssuer) return 'XLM (native)';
  return cleanIssuer ? `${cleanCode} (${cleanIssuer})` : cleanCode;
}

function assetMatches(
  op: HorizonOperationRecord,
  invoiceAssetCode: string,
  invoiceAssetIssuer?: string,
): { matched: boolean; actualLabel: string; expectedLabel: string } {
  const expectedCode = invoiceAssetCode.trim() || 'XLM';
  const expectedIssuer = invoiceAssetIssuer?.trim() || undefined;
  const expectedIsNative = expectedCode.toUpperCase() === 'XLM' && !expectedIssuer;
  const expectedLabel = formatAssetLabel(expectedCode, expectedIssuer);

  const paymentIsNative = op.asset_type === 'native';
  const paymentCode = paymentIsNative ? 'XLM' : (op.asset_code ?? '').trim();
  const paymentIssuer = paymentIsNative ? undefined : op.asset_issuer?.trim() || undefined;
  const actualLabel = paymentIsNative
    ? 'XLM (native)'
    : paymentCode
      ? formatAssetLabel(paymentCode, paymentIssuer)
      : '(unknown asset)';

  if (expectedIsNative) {
    return { matched: paymentIsNative, actualLabel, expectedLabel };
  }

  if (paymentIsNative || paymentCode !== expectedCode) {
    return { matched: false, actualLabel, expectedLabel };
  }

  if (!expectedIssuer || !paymentIssuer) {
    return { matched: false, actualLabel, expectedLabel };
  }

  return {
    matched: paymentIssuer === expectedIssuer,
    actualLabel,
    expectedLabel,
  };
}

/**
 * Independently fetch the payment transaction from Horizon and verify
 * success, destination, asset, amount, and memo against the receipt.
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
      mismatches: [
        {
          field: 'transaction',
          expected: '64-character hex transaction hash',
          actual: txHash || '(missing)',
          detail: 'Receipt does not contain a valid Stellar transaction hash.',
        },
      ],
    };
  }

  let transaction: HorizonTransactionRecord;
  let operations: HorizonOperationRecord[];
  try {
    const result = await fetchHorizonTx(txHash);
    transaction = result.transaction;
    operations = result.operations;
  } catch (error) {
    if (isHorizonNotFoundError(error)) {
      return {
        status: 'mismatch',
        txHash,
        checks: [],
        mismatches: [
          {
            field: 'transaction',
            expected: txHash,
            actual: 'Not found on Horizon',
            detail: 'No transaction with this hash exists on the configured Stellar network.',
          },
        ],
      };
    }
    return {
      status: 'unavailable',
      txHash,
      message:
        error instanceof Error
          ? error.message
          : 'Unable to reach Stellar Horizon to verify the payment transaction.',
    };
  }

  const ledger = transaction?.ledger_attr ?? transaction?.ledger;
  const createdAt = transaction?.created_at;
  const paymentOp = findPaymentOperation(operations);
  const checks: HorizonFieldCheck[] = [];
  const mismatches: VerificationMismatch[] = [];

  // 1. Transaction success
  const txSucceeded =
    transaction?.successful === true &&
    (paymentOp ? paymentOp.transaction_successful !== false : true);
  checks.push({
    field: 'success',
    label: 'Transaction success',
    expected: 'Successful',
    actual: txSucceeded ? 'Successful' : 'Failed',
    matched: txSucceeded,
  });
  if (!txSucceeded) {
    mismatches.push({
      field: 'success',
      expected: 'Successful',
      actual: 'Failed',
      detail: 'The Stellar transaction did not succeed on chain.',
    });
  }

  if (!paymentOp) {
    mismatches.push({
      field: 'destination',
      expected: receipt.sellerPublicKey,
      actual: 'No payment operation in transaction',
      detail: 'The Horizon transaction contains no payment operation.',
    });
    return {
      status: 'mismatch',
      txHash,
      ledger,
      createdAt,
      checks,
      mismatches,
    };
  }

  // 2. Destination
  const destOk = destinationMatches(
    paymentOp,
    receipt.sellerPublicKey,
    receipt.sellerMuxedAddress,
  );
  const actualDest = paymentOp.to_muxed || paymentOp.to || '(missing)';
  const expectedDest = receipt.sellerMuxedAddress || receipt.sellerPublicKey;
  checks.push({
    field: 'destination',
    label: 'Destination',
    expected: expectedDest,
    actual: actualDest,
    matched: destOk,
  });
  if (!destOk) {
    mismatches.push({
      field: 'destination',
      expected: expectedDest,
      actual: actualDest,
      detail: 'The Horizon payment destination does not match the invoice seller address.',
    });
  }

  // 3. Asset
  const assetCheck = assetMatches(paymentOp, receipt.assetCode, receipt.assetIssuer);
  checks.push({
    field: 'asset',
    label: 'Asset',
    expected: assetCheck.expectedLabel,
    actual: assetCheck.actualLabel,
    matched: assetCheck.matched,
  });
  if (!assetCheck.matched) {
    mismatches.push({
      field: 'asset',
      expected: assetCheck.expectedLabel,
      actual: assetCheck.actualLabel,
      detail: 'The payment asset on Horizon does not match the receipt asset and issuer.',
    });
  }

  // 4. Amount (exact stroop comparison)
  let amountOk = false;
  try {
    const expectedStroops = decimalAmountToStroops(receipt.amount);
    const actualStroops = decimalAmountToStroops(paymentOp.amount ?? '');
    amountOk = expectedStroops > 0n && actualStroops === expectedStroops;
  } catch {
    amountOk = false;
  }
  const expectedAmountLabel = String(receipt.amount);
  const actualAmountLabel = paymentOp.amount ?? '(missing)';
  checks.push({
    field: 'amount',
    label: 'Amount',
    expected: expectedAmountLabel,
    actual: actualAmountLabel,
    matched: amountOk,
  });
  if (!amountOk) {
    mismatches.push({
      field: 'amount',
      expected: expectedAmountLabel,
      actual: actualAmountLabel,
      detail: 'The payment amount on Horizon does not match the receipt amount.',
    });
  }

  // 5. Memo
  const expectedMemo = receipt.memo ?? '';
  const txMemoType = transaction?.memo_type ?? undefined;
  const txMemoValue = typeof transaction?.memo === 'string' ? transaction.memo : '';
  const memoOk =
    expectedMemo === ''
      ? true
      : (txMemoType === undefined || txMemoType === 'text') && txMemoValue === expectedMemo;
  const actualMemoLabel =
    txMemoType === 'none' || (!txMemoValue && !txMemoType)
      ? '(none)'
      : txMemoType && txMemoType !== 'text'
        ? `${txMemoValue || '(empty)'} (memo_type: ${txMemoType})`
        : txMemoValue || '(empty)';
  checks.push({
    field: 'memo',
    label: 'Memo',
    expected: expectedMemo || '(none required)',
    actual: actualMemoLabel,
    matched: memoOk,
  });
  if (!memoOk) {
    mismatches.push({
      field: 'memo',
      expected: expectedMemo,
      actual: actualMemoLabel,
      detail: 'The transaction memo on Horizon does not match the invoice memo.',
    });
  }

  if (mismatches.length > 0) {
    return {
      status: 'mismatch',
      txHash,
      ledger,
      createdAt,
      checks,
      mismatches,
    };
  }

  return {
    status: 'verified',
    txHash,
    ledger,
    createdAt,
    checks,
  };
}

function checkReceiptNetworkMismatch(
  receipt: PublicReceiptRecord,
  configuredNetwork: StellarNetworkName,
): VerificationMismatch | null {
  const configuredPassphrase = networkPassphraseFor(configuredNetwork);

  if (receipt.network) {
    const normalizedProofNetwork = normalizeNetworkName(receipt.network);
    if (!normalizedProofNetwork || normalizedProofNetwork !== configuredNetwork) {
      return {
        field: 'network',
        expected: configuredNetwork,
        actual: receipt.network,
        detail: `This proof is for Stellar ${receipt.network}, but this verification page is configured for ${configuredNetwork}.`,
      };
    }
  }

  if (receipt.networkPassphrase && receipt.networkPassphrase !== configuredPassphrase) {
    return {
      field: 'network',
      expected: configuredPassphrase,
      actual: receipt.networkPassphrase,
      detail: `This proof targets a different Stellar network passphrase than this verifier (${configuredNetwork}).`,
    };
  }

  return null;
}

/**
 * Run the complete independent verification workflow for a sanitized receipt:
 * 1. Reject unpaid invoices with `not_paid`.
 * 2. Guard against network mismatches before touching Horizon or RPC.
 * 3. Recompute the canonical SHA-256 digest in Web Crypto.
 * 4. Independently verify the payment transaction on Stellar Horizon.
 * 5. Read the anchor contract via unsigned read-only Soroban RPC simulation.
 */
export async function verifyReceipt(
  receipt: PublicReceiptRecord,
  options?: VerifyReceiptOptions,
): Promise<ReceiptVerificationReport> {
  const source = options?.source ?? 'api';
  const configuredNetwork = options?.configuredNetwork ?? getConfiguredNetworkName();

  // Edge case: unpaid invoice (or no settled payment hash)
  if ((receipt.status && receipt.status !== 'PAID') || !receipt.paymentTxHash) {
    const statusLabel = receipt.status ?? 'UNPAID';
    return {
      outcome: 'not_paid',
      source,
      receipt,
      configuredNetwork,
      mismatches: [],
      notice: `This invoice has status ${statusLabel} and has not been paid yet, so there is no settled receipt to verify.`,
    };
  }

  // Edge case: proof JSON or invoice for a different network than configured
  const networkMismatch = checkReceiptNetworkMismatch(receipt, configuredNetwork);
  if (networkMismatch) {
    return {
      outcome: 'mismatch',
      source,
      receipt,
      configuredNetwork,
      mismatches: [networkMismatch],
    };
  }

  const configuredPassphrase = networkPassphraseFor(configuredNetwork);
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
    network: configuredNetwork,
    networkPassphrase: configuredPassphrase,
  };

  let computedDigest: string;
  let digestInputs: CanonicalDigestFields;
  try {
    digestInputs = getCanonicalDigestInputs(canonicalInput);
    computedDigest = await computeReceiptDigest(canonicalInput);
  } catch (error) {
    return {
      outcome: 'mismatch',
      source,
      receipt,
      configuredNetwork,
      mismatches: [
        {
          field: 'digest',
          expected: 'Valid canonical receipt inputs',
          actual: error instanceof Error ? error.message : 'Invalid receipt fields',
          detail: 'Could not compute the canonical receipt digest from the provided fields.',
        },
      ],
    };
  }

  const mismatches: VerificationMismatch[] = [];
  if (
    receipt.claimedCanonicalDigest &&
    receipt.claimedCanonicalDigest.toLowerCase() !== computedDigest.toLowerCase()
  ) {
    mismatches.push({
      field: 'digest',
      expected: computedDigest,
      actual: receipt.claimedCanonicalDigest,
      detail: 'The canonical digest in the proof JSON does not match the locally recomputed digest.',
    });
  }

  const [horizon, anchor] = await Promise.all([
    verifyPaymentOnHorizon(receipt, options?.fetchHorizonTx),
    receipt.id
      ? readAnchoredReceipt(receipt.id, {
          ...options?.anchorOptions,
          networkPassphrase: configuredPassphrase,
        })
      : Promise.resolve<AnchorReadResult>({ status: 'not_anchored' }),
  ]);

  if (horizon.status === 'mismatch') {
    mismatches.push(...horizon.mismatches);
  }

  if (
    anchor.status === 'anchored' &&
    anchor.digest.toLowerCase() !== computedDigest.toLowerCase()
  ) {
    mismatches.push({
      field: 'anchor digest',
      expected: computedDigest,
      actual: anchor.digest,
      detail: 'The digest stored in the on-chain anchor contract does not match the recomputed canonical digest.',
    });
  } else if (
    anchor.status === 'archived' &&
    anchor.digest &&
    anchor.digest.toLowerCase() !== computedDigest.toLowerCase()
  ) {
    mismatches.push({
      field: 'anchor digest',
      expected: computedDigest,
      actual: anchor.digest,
      detail: 'The archived anchor digest on chain does not match the recomputed canonical digest.',
    });
  }

  if (mismatches.length > 0) {
    return {
      outcome: 'mismatch',
      source,
      receipt,
      configuredNetwork,
      computedDigest,
      digestInputs,
      horizon,
      anchor,
      mismatches,
    };
  }

  if (horizon.status === 'unavailable') {
    return {
      outcome: 'unavailable',
      source,
      receipt,
      configuredNetwork,
      computedDigest,
      digestInputs,
      horizon,
      anchor,
      mismatches: [],
      errorMessage: horizon.message,
    };
  }

  if (anchor.status === 'unavailable') {
    return {
      outcome: 'unavailable',
      source,
      receipt,
      configuredNetwork,
      computedDigest,
      digestInputs,
      horizon,
      anchor,
      mismatches: [],
      errorMessage: anchor.message,
    };
  }

  if (anchor.status === 'anchored') {
    return {
      outcome: 'verified_and_anchored',
      source,
      receipt,
      configuredNetwork,
      computedDigest,
      digestInputs,
      horizon,
      anchor,
      mismatches: [],
    };
  }

  // Horizon payment verified; anchor is either absent, unconfigured, or archived.
  const notice =
    anchor.status === 'unconfigured'
      ? anchor.message
      : anchor.status === 'archived'
        ? anchor.message
        : 'Payment is verified on Stellar Horizon, and no on-chain anchor record was found in the contract for this invoice.';

  return {
    outcome: 'verified_not_anchored',
    source,
    receipt,
    configuredNetwork,
    computedDigest,
    digestInputs,
    horizon,
    anchor,
    mismatches: [],
    notice,
  };
}
