/**
 * CSV parsing, column mapping and row validation for batch invoice
 * creation (#1266).
 *
 * Parsing handles a byte-order mark, comma or semicolon delimiters
 * (detected from the header line), quoted fields with embedded
 * delimiters/newlines and doubled quotes, and CRLF line endings. Size
 * and row caps are enforced before / during parsing, so a file with
 * thousands of rows is rejected without materialising all of it.
 *
 * Amounts accept both decimal separators through the same `parseAmount`
 * the single-invoice form uses, and email/memo checks reuse the form's
 * validators, so a row that previews clean here is not rejected by the
 * backend for a formatting difference.
 */

import { parseAmount } from './amountParse';
import { csvSafeRow } from './csvEscape';
import { MAX_MEMO_BYTES, getUtf8ByteLength, isValidEmail } from './utils';
import type { CreateInvoiceInput } from './api';
import type { BatchCreateResult, ErrorEnvelope } from './generated/api-types';

/** One created invoice from the batch response (generated client type). */
export type BatchCreatedInvoice = BatchCreateResult['invoices'][number];
/** Per-row field errors from a rejected batch (generated client type). */
export type BatchRowError = NonNullable<ErrorEnvelope['rowErrors']>[number];

/** Mirrors the backend default `INVOICE_BATCH_MAX_COUNT`. */
export const MAX_BATCH_ROWS = 100;
/** Reject files larger than this before reading/parsing them. */
export const MAX_CSV_BYTES = 512 * 1024;
const MAX_COLUMNS = 32;

export class CsvParseError extends Error {
  readonly code:
    | 'TOO_LARGE'
    | 'TOO_MANY_ROWS'
    | 'EMPTY'
    | 'MALFORMED'
    | 'TOO_MANY_COLUMNS';

  constructor(message: string, code: CsvParseError['code']) {
    super(message);
    this.name = 'CsvParseError';
    this.code = code;
  }
}

export interface ParsedCsv {
  headers: string[];
  /** Data rows (header excluded), padded to the header width. */
  rows: string[][];
  delimiter: ',' | ';';
}

function detectDelimiter(text: string): ',' | ';' {
  let commas = 0;
  let semicolons = 0;
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (inQuotes && text[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes && (char === '\n' || char === '\r')) {
      break;
    } else if (!inQuotes && char === ',') {
      commas++;
    } else if (!inQuotes && char === ';') {
      semicolons++;
    }
  }
  return semicolons > commas ? ';' : ',';
}

/**
 * Parse CSV text. Throws `CsvParseError` when the input exceeds the byte
 * cap (checked before parsing), the row cap (checked as rows complete,
 * so parsing stops instead of reading a huge file to the end), or is
 * malformed (unterminated quote, row wider than the header).
 */
export function parseCsv(
  input: string,
  options: { maxRows?: number; maxBytes?: number } = {},
): ParsedCsv {
  const maxRows = options.maxRows ?? MAX_BATCH_ROWS;
  const maxBytes = options.maxBytes ?? MAX_CSV_BYTES;
  if (getUtf8ByteLength(input) > maxBytes) {
    throw new CsvParseError(
      `CSV file is too large (maximum ${Math.floor(maxBytes / 1024)} KB).`,
      'TOO_LARGE',
    );
  }

  const text = input.startsWith('\uFEFF') ? input.slice(1) : input;
  if (text.trim() === '') {
    throw new CsvParseError('CSV file is empty.', 'EMPTY');
  }
  const delimiter = detectDelimiter(text);

  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldWasQuoted = false;

  const endField = () => {
    record.push(fieldWasQuoted ? field : field.trim());
    field = '';
    fieldWasQuoted = false;
  };
  const endRecord = () => {
    endField();
    // Skip blank lines (a single empty cell) anywhere in the file.
    if (!(record.length === 1 && record[0] === '')) {
      records.push(record);
      if (records.length - 1 > maxRows) {
        throw new CsvParseError(
          `CSV has more than ${maxRows} data rows; split it into smaller batches.`,
          'TOO_MANY_ROWS',
        );
      }
    }
    record = [];
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field.trim() === '') {
      inQuotes = true;
      fieldWasQuoted = true;
      field = '';
    } else if (char === delimiter) {
      endField();
    } else if (char === '\n') {
      endRecord();
    } else if (char === '\r') {
      if (text[i + 1] !== '\n') endRecord();
    } else {
      field += char;
    }
  }
  if (inQuotes) {
    throw new CsvParseError('CSV has an unterminated quoted field.', 'MALFORMED');
  }
  if (field !== '' || record.length > 0) {
    endRecord();
  }

  if (records.length === 0) {
    throw new CsvParseError('CSV file is empty.', 'EMPTY');
  }
  const [rawHeaders, ...dataRows] = records;
  if (rawHeaders.length > MAX_COLUMNS) {
    throw new CsvParseError(
      `CSV has more than ${MAX_COLUMNS} columns.`,
      'TOO_MANY_COLUMNS',
    );
  }
  const headers = rawHeaders.map((header, index) =>
    header.trim() === '' ? `Column ${index + 1}` : header.trim(),
  );
  const rows = dataRows.map((row, index) => {
    if (row.length > headers.length) {
      throw new CsvParseError(
        `Row ${index + 2} has ${row.length} cells but the header has ${headers.length} columns.`,
        'MALFORMED',
      );
    }
    return [...row, ...Array(headers.length - row.length).fill('')];
  });

  return { headers, rows, delimiter };
}

