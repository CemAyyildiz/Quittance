/**
 * TypeScript mirror of `contracts/batch_create_guard` (#1266).
 *
 * The Rust crate is the source of the rules; this module reproduces its
 * checks in the same order with the same error names/messages so the API
 * and the crate cannot drift silently. Both sides consume
 * `fixtures/batch-create-guard.json`.
 *
 * Note the crate has no duplicate detection (the issue text assumed it
 * did): duplicate memos are a store concern and are checked in
 * `InvoiceMemoryService.createInvoiceBatch`, not here.
 */

export type BatchGuardErrorCode =
  | 'EmptyBatch'
  | 'CountExceeded'
  | 'TotalExceeded'
  | 'NegativeAmount'
  | 'ZeroAmount'
  | 'InvalidMaxCount'
  | 'InvalidMaxTotal';

/** Stable numeric codes matching `BatchError`'s `#[repr(u32)]` discriminants. */
export const BATCH_GUARD_ERROR_CODES: Record<BatchGuardErrorCode, number> = {
  EmptyBatch: 1,
  CountExceeded: 2,
  TotalExceeded: 3,
  NegativeAmount: 4,
  ZeroAmount: 5,
  InvalidMaxCount: 6,
  InvalidMaxTotal: 7,
};

const MESSAGES: Record<BatchGuardErrorCode, string> = {
  EmptyBatch: 'Batch contains no invoice amounts.',
  CountExceeded: 'Batch size exceeds the configured maximum count.',
  TotalExceeded: 'Batch total exceeds the configured maximum total amount.',
  NegativeAmount: 'Batch contains a negative amount.',
  ZeroAmount: 'Batch contains a zero amount.',
  InvalidMaxCount: 'Maximum count must be greater than zero.',
  InvalidMaxTotal: 'Maximum total must be non-negative.',
};

export type BatchGuardResult =
  | { ok: true }
  | { ok: false; code: BatchGuardErrorCode; numericCode: number; message: string };

function fail(code: BatchGuardErrorCode): BatchGuardResult {
  return { ok: false, code, numericCode: BATCH_GUARD_ERROR_CODES[code], message: MESSAGES[code] };
}

/**
 * Validate batch amounts (stroops) exactly as `validate_batch` does:
 * invalid config first, then empty, count, negative/zero, total.
 */
export function validateBatchGuard(
  amountsStroops: bigint[],
  maxCount: number,
  maxTotalStroops: bigint,
): BatchGuardResult {
  if (!Number.isInteger(maxCount) || maxCount <= 0) return fail('InvalidMaxCount');
  if (maxTotalStroops < 0n) return fail('InvalidMaxTotal');
  if (amountsStroops.length === 0) return fail('EmptyBatch');
  if (amountsStroops.length > maxCount) return fail('CountExceeded');

  let total = 0n;
  for (const amount of amountsStroops) {
    if (amount < 0n) return fail('NegativeAmount');
    if (amount === 0n) return fail('ZeroAmount');
    total += amount;
  }
  if (total > maxTotalStroops) return fail('TotalExceeded');
  return { ok: true };
}

export interface BatchConfig {
  maxCount: number;
  maxTotalStroops: bigint;
  /** Reject request bodies larger than this before JSON parsing. */
  maxBodyBytes: number;
}

export const DEFAULT_BATCH_MAX_COUNT = 100;
/** Per-invoice amount cap in `createInvoiceSchema` (whole units). */
const MAX_AMOUNT_UNITS = 1_000_000_000n;
const STROOPS_PER_UNIT = 10_000_000n;

/**
 * Batch limits from the environment, read per request so operators (and
 * tests) can change them without a rebuild:
 * - `INVOICE_BATCH_MAX_COUNT` (default 100)
 * - `INVOICE_BATCH_MAX_TOTAL_STROOPS` (default: maxCount × the per-invoice
 *   amount cap, i.e. no extra total limit unless an operator sets one)
 * - `INVOICE_BATCH_MAX_BODY_BYTES` (default 512 KiB)
 *
 * Invalid values fall back to the defaults rather than disabling a limit.
 */
export function batchConfigFromEnv(env: NodeJS.ProcessEnv = process.env): BatchConfig {
  const parsedCount = Number(env.INVOICE_BATCH_MAX_COUNT);
  const maxCount =
    Number.isInteger(parsedCount) && parsedCount > 0 ? parsedCount : DEFAULT_BATCH_MAX_COUNT;

  let maxTotalStroops = BigInt(maxCount) * MAX_AMOUNT_UNITS * STROOPS_PER_UNIT;
  const rawTotal = env.INVOICE_BATCH_MAX_TOTAL_STROOPS;
  if (rawTotal !== undefined && /^\d+$/.test(rawTotal.trim())) {
    maxTotalStroops = BigInt(rawTotal.trim());
  }

  const parsedBytes = Number(env.INVOICE_BATCH_MAX_BODY_BYTES);
  const maxBodyBytes =
    Number.isInteger(parsedBytes) && parsedBytes > 0 ? parsedBytes : 512 * 1024;

  return { maxCount, maxTotalStroops, maxBodyBytes };
}
