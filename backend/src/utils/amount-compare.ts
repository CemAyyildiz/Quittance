/**
 * amount-compare.ts
 *
 * Safe decimal-string comparison utilities that avoid floating-point equality
 * pitfalls by normalising precision and comparing as BigInt values.
 */

interface ParsedDecimal {
  negative: boolean;
  integer: string;
  fraction: string;
}

/**
 * Parse a decimal string into sign, integer, and fraction components.
 */
function parseDecimal(value: string): ParsedDecimal {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '-' || trimmed === '+') {
    return { negative: false, integer: '0', fraction: '' };
  }

  let s = trimmed;
  let negative = false;

  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }

  const dotIndex = s.indexOf('.');
  let integer: string;
  let fraction: string;

  if (dotIndex === -1) {
    integer = s;
    fraction = '';
  } else {
    integer = s.slice(0, dotIndex);
    fraction = s.slice(dotIndex + 1);
  }

  // Strip leading zeros but keep at least one digit
  integer = integer.replace(/^0+/, '') || '0';

  return { negative, integer, fraction };
}

/**
 * Compare two non-negative parsed decimals.
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
function comparePositive(a: ParsedDecimal, b: ParsedDecimal): -1 | 0 | 1 {
  // Compare integer-part lengths first (fast path)
  if (a.integer.length !== b.integer.length) {
    return a.integer.length > b.integer.length ? 1 : -1;
  }

  // Lexicographic comparison of same-length integer parts
  if (a.integer !== b.integer) {
    return a.integer > b.integer ? 1 : -1;
  }

  // Normalise fraction lengths and compare
  const maxLen = Math.max(a.fraction.length, b.fraction.length);
  const fracA = a.fraction.padEnd(maxLen, '0');
  const fracB = b.fraction.padEnd(maxLen, '0');

  if (fracA !== fracB) {
    return fracA > fracB ? 1 : -1;
  }

  return 0;
}

/**
 * Flip a comparison result (for negative-number logic).
 */
function negate(result: -1 | 0 | 1): -1 | 0 | 1 {
  if (result === -1) return 1;
  if (result === 1) return -1;
  return 0;
}

/**
 * Compare two decimal strings.
 *
 * Returns `-1` when `a < b`, `0` when `a === b`, `1` when `a > b`.
 *
 * Handles leading zeros, trailing zeros, empty strings (treated as "0"),
 * and negative numbers.  Uses string-normalisation and zero-padded fraction
 * comparison to avoid IEEE-754 rounding issues for arbitrary-precision
 * decimal strings.
 *
 * @example
 * compareDecimals('1.5', '1.50')   //  0
 * compareDecimals('0.1', '0.10')   //  0
 * compareDecimals('1.05', '1.5')   // -1
 * compareDecimals('-2.5', '-1.5')  // -1
 */
export function compareDecimals(a: string, b: string): -1 | 0 | 1 {
  const parsedA = parseDecimal(a);
  const parsedB = parseDecimal(b);

  // Different signs: negative always smaller
  if (parsedA.negative !== parsedB.negative) {
    return parsedA.negative ? -1 : 1;
  }

  // Same sign: delegate to positive comparison
  const result = comparePositive(parsedA, parsedB);
  return parsedA.negative ? negate(result) : result;
}

/**
 * Returns `true` when the two decimal strings represent the same numeric value.
 */
export function isDecimalEqual(a: string, b: string): boolean {
  return compareDecimals(a, b) === 0;
}

/**
 * Returns `true` when `a` is strictly less than `b`.
 */
export function isDecimalLessThan(a: string, b: string): boolean {
  return compareDecimals(a, b) < 0;
}

/**
 * Returns `true` when `a` is strictly greater than `b`.
 */
export function isDecimalGreaterThan(a: string, b: string): boolean {
  return compareDecimals(a, b) > 0;
}

/**
 * Shorter aliases used by some Wave contributors and invoice-matching call sites.
 * Behaviour is identical to the `isDecimal*` helpers above.
 */
export const decimalsEqual = isDecimalEqual;
export const decimalsLessThan = isDecimalLessThan;
export const decimalsGreaterThan = isDecimalGreaterThan;

export const STELLAR_SCALE = 7;
export const MAX_STELLAR_DECIMALS = STELLAR_SCALE;
export const STROOPS_PER_UNIT = 10n ** BigInt(STELLAR_SCALE);
/** Maximum Stellar amount: signed 64-bit integer stroops (922,337,203,685.4775807). */
export const MAX_STROOPS = 9_223_372_036_854_775_807n;
/** Largest stroop count representable with 1-stroop precision in IEEE-754 float64 (2^53 - 1). */
export const MAX_SAFE_NUMBER_STROOPS = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Expand a finite non-negative JS number into a plain decimal string without
 * exponent notation. `String(1e-7)` is `"1e-7"`, so exponent forms produced by
 * JS number serialisation are expanded exactly from their shortest round-trip
 * representation, while float artefacts like `0.30000000000000004` retain all
 * their digits so the 7-decimal check rejects them.
 */
