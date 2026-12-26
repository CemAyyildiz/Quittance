import { z } from 'zod';
import { StrKey } from '@stellar/stellar-sdk';
import { MAX_MEMO_BYTES, getMemoByteLength } from './memo';
import { isFutureExpiry } from './invoice-expiry';
import { normalizeAssetCode, NATIVE_ASSET_CODE } from './asset-helpers';
import { MAX_STROOPS, STROOPS_PER_UNIT } from './amount-compare';

export interface ParsedAmount { decimal: string; stroops: bigint; }
/**
 * Plain decimal form of a JS number. `String(1e-7)` is `"1e-7"`, which the
 * decimal regex would reject, so small numbers are expanded exactly from their
 * shortest round-trip representation.
 */
function numberToDecimalString(value: number): string | undefined {
  if (!Number.isFinite(value)) return undefined;
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?e-(\d+)$/.exec(text);
  if (!match) return text;
  const fractionDigits = (match[2] ?? '').length + Number(match[3]);
  return value.toFixed(Math.min(fractionDigits, 100));
}

export function parseAmount(input: string | number): ParsedAmount | undefined {
  const raw = typeof input === 'number' ? numberToDecimalString(input) : input.trim();
  if (raw === undefined) return undefined;
  if (!/^\d+(?:[.,]\d+)?$/.test(raw) || (raw.match(/[.,]/g) ?? []).length > 1) return undefined;
  const decimal = raw.replace(',', '.');
  const [whole, fraction = ''] = decimal.split('.');
  if (fraction.length > 7) return undefined;
  const stroops = BigInt(whole) * STROOPS_PER_UNIT + BigInt(fraction.padEnd(7, '0') || '0');
  if (stroops <= 0n || stroops > MAX_STROOPS) return undefined;
  return { decimal, stroops };
}
/**
 * Amount accepted as a string or a number, normalised to a number.
 *
 * Stellar amounts stop at seven decimal places, so a longer fraction is
 * rejected rather than rounded. The check runs on the submitted text, which
 * is why a string amount with trailing zeros (`1.10000000`) is refused too;
 * a comma is read as the decimal mark before the fraction is counted.
 */
const rawAmountSchema = z.union([z.string(), z.number()]);
const amountSchema = rawAmountSchema
  .superRefine((value, ctx) => {
    // Numbers go through numberToDecimalString so exponent forms such as
    // 1e-7 are checked as their plain decimal (0.0000001).
    const text = typeof value === 'number' ? numberToDecimalString(value) : value;
    const raw = (text ?? '').trim().replace(',', '.');
    if (!/^\d+(?:\.\d+)?$/.test(raw)) {
      ctx.addIssue({ code: 'custom', message: 'Amount must be a positive decimal' });
      return;
    }
    const fraction = raw.split('.')[1] ?? '';
    if (fraction.length > MAX_STELLAR_DECIMALS) {
      ctx.addIssue({
        code: 'custom',
        message: `Amount must have no more than ${MAX_STELLAR_DECIMALS} decimal places`,
      });
      return;
    }
    if (parseAmount(value) === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Amount must be a positive whole number of stroops within the signed 64-bit limit',
      });
    }
  })
  .transform((value) => parseAmount(value)!.stroops);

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

export const MAX_STELLAR_DECIMALS = 7;
export const MAX_LINE_ITEMS = 20;
export const MAX_PAYEES = 8;
export const BPS_TOTAL = 10_000;

export const lineItemSchema = z.object({
  label: z.string().trim().min(1).max(255),
  quantity: z.number().finite().positive(),
  unitPrice: rawAmountSchema
    .superRefine((value, ctx) => {
      if (parseAmount(value) === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `Unit price must be a positive whole number of stroops with no more than ${MAX_STELLAR_DECIMALS} decimal places`,
        });
      }
    })
    .transform((value) => parseAmount(value)!.stroops),
}).superRefine((line, ctx) => {
  const text = numberToDecimalString(line.quantity);
  const fraction = (text?.split('.')[1] ?? '');
  if (fraction.length > MAX_STELLAR_DECIMALS) {
    ctx.addIssue({
      code: 'custom',
      path: ['quantity'],
      message: `Must have no more than ${MAX_STELLAR_DECIMALS} decimal places`,
    });
  }
});

export type InvoiceLineItem = z.infer<typeof lineItemSchema>;

/** One payee in a basis-points split. */
export interface Payee {
  address: string;
  bps: number;
}