/* ── Column mapping ──────────────────────────────────────────────────── */

export type BatchField =
  | 'amount'
  | 'customerName'
  | 'customerEmail'
  | 'description'
  | 'memo'
  | 'assetCode'
  | 'assetIssuer'
  | 'expiresInDays'
  | 'expiresAt'
  | 'sellerName'
  | 'sellerEmail';

export const BATCH_FIELDS: Array<{ field: BatchField; label: string; required?: boolean }> = [
  { field: 'amount', label: 'Amount', required: true },
  { field: 'customerName', label: 'Customer name' },
  { field: 'customerEmail', label: 'Customer email' },
  { field: 'description', label: 'Description' },
  { field: 'memo', label: 'Memo' },
  { field: 'assetCode', label: 'Asset code' },
  { field: 'assetIssuer', label: 'Asset issuer' },
  { field: 'expiresInDays', label: 'Expires in days' },
  { field: 'expiresAt', label: 'Expires at' },
  { field: 'sellerName', label: 'Seller name' },
  { field: 'sellerEmail', label: 'Seller email' },
];

/** Column index per field, or -1 when the field is not mapped. */
export type ColumnMapping = Record<BatchField, number>;

const HEADER_SYNONYMS: Record<BatchField, string[]> = {
  amount: ['amount', 'total', 'price', 'value', 'amountxlm'],
  customerName: ['customername', 'customer', 'clientname', 'client', 'name', 'buyer'],
  customerEmail: ['customeremail', 'clientemail', 'email', 'buyeremail'],
  description: ['description', 'details', 'note', 'notes', 'item'],
  memo: ['memo', 'reference', 'ref'],
  assetCode: ['assetcode', 'asset', 'currency', 'token'],
  assetIssuer: ['assetissuer', 'issuer'],
  expiresInDays: ['expiresindays', 'expirydays', 'duedays', 'validdays'],
  expiresAt: ['expiresat', 'expiry', 'expirydate', 'duedate'],
  sellerName: ['sellername', 'seller'],
  sellerEmail: ['selleremail'],
};

