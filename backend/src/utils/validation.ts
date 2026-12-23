import { z } from 'zod';
import { StrKey } from '@stellar/stellar-sdk';
import { MAX_MEMO_BYTES, getMemoByteLength } from './memo';
import { isFutureExpiry } from './invoice-expiry';
import { normalizeAssetCode, NATIVE_ASSET_CODE } from './asset-helpers';
import {
  MAX_SAFE_NUMBER_STROOPS,
  MAX_STELLAR_DECIMALS,
  MAX_STROOPS,
  STROOPS_PER_UNIT,
  numberToPlainDecimal,
  parseDecimalToStroops,
  stroopsToDecimal,
} from './amount-compare';

export { MAX_STELLAR_DECIMALS, MAX_STROOPS };

export interface ParsedAmount {
  /** Canonical 7-decimal string (e.g. "1.5000000"). */
  decimal: string;
  /** Exact integer stroops. */
  stroops: bigint;
}

/**
 * Parse a positive Stellar amount from a decimal string (`.` or `,` separator)
 * or a safe finite JSON number into exact integer stroops.
 *
 * Returns `undefined` for zero, negative numbers, leading `+` signs, string
 * exponent notation, more than 7 decimal places (including float artefacts
 * such as `0.30000000000000004`), unsafe JS numbers (> 2^53 - 1 stroops),
 * or values exceeding the signed 64-bit stroop limit (`MAX_STROOPS`).
 */
export function parseAmount(input: string | number): ParsedAmount | undefined {
  try {
    const stroops = parseDecimalToStroops(input, {
      allowZero: false,
      allowComma: true,
      requireSafeNumber: true,
    });
    return { decimal: stroopsToDecimal(stroops), stroops };
  } catch {
    return undefined;
  }
}

/**
 * Amount accepted as a decimal string or a safe JSON number, transformed
 * directly to exact integer stroops (`bigint`).
 *
 * Stellar amounts stop at seven decimal places, so a longer fraction is
 * rejected rather than rounded. The check runs on the submitted text, which
 * is why a string amount with trailing zeros (`1.10000000`) is refused too;
 * a comma is read as the decimal mark before the fraction is counted.
 * Leading `+` signs, string exponent notation, float artefacts like
 * `0.30000000000000004`, unsafe JSON numbers above 2^53 - 1 stroops, and
 * values above the signed 64-bit stroop limit (`MAX_STROOPS`) are rejected
 * with field errors.
 */
export const amountSchema = z
  .union([z.string(), z.number()])
  .transform((value, ctx) => {
    const raw =
      typeof value === 'number'
        ? numberToPlainDecimal(value)
        : value.trim();

    if (raw === undefined || !/^\d+(?:[.,]\d+)?$/.test(raw)) {
      ctx.addIssue({ code: 'custom', message: 'Amount must be a positive decimal' });
      return z.NEVER;
    }

    const normalized = raw.replace(',', '.');
    const [whole, fraction = ''] = normalized.split('.');
    if (fraction.length > MAX_STELLAR_DECIMALS) {
      ctx.addIssue({
        code: 'custom',
        message: `Amount must have no more than ${MAX_STELLAR_DECIMALS} decimal places`,
      });
      return z.NEVER;
    }

    const stroops =
      BigInt(whole) * STROOPS_PER_UNIT +
      BigInt(fraction.padEnd(MAX_STELLAR_DECIMALS, '0') || '0');

    if (stroops <= 0n) {
      ctx.addIssue({ code: 'custom', message: 'Amount must be greater than 0' });
      return z.NEVER;
    }

    if (stroops > MAX_STROOPS) {
      ctx.addIssue({
        code: 'custom',
        message: `Amount exceeds the maximum signed 64-bit stroop limit (${stroopsToDecimal(MAX_STROOPS)})`,
      });
      return z.NEVER;
    }

    if (typeof value === 'number' && stroops > MAX_SAFE_NUMBER_STROOPS) {
      ctx.addIssue({
        code: 'custom',
        message: 'Numeric amount exceeds safe precision; pass a decimal string instead',
      });
      return z.NEVER;
    }

    return stroops;
  });

/**
 * Positive decimal quantity (up to 7 decimal places), kept as a finite number
 * for display while also convertible to exact 10^7-scaled bigint units.
 */