export function numberToPlainDecimal(value: number): string | undefined {
  if (!Number.isFinite(value) || value < 0) return undefined;
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (!match) return text;

  const [, whole, fraction = '', exponentText] = match;
  const digits = whole + fraction;
  const decimalPosition = whole.length + Number(exponentText);

  if (decimalPosition <= 0) {
    return `0.${'0'.repeat(-decimalPosition)}${digits}`;
  }
  if (decimalPosition >= digits.length) {
    return `${digits}${'0'.repeat(decimalPosition - digits.length)}`;
  }
  return `${digits.slice(0, decimalPosition)}.${digits.slice(decimalPosition)}`;
}

export interface ParseStroopsOptions {
  /** Allow zero (default: true). */
  allowZero?: boolean;
  /** Allow a single comma as decimal separator in string inputs (default: false). */
  allowComma?: boolean;
  /** Reject JSON numbers above 2^53 - 1 stroops where float64 loses stroop precision (default: false). */
  requireSafeNumber?: boolean;
}

export function parseDecimalToStroops(
  value: string | number | bigint,
  options: ParseStroopsOptions = {},
): bigint {
  const {
    allowZero = true,
    allowComma = false,
    requireSafeNumber = false,
  } = options;

  if (typeof value === 'bigint') {
    if (value < 0n || (!allowZero && value === 0n)) {
      throw new RangeError(
        allowZero ? 'Amount cannot be negative' : 'Amount must be greater than 0',
      );
    }
    if (value > MAX_STROOPS) {
      throw new RangeError('Amount exceeds the signed int64 stroop limit');
    }
    return value;
  }

  let normalized: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Amount must be finite');
    }
    if (value < 0) {
      throw new Error('Amount must be a non-negative decimal with at most 7 decimal places');
    }
    const plain = numberToPlainDecimal(value);
    if (plain === undefined || !/^\d+(?:\.\d+)?$/.test(plain)) {
      throw new Error('Amount must be a non-negative decimal with at most 7 decimal places');
    }
    normalized = plain;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    const pattern = allowComma ? /^\d+(?:[.,]\d+)?$/ : /^\d+(?:\.\d+)?$/;
    if (!pattern.test(trimmed)) {
      throw new Error(
        'Amount must be a non-negative decimal with at most 7 decimal places',
      );
    }
    normalized = allowComma ? trimmed.replace(',', '.') : trimmed;
  } else {
    throw new Error('Amount must be a string, number, or bigint');
  }

  const [whole, fraction = ''] = normalized.split('.');
  if (fraction.length > STELLAR_SCALE) {
    throw new Error(
      `Amount must have no more than ${STELLAR_SCALE} decimal places`,
    );
  }

  const stroops =
    BigInt(whole) * STROOPS_PER_UNIT +
    BigInt(fraction.padEnd(STELLAR_SCALE, '0') || '0');

  if (!allowZero && stroops === 0n) {
    throw new Error('Amount must be greater than 0');
  }
  if (stroops > MAX_STROOPS) {
    throw new Error('Amount exceeds the signed int64 stroop limit');
  }
  if (typeof value === 'number' && requireSafeNumber && stroops > MAX_SAFE_NUMBER_STROOPS) {
    throw new Error(
      'Numeric amount exceeds safe floating-point precision; pass a decimal string instead',
    );
  }

  return stroops;
}

export function amountToStroops(value: string | number | bigint): bigint {
  return parseDecimalToStroops(value, {
    allowZero: true,
    allowComma: false,
    requireSafeNumber: false,
  });
}

export function amountsMatch(
  first: string | number | bigint,
  second: string | number | bigint,
): boolean {
  try {
    return amountToStroops(first) === amountToStroops(second);
  } catch {
    return false;
  }
}

export function isValidAmount(value: unknown): value is string | number | bigint {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'bigint') {
    return false;
  }
  try {
    amountToStroops(value);
    return true;
  } catch {
    return false;
  }
}

/** Canonical 7-decimal Stellar amount string (e.g. 15_000_000n -> "1.5000000"). */
export function stroopsToDecimal(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / STROOPS_PER_UNIT;
  const fraction = (abs % STROOPS_PER_UNIT).toString().padStart(STELLAR_SCALE, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

/** Minimal decimal string with trailing fractional zeros removed (e.g. 15_000_000n -> "1.5"). */
export function stroopsToCompactDecimal(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / STROOPS_PER_UNIT;
  const fraction = (abs % STROOPS_PER_UNIT)
    .toString()
    .padStart(STELLAR_SCALE, '0')
    .replace(/0+$/, '');
  const body = fraction ? `${whole}.${fraction}` : whole.toString();
  return negative ? `-${body}` : body;
}

/** Remaining stroops still unpaid, clamped at 0n. */
export function remainingInvoiceStroops(
  invoiceStroops: bigint,
  receivedStroops: bigint,
): bigint {
  const settled = receivedStroops > 0n ? receivedStroops : 0n;
  if (settled >= invoiceStroops) return 0n;
  return invoiceStroops - settled;
}

/** Add Stellar decimal amounts without IEEE-754 rounding. */
export function addDecimalAmounts(a: string | bigint, b: string | bigint): string {
  return stroopsToCompactDecimal(amountToStroops(a) + amountToStroops(b));
}

/** Subtract non-negative Stellar decimal amounts without rounding. */
export function subtractDecimalAmounts(a: string | bigint, b: string | bigint): string {
  const result = amountToStroops(a) - amountToStroops(b);
  if (result < 0n) throw new Error('Amount subtraction cannot be negative');
  return stroopsToCompactDecimal(result);
}