function normaliseHeader(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Best-guess mapping from header names; each column maps to one field. */
export function guessColumnMapping(headers: string[]): ColumnMapping {
  const mapping = Object.fromEntries(
    BATCH_FIELDS.map(({ field }) => [field, -1]),
  ) as ColumnMapping;
  const used = new Set<number>();
  for (const { field } of BATCH_FIELDS) {
    const synonyms = HEADER_SYNONYMS[field];
    const index = headers.findIndex(
      (header, column) => !used.has(column) && synonyms.includes(normaliseHeader(header)),
    );
    if (index >= 0) {
      mapping[field] = index;
      used.add(index);
    }
  }
  return mapping;
}

/* ── Row validation ──────────────────────────────────────────────────── */

export interface BatchRowValidation {
  index: number;
  /** Present only when the row has no errors. */
  input?: CreateInvoiceInput;
  errors: Partial<Record<BatchField, string>>;
}

const STELLAR_PUBLIC_KEY = /^G[A-Z2-7]{55}$/;

/**
 * Validate mapped rows the way the single-invoice form + backend schema
 * do, returning a ready-to-submit input per clean row. Duplicate memos
 * within the file flag every row after the first; identical rows without
 * memos are fine.
 */
export function validateBatchRows(
  rows: string[][],
  mapping: ColumnMapping,
  sellerPublicKey: string,
): BatchRowValidation[] {
  const cell = (row: string[], field: BatchField): string => {
    const column = mapping[field];
    return column >= 0 ? (row[column] ?? '').trim() : '';
  };
  const seenMemos = new Set<string>();

  return rows.map((row, index) => {
    const errors: Partial<Record<BatchField, string>> = {};
    const input: CreateInvoiceInput = { amount: 0, sellerPublicKey };

    const amountText = cell(row, 'amount');
    const parsedAmount = amountText ? parseAmount(amountText) : undefined;
    if (!amountText) {
      errors.amount = 'Amount is required';
    } else if (parsedAmount === undefined || Number(parsedAmount) <= 0) {
      errors.amount = 'Enter a valid amount (at most 7 decimal places)';
    } else if (Number(parsedAmount) > 1_000_000_000) {
      errors.amount = 'Amount must be between 0 and 1000000000';
    } else {
      input.amount = Number(parsedAmount);
    }

    const customerEmail = cell(row, 'customerEmail');
    if (customerEmail) {
      if (!isValidEmail(customerEmail)) errors.customerEmail = 'Enter a valid email address';
      else input.customerEmail = customerEmail;
    }
    const sellerEmail = cell(row, 'sellerEmail');
    if (sellerEmail) {
      if (!isValidEmail(sellerEmail)) errors.sellerEmail = 'Enter a valid email address';
      else input.sellerEmail = sellerEmail;
    }

    const customerName = cell(row, 'customerName');
    if (customerName.length > 80) errors.customerName = 'Customer name is too long (max 80)';
    else if (customerName) input.customerName = customerName;

    const sellerName = cell(row, 'sellerName');
    if (sellerName.length > 80) errors.sellerName = 'Seller name is too long (max 80)';
    else if (sellerName) input.sellerName = sellerName;

    const description = cell(row, 'description');
    if (description.length > 500) errors.description = 'Description is too long (max 500)';
    else if (description) input.description = description;

    const memo = cell(row, 'memo');
    if (memo) {
      if (getUtf8ByteLength(memo) > MAX_MEMO_BYTES) {
        errors.memo = `Memo must be at most ${MAX_MEMO_BYTES} bytes`;
      } else if (seenMemos.has(memo)) {
        errors.memo = 'Memo is used by another row in this file';
      } else {
        input.memo = memo;
      }
      seenMemos.add(memo);
    }

    const assetCode = cell(row, 'assetCode').toUpperCase();
    const assetIssuer = cell(row, 'assetIssuer');
    if (assetCode) {
      if (assetCode.length > 12) {
        errors.assetCode = 'Asset code must be at most 12 characters';
      } else {
        input.assetCode = assetCode;
      }
    }
    if (assetCode && assetCode !== 'XLM') {
      if (!assetIssuer) {
        errors.assetIssuer = `${assetCode} requires an asset issuer`;
      } else if (!STELLAR_PUBLIC_KEY.test(assetIssuer)) {
        errors.assetIssuer = 'Enter a valid Stellar issuer public key';
      } else {
        input.assetIssuer = assetIssuer;
      }
    }
    // Native XLM has no issuer; a stray issuer cell is ignored, matching
    // the backend schema.

    const expiresInDays = cell(row, 'expiresInDays');
    if (expiresInDays) {
      const days = Number(expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        errors.expiresInDays = 'Expires in days must be a whole number from 1 to 365';
      } else {
        input.expiresInDays = days;
      }
    }
    const expiresAt = cell(row, 'expiresAt');
    if (expiresAt) {
      const ms = Date.parse(expiresAt);
      if (!Number.isFinite(ms)) {
        errors.expiresAt = 'Enter a valid expiry date';
      } else if (ms <= Date.now()) {
        errors.expiresAt = 'Expiry must be in the future';
      } else {
        input.expiresAt = new Date(ms).toISOString();
      }
    }

    return {
      index,
      input: Object.keys(errors).length === 0 ? input : undefined,
      errors,
    };
  });
}

/* ── Result download ─────────────────────────────────────────────────── */

/**
 * CSV of the created invoices with payment links. Every cell goes
 * through formula-injection neutralisation, since customer names and
 * descriptions come straight from the uploaded file.
 */
export function buildBatchResultCsv(created: BatchCreatedInvoice[]): string {
  const headers = [
    'Invoice ID',
    'Customer name',
    'Customer email',
    'Amount',
    'Asset',
    'Issuer',
    'Memo',
    'Status',
    'Expires at',
    'Payment link',
  ];
  const rows = created.map(({ invoice, paymentUrl }) => [
    invoice.id,
    invoice.customerName ?? '',
    invoice.customerEmail ?? '',
    invoice.amount,
    invoice.assetCode,
    invoice.assetIssuer ?? '',
    invoice.memo,
    invoice.status,
    invoice.expiresAt,
    paymentUrl,
  ]);
  return [csvSafeRow(headers), ...rows.map(csvSafeRow)].join('\n');
}
