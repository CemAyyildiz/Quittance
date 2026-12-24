import { amountToStroops, compareDecimals } from './amount-compare';
import { textMemoMatchesInvoice } from './memo-normalize';
import { checkTransactionTimeBounds, remainingInvoiceAmount } from './verify-invoice-payment';
import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';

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

function matchesAsset(operation: Record<string, any>, invoice: ClaimableInvoice): boolean {
  if (invoice.assetCode === 'XLM' && !invoice.assetIssuer) {
    return operation.asset_type === 'native';
  }
  return operation.asset_type !== 'native' &&
    operation.asset_code === invoice.assetCode &&
    operation.asset_issuer === invoice.assetIssuer;
}

function isUnconditional(predicate: unknown): boolean {
  return Boolean(predicate && typeof predicate === 'object' &&
    (predicate as Record<string, unknown>).unconditional === true);
}

function reclaimPredicateMatches(predicate: unknown, reclaimAt: Date): boolean {
  if (!predicate || typeof predicate !== 'object') return false;
  const not = (predicate as Record<string, any>).not;
  const before = not?.before_absolute_time;
  const ms = typeof before === 'string' ? Date.parse(before) : Number(before) * 1000;
  return Number.isFinite(ms) && Math.floor(ms / 1000) === Math.floor(reclaimAt.getTime() / 1000);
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
  const payer = baseAccount(operation.source_account ?? operation.from ?? tx.source_account);
  if (!payer || payer === invoice.sellerPublicKey) {
    return { ok: false, error: 'Claimable balance must be funded by a payer other than the seller' };
  }
  const remainingAmount = remainingInvoiceAmount(invoice.amount, invoice.receivedAmount ?? '0');
  let amountIsPositive = false;
  try {
    amountIsPositive = amountToStroops(String(operation.amount)) > 0n;
  } catch {
    amountIsPositive = false;
  }
  if (
    !matchesAsset(operation, invoice) ||
    compareDecimals(String(operation.amount), remainingAmount) !== 0 ||
    !amountIsPositive ||
    !textMemoMatchesInvoice(tx.memo, tx.memo_type, invoice.memo)
  ) {
    return { ok: false, error: 'Claimable balance does not match the invoice asset, amount, or memo' };
  }
  const claimants = operation.claimants;
  if (!Array.isArray(claimants) || claimants.length !== 2) {
    return { ok: false, error: 'Claimable balance must have exactly the seller and payer as claimants' };
  }
  const sellerClaimant = claimants.find((claimant) => claimant.destination === invoice.sellerPublicKey);
  const payerClaimant = claimants.find((claimant) => claimant.destination === payer);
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
  if (typeof operation.balance_id !== 'string' || !operation.balance_id) {
    return { ok: false, error: 'Horizon did not return the claimable balance ID' };
  }

  return { ok: true, balanceId: operation.balance_id, payerPublicKey: payer, ledger, createdAt, reclaimAt };
}

export function claimableAssetMatchesInvoice(
  operation: Record<string, any>,
  invoice: ClaimableInvoice,
): boolean {
  return matchesAsset(operation, invoice);
}
