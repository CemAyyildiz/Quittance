import { createHash } from 'crypto';
import { StrKey, TransactionBuilder, extractBaseAddress } from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE } from '../config/stellar';
import { amountToStroops, compareDecimals } from './amount-compare';
import { textMemoMatchesInvoice } from './memo-normalize';
import { checkTransactionTimeBounds, remainingInvoiceAmount } from './verify-invoice-payment';

export const CLAIMABLE_RECLAIM_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

export interface ClaimableInvoice {
  id: string;
  status: string;
  sellerPublicKey: string;
  amount: number;
  receivedAmount?: string;
  assetCode: string;
  assetIssuer?: string;
  memo: string;
  expiresAt: Date;
}

export type ClaimableValidation =
  | {
      ok: true;
      balanceId: string;
      payerPublicKey: string;
      ledger: number;
      createdAt: Date;
      reclaimAt: Date;
    }
  | { ok: false; error: string };

function baseAccount(address: unknown): string | undefined {
  if (typeof address !== 'string') return undefined;
  if (StrKey.isValidMed25519PublicKey(address)) return extractBaseAddress(address);
  return StrKey.isValidEd25519PublicKey(address) ? address : undefined;
}

/**
 * Horizon represents a claimable balance asset as a SEP-11 string: `native` or
 * `CODE:ISSUER`. Older/other operation shapes expose split fields, which are
 * accepted for trustline operations.
 */
export function claimableAssetString(operation: Record<string, any>): string | undefined {
  if (typeof operation.asset === 'string' && operation.asset.length > 0) {
    return operation.asset;
  }
  if (operation.asset_type === 'native') return 'native';
  if (
    typeof operation.asset_code === 'string' &&
    typeof operation.asset_issuer === 'string' &&
    operation.asset_code.length > 0 &&
    operation.asset_issuer.length > 0
  ) {
    return `${operation.asset_code}:${operation.asset_issuer}`;
  }
  return undefined;
}

function expectedAssetString(invoice: ClaimableInvoice): string {
  const code = invoice.assetCode.toUpperCase();
  if (code === 'XLM' && !invoice.assetIssuer) return 'native';
  return invoice.assetIssuer ? `${invoice.assetCode}:${invoice.assetIssuer}` : invoice.assetCode;
}

function matchesAsset(operation: Record<string, any>, invoice: ClaimableInvoice): boolean {
  return claimableAssetString(operation) === expectedAssetString(invoice);
}

export function claimableAssetMatchesInvoice(
  operation: Record<string, any>,
  invoice: ClaimableInvoice,
): boolean {
  return matchesAsset(operation, invoice);
}

function isUnconditional(predicate: unknown): boolean {
  return Boolean(
    predicate &&
      typeof predicate === 'object' &&
      (predicate as Record<string, unknown>).unconditional === true,
  );
}