const lineQuantitySchema = z
  .union([z.number(), z.string()])
  .transform((value, ctx) => {
    const raw =
      typeof value === 'number'
        ? numberToPlainDecimal(value)
        : value.trim();
    if (raw === undefined || !/^\d+(?:[.,]\d+)?$/.test(raw)) {
      ctx.addIssue({ code: 'custom', message: 'Quantity must be a positive decimal' });
      return z.NEVER;
    }
    const normalized = raw.replace(',', '.');
    const [whole, fraction = ''] = normalized.split('.');
    if (fraction.length > MAX_STELLAR_DECIMALS) {
      ctx.addIssue({
        code: 'custom',
        message: `Must have no more than ${MAX_STELLAR_DECIMALS} decimal places`,
      });
      return z.NEVER;
    }
    const scaled =
      BigInt(whole) * STROOPS_PER_UNIT +
      BigInt(fraction.padEnd(MAX_STELLAR_DECIMALS, '0') || '0');
    if (scaled <= 0n) {
      ctx.addIssue({ code: 'custom', message: 'Quantity must be greater than 0' });
      return z.NEVER;
    }
    const numeric = Number(normalized);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      ctx.addIssue({ code: 'custom', message: 'Quantity must be finite and positive' });
      return z.NEVER;
    }
    return numeric;
  });

// Stellar public key validation
export const stellarPublicKeySchema = z.string()
  .length(56)
  .regex(/^G[A-Z2-7]{55}$/, 'Invalid Stellar public key format');

// M addresses include a checksum and an encoded muxed id; validate both with
// the Stellar SDK rather than accepting a string with the right prefix.
export const sellerAddressSchema = z.string().superRefine((address, ctx) => {
  if (StrKey.isValidMed25519PublicKey(address)) return;
  const base = stellarPublicKeySchema.safeParse(address);
  if (!base.success) {
    for (const issue of base.error.issues) {
      ctx.addIssue({ code: 'custom', message: issue.message });
    }
  }
});

// Stellar transaction hash validation (64-char hex)
export const verifyTxHashSchema = z.string()
  .length(64)
  .regex(/^[0-9a-fA-F]{64}$/, 'Invalid Stellar transaction hash format');

// Stellar text memo: at most 28 bytes when encoded as UTF-8 (not 28 characters)
export const memoByteLengthSchema = z
  .string()
  .refine((memo) => getMemoByteLength(memo) <= MAX_MEMO_BYTES, {
    message: `Memo must be at most ${MAX_MEMO_BYTES} bytes (UTF-8).`,
  });

export const MAX_LINE_ITEMS = 20;

export const lineItemSchema = z.object({
  label: z.string().trim().min(1).max(255),
  quantity: lineQuantitySchema,
  unitPrice: amountSchema,
}).superRefine((line, ctx) => {
  try {
    getLineItemAmount(line);
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      path: ['unitPrice'],
      message: error instanceof Error ? error.message : 'Line item total must be an exact whole number of stroops',
    });
  }
});

export type InvoiceLineItem = z.infer<typeof lineItemSchema>;

function quantityToScaled(quantity: number): bigint {
  const plain = numberToPlainDecimal(quantity);
  if (plain === undefined || !/^\d+(?:\.\d+)?$/.test(plain)) {
    throw new Error('Quantity must be a positive decimal');
  }
  const [whole, fraction = ''] = plain.split('.');
  if (fraction.length > MAX_STELLAR_DECIMALS) {
    throw new Error(`Quantity must have no more than ${MAX_STELLAR_DECIMALS} decimal places`);
  }
  return BigInt(whole) * STROOPS_PER_UNIT + BigInt(fraction.padEnd(MAX_STELLAR_DECIMALS, '0') || '0');
}

/**
 * Exact line item total in integer stroops. Throws if `quantity * unitPrice`
 * has a sub-stroop fractional part or exceeds `MAX_STROOPS`.
 */
export function getLineItemAmount(line: { quantity: number; unitPrice: bigint | number | string }): bigint {
  const unitPriceStroops =
    typeof line.unitPrice === 'bigint'
      ? line.unitPrice
      : parseDecimalToStroops(line.unitPrice, { allowZero: false, allowComma: true });
  const scaledQuantity = quantityToScaled(line.quantity);
  const product = scaledQuantity * unitPriceStroops;
  if (product % STROOPS_PER_UNIT !== 0n) {
    throw new Error('Line item total must be an exact whole number of stroops');
  }
  const totalStroops = product / STROOPS_PER_UNIT;
  if (totalStroops <= 0n || totalStroops > MAX_STROOPS) {
    throw new Error('Line item total exceeds the signed int64 stroop limit');
  }
  return totalStroops;
}