/** Validate a payees array for escrow invoices. */
function validatePayeesInner(payees: Payee[]): string | undefined {
  if (!Array.isArray(payees)) {
    return 'payees must be an array';
  }
  if (payees.length === 0) {
    return 'payees array must not be empty';
  }
  if (payees.length > MAX_PAYEES) {
    return `maximum ${MAX_PAYEES} payees allowed`;
  }

  // Check for duplicate addresses
  const seen = new Set<string>();
  for (const payee of payees) {
    if (!payee.address) {
      return 'payee address is required';
    }
    if (payee.bps === undefined || payee.bps === null) {
      return 'payee bps is required';
    }
    if (payee.bps <= 0) {
      return 'payee bps must be positive';
    }
    if (seen.has(payee.address)) {
      return 'duplicate payee address';
    }
    seen.add(payee.address);
  }

  // Check that bps sums to exactly 10000
  const totalBps = payees.reduce((sum, p) => sum + p.bps, 0);
  if (totalBps !== BPS_TOTAL) {
    return `bps must sum to ${BPS_TOTAL}, got ${totalBps}`;
  }

  return undefined;
}

export function roundStellarAmount(value: number): number {
  return Math.round((value + Number.EPSILON) * 10_000_000) / 10_000_000;
}

/** Line total in stroops, rounded half-up to the nearest stroop. */
export function getLineItemAmount(line: InvoiceLineItem): bigint {
  const parsed = parseAmount(line.quantity);
  if (!parsed) return 0n;
  const product = parsed.stroops * line.unitPrice;
  return (product + STROOPS_PER_UNIT / 2n) / STROOPS_PER_UNIT;
}

export function sumLineItems(lineItems: InvoiceLineItem[]): bigint {
  return lineItems.reduce((sum, line) => sum + getLineItemAmount(line), 0n);
}

// Invoice creation schema
// The pay page shows the stroop total next to the decimal amount, so an
// amount that is not a whole number of stroops is rejected here (via
// amountSchema) instead of being rounded or shown as zero later.
const createInvoiceObjectSchema = z.object({
  amount: amountSchema,
  settlement: z.enum(['classic', 'escrow']).default('classic'),
  escrowInvoiceKey: z.string().trim().length(64).regex(/^[0-9a-fA-F]{64}$/).optional(),
  holdSecs: z.number().int().nonnegative().optional(),
  escrowCreateTxHash: z.string().trim().length(64).regex(/^[0-9a-fA-F]{64}$/).optional(),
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
  sponsorshipEnabled: z.boolean().optional(),
  description: z.string().max(500).optional(),
  customerName: z.string().trim().max(80).optional().transform((name) => name || undefined),
  customerEmail: z.string().email().optional(),
  sellerName: z.string().trim().max(80).optional().transform((name) => name || undefined),
  sellerEmail: z.string().email().optional(),
  expiresInDays: z.number().min(1).max(365).default(7).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  sellerPublicKey: sellerAddressSchema,
  memo: memoByteLengthSchema.optional(),
  feeSponsorshipEnabled: z.boolean().optional(),
  payees: z.array(
    z.object({
      address: stellarPublicKeySchema,
      bps: z.number().int().positive(),
    })
  ).max(MAX_PAYEES, `maximum ${MAX_PAYEES} payees`).optional(),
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
    const lineTotal = sumLineItems(invoice.lineItems);
    const invoiceAmount = invoice.amount;
    if (lineTotal !== invoiceAmount) {
      ctx.addIssue({
        code: 'custom',
        path: ['lineItems'],
        message: `Line items total (${lineTotal}) must equal invoice amount (${invoiceAmount})`,
      });
    }
  }

  // Validate payees if present
  if (invoice.payees && invoice.payees.length > 0) {
    const error = validatePayeesInner(invoice.payees);
    if (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['payees'],
        message: error,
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

export type CreateInvoiceInput = z.infer<typeof createInvoiceSchema> & {
  /** Set by the server from its escrow configuration; never read from a request. */
  escrowContractId?: string;
  /** Set by the server from its escrow configuration; never read from a request. */
  tokenContractAddress?: string;
};
export type PaymentInput = z.infer<typeof paymentSchema>;

export default {
  createInvoiceSchema,
  memoByteLengthSchema,
  paymentSchema,
  stellarPublicKeySchema,
  verifyTxHashSchema,
};