function predicateEpoch(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

/**
 * Horizon returns a reclaim predicate as `{ not: { abs_before, abs_before_epoch } }`.
 * Some clients/tests only include one of the two fields, so accept either as
 * long as it pins the exact invoice expiry + reclaim grace second.
 */
function reclaimPredicateMatches(predicate: unknown, reclaimAt: Date): boolean {
  if (!predicate || typeof predicate !== 'object') return false;
  const not = (predicate as Record<string, any>).not;
  if (!not || typeof not !== 'object') return false;
  const expected = Math.floor(reclaimAt.getTime() / 1000);
  const before = predicateEpoch(not.abs_before);
  const beforeEpoch = predicateEpoch(not.abs_before_epoch);
  return before === expected || beforeEpoch === expected;
}

/**
 * Claimable balance ID v0: `00000000` followed by SHA-256 of the XDR
 * HashIdPreimage operation ID (source account, transaction sequence, op index).
 */
export function deriveClaimableBalanceId(
  tx: Record<string, any>,
  opIndex: number,
): string | undefined {
  if (typeof tx?.envelope_xdr === 'string' && tx.envelope_xdr.length > 0) {
    try {
      let parsed: any = TransactionBuilder.fromXDR(tx.envelope_xdr, NETWORK_PASSPHRASE);
      if (parsed && typeof parsed.getClaimableBalanceId !== 'function' && parsed.innerTransaction) {
        parsed = parsed.innerTransaction;
      }
      if (parsed && typeof parsed.getClaimableBalanceId === 'function') {
        const id = parsed.getClaimableBalanceId(opIndex);
        if (typeof id === 'string' && /^[0-9a-f]{72}$/i.test(id)) return id.toLowerCase();
      }
    } catch {
      // Fall through to the operation ID fields below.
    }
  }
  const source = baseAccount(tx?.source_account);
  const sequence = tx?.source_account_sequence ?? tx?.sequence;
  if (!source || sequence === undefined || sequence === null) return undefined;
  if (typeof sequence !== 'string' && typeof sequence !== 'number') return undefined;
  if (!/^\d+$/.test(String(sequence))) return undefined;
  if (!Number.isInteger(opIndex) || opIndex < 0 || opIndex > 0xffffffff) return undefined;
  try {
    return claimableBalanceIdV0(source, BigInt(String(sequence)), opIndex);
  } catch {
    return undefined;
  }
}

/**
 * HashIdPreimage (op id) keyed by source account, transaction sequence and
 * operation index, then SHA-256. Written out field by field because the
 * bundled SDK types do not expose the generated XDR namespace: 4-byte
 * discriminant, 4-byte public-key type, 32-byte key, 8-byte sequence,
 * 4-byte operation index.
 */
function claimableBalanceIdV0(source: string, sequence: bigint, opIndex: number): string {
  const key = StrKey.decodeEd25519PublicKey(source);
  const preimage = Buffer.alloc(52);
  preimage.writeInt32BE(6, 0); // ENVELOPE_TYPE_OP_ID
  preimage.writeInt32BE(0, 4); // PUBLIC_KEY_TYPE_ED25519
  key.copy(preimage, 8);
  preimage.writeBigInt64BE(sequence, 40);
  preimage.writeUInt32BE(opIndex, 48);
  const opIdHash = createHash('sha256').update(preimage).digest();
  return `00000000${opIdHash.toString('hex')}`.toLowerCase();
}

export function verifyClaimableCreation(
  invoice: ClaimableInvoice,
  tx: Record<string, any>,
  operations: Array<Record<string, any>>,
): ClaimableValidation {
  if (invoice.status !== 'PENDING') return { ok: false, error: 'Invoice is not pending' };
  if (tx.successful !== true) return { ok: false, error: 'Claimable-balance transaction failed' };
  if (operations.length !== 1 || operations[0]?.type !== 'create_claimable_balance') {
    return { ok: false, error: 'Transaction must contain exactly one claimable-balance creation operation' };
  }
  const operation = operations[0];
  const payer = baseAccount(operation.source_account ?? tx.source_account);
  if (!payer || payer === invoice.sellerPublicKey) {
    return { ok: false, error: 'Claimable balance must be funded by a payer other than the seller' };
  }
  if (!matchesAsset(operation, invoice)) {
    return { ok: false, error: 'Claimable balance asset does not match the invoice asset' };
  }
  const remainingAmount = remainingInvoiceAmount(invoice.amount, invoice.receivedAmount ?? '0');
  let amountIsPositive = false;
  try {
    amountIsPositive = amountToStroops(String(operation.amount)) > 0n;
  } catch {
    amountIsPositive = false;
  }
  if (
    compareDecimals(String(operation.amount), remainingAmount) !== 0 ||
    !amountIsPositive ||
    !textMemoMatchesInvoice(tx.memo, tx.memo_type, invoice.memo)
  ) {
    return { ok: false, error: 'Claimable balance does not match the invoice amount or memo' };
  }
  const claimants = operation.claimants;
  if (!Array.isArray(claimants) || claimants.length !== 2) {
    return { ok: false, error: 'Claimable balance must have exactly the seller and payer as claimants' };
  }
  const sellerClaimant = claimants.find((claimant: any) => claimant.destination === invoice.sellerPublicKey);
  const payerClaimant = claimants.find((claimant: any) => claimant.destination === payer);
  if (!sellerClaimant || !isUnconditional(sellerClaimant.predicate)) {
    return { ok: false, error: 'Seller must be an unconditional claimant' };
  }

  const reclaimAt = new Date(invoice.expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS);
  if (!payerClaimant || !reclaimPredicateMatches(payerClaimant.predicate, reclaimAt)) {
    return { ok: false, error: 'Payer reclaim predicate does not match the invoice grace period' };
  }

  const ledger = Number(tx.ledger_sequence ?? tx.ledger_attr ?? tx.ledger);
  if (!Number.isSafeInteger(ledger) || ledger <= 0) {
    return { ok: false, error: 'Claimable-balance transaction is missing a ledger sequence' };
  }
  const createdAt = new Date(tx.created_at);
  if (Number.isNaN(createdAt.getTime())) {
    return { ok: false, error: 'Claimable-balance transaction is missing its ledger time' };
  }
  const timeBounds = checkTransactionTimeBounds({ invoiceExpiresAt: invoice.expiresAt, tx });
  if (!timeBounds.ok) return { ok: false, error: 'Claimable-balance transaction exceeded invoice expiry' };

  const balanceId = deriveClaimableBalanceId(tx, 0);
  if (!balanceId || !/^[0-9a-f]{72}$/i.test(balanceId)) {
    return { ok: false, error: 'Could not derive the claimable balance ID from the operation' };
  }

  return { ok: true, balanceId, payerPublicKey: payer, ledger, createdAt, reclaimAt };
}