/** Sum line item totals in exact integer stroops. */
export function sumLineItems(
  lineItems: Array<{ quantity: number; unitPrice: bigint | number | string }>,
): bigint {
  let total = 0n;
  for (const line of lineItems) {
    total += getLineItemAmount(line);
    if (total > MAX_STROOPS) {
      throw new Error('Line items total exceeds the signed int64 stroop limit');
    }
  }
  return total;
}

// Invoice creation schema
// The pay page shows the stroop total next to the decimal amount, so an
// amount that is not a whole number of stroops is rejected here (via
// amountSchema) instead of being rounded or shown as zero later.
const createInvoiceObjectSchema = z.object({
  amount: amountSchema,
  lineItems: z
    .array(lineItemSchema)
    .max(MAX_LINE_ITEMS, `Line items list is too long (maximum ${MAX_LINE_ITEMS} items)`)
    .optional(),
  assetCode: z.string()
    .trim()
    .min(1, 'Asset code cannot be empty')
    .transform(normalizeAssetCode)
    .pipe(z.string().max(12, 'Asset code must be at most 12 characters'))
    .default(NATIVE_ASSET_CODE),
  assetIssuer: stellarPublicKeySchema.optional(),
  description: z.string().max(500).optional(),
  customerName: z.string().trim().max(80).optional().transform((name) => name || undefined),
  customerEmail: z.string().email().optional(),
  sellerName: z.string().trim().max(80).optional().transform((name) => name || undefined),
  sellerEmail: z.string().email().optional(),
  expiresInDays: z.number().min(1).max(365).default(7).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  sellerPublicKey: sellerAddressSchema,
  memo: memoByteLengthSchema.optional(),
}).superRefine((invoice, ctx) => {
  if (invoice.expiresAt !== undefined && !isFutureExpiry(invoice.expiresAt)) {
    ctx.addIssue({
      code: 'custom',
      path: ['expiresAt'],
      message: 'Expiry must be in the future',
    });
  }

  if (invoice.assetCode !== NATIVE_ASSET_CODE) {
    if (!invoice.assetIssuer) {
      ctx.addIssue({
        code: 'custom',
        path: ['assetIssuer'],
        message: `${invoice.assetCode} requires an asset issuer`,
      });
    } else if (!/^G[A-Z2-7]{55}$/.test(invoice.assetIssuer)) {
      ctx.addIssue({
        code: 'custom',
        path: ['assetIssuer'],
        message: 'Credit assets require a valid Stellar issuer public key',
      });
    }
  }
  if (invoice.lineItems && invoice.lineItems.length > 0) {
    let lineTotal: bigint;
    try {
      lineTotal = sumLineItems(invoice.lineItems);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['lineItems'],
        message: error instanceof Error ? error.message : 'Invalid line items total',
      });
      return;
    }
    if (lineTotal !== invoice.amount) {
      ctx.addIssue({
        code: 'custom',
        path: ['lineItems'],
        message: `Line items total (${stroopsToDecimal(lineTotal)}) must equal invoice amount (${stroopsToDecimal(invoice.amount)})`,
      });
    }
  }
});

// Native XLM has no issuer. Drop any issuer before field validation so an
// explicit issuer sent with XLM is ignored instead of rejected or stored.
export const createInvoiceSchema = z.preprocess((value) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const input = value as Record<string, unknown>;
    if (!input.assetCode || input.assetCode === 'XLM') {
      return { ...input, assetIssuer: undefined };
    }
  }
  return value;
}, createInvoiceObjectSchema);

// Payment verification schema
export const paymentSchema = z.object({
  invoiceId: z.string().uuid(),
  txHash: z.string().length(64),
  payerPublicKey: stellarPublicKeySchema,
  amount: z.number().positive(),
});

export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema>;
export type PaymentInput = z.infer<typeof paymentSchema>;

export default {
  createInvoiceSchema,
  memoByteLengthSchema,
  paymentSchema,
  stellarPublicKeySchema,
  verifyTxHashSchema,
};
