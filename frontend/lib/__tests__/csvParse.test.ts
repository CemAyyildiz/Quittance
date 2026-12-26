/**
 * csvParse.test.ts (#1266): parsing (quotes, embedded newlines, BOM,
 * comma/semicolon, decimal separators), caps, mapping, row validation,
 * and the formula-safe result download.
 */

import { describe, it, expect } from 'vitest';
import {
  CsvParseError,
  buildBatchResultCsv,
  guessColumnMapping,
  parseCsv,
  validateBatchRows,
} from '../csvParse';
import { neutraliseFormulaCell } from '../csvEscape';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';

describe('parseCsv', () => {
  it('parses comma CSV with quoted fields and embedded newlines', () => {
    const parsed = parseCsv(
      'amount,customerName,description\n' +
        '10,"Doe, Jane","Line one\nLine two"\n' +
        '2.5,Bob,"Say ""hi"""\n',
    );
    expect(parsed.delimiter).toBe(',');
    expect(parsed.headers).toEqual(['amount', 'customerName', 'description']);
    expect(parsed.rows).toEqual([
      ['10', 'Doe, Jane', 'Line one\nLine two'],
      ['2.5', 'Bob', 'Say "hi"'],
    ]);
  });

  it('strips a BOM and handles CRLF', () => {
    const parsed = parseCsv('\uFEFFamount,name\r\n5,Alice\r\n');
    expect(parsed.headers).toEqual(['amount', 'name']);
    expect(parsed.rows).toEqual([['5', 'Alice']]);
  });

  it('detects semicolon delimiters so decimal commas stay in the amount', () => {
    const parsed = parseCsv('amount;customerName\n1,5;Alice\n2,75;Bob\n');
    expect(parsed.delimiter).toBe(';');
    expect(parsed.rows).toEqual([
      ['1,5', 'Alice'],
      ['2,75', 'Bob'],
    ]);
  });

  it('rejects a file with thousands of rows at the row cap', () => {
    const text = `amount\n${'1\n'.repeat(5000)}`;
    expect(() => parseCsv(text)).toThrowError(CsvParseError);
    try {
      parseCsv(text);
    } catch (error) {
      expect((error as CsvParseError).code).toBe('TOO_MANY_ROWS');
    }
  });

  it('rejects oversize input before parsing', () => {
    expect(() => parseCsv('amount\n1\n', { maxBytes: 4 })).toThrowError(/too large/);
  });

  it('rejects empty input and unterminated quotes', () => {
    expect(() => parseCsv('  \n')).toThrowError(CsvParseError);
    expect(() => parseCsv('amount\n"unterminated')).toThrowError(/unterminated/);
  });

  it('pads short rows and rejects rows wider than the header', () => {
    expect(parseCsv('amount,name\n5\n').rows).toEqual([['5', '']]);
    expect(() => parseCsv('amount\n5,extra\n')).toThrowError(/cells/);
  });
});

describe('guessColumnMapping', () => {
  it('maps common header synonyms, one column per field', () => {
    const mapping = guessColumnMapping([
      'Client',
      'Email',
      'Total',
      'Reference',
      'Currency',
      'Issuer',
      'Something else',
    ]);
    expect(mapping.customerName).toBe(0);
    expect(mapping.customerEmail).toBe(1);
    expect(mapping.amount).toBe(2);
    expect(mapping.memo).toBe(3);
    expect(mapping.assetCode).toBe(4);
    expect(mapping.assetIssuer).toBe(5);
    expect(mapping.description).toBe(-1);
  });
});

describe('validateBatchRows', () => {
  it('accepts both decimal separators consistently with the single form', () => {
    const parsed = parseCsv('amount;customerName\n1,5;Alice\n');
    const mapping = guessColumnMapping(parsed.headers);
    const [row] = validateBatchRows(parsed.rows, mapping, SELLER);
    expect(row.errors).toEqual({});
    expect(row.input?.amount).toBe(1.5);
    expect(row.input?.sellerPublicKey).toBe(SELLER);

    const dotted = validateBatchRows([['1.5', 'Alice']], mapping, SELLER);
    expect(dotted[0].input?.amount).toBe(1.5);
  });

  it('flags bad amounts, emails and a credit asset without issuer per row', () => {
    const headers = ['amount', 'customerEmail', 'assetCode', 'assetIssuer'];
    const mapping = guessColumnMapping(headers);
    const results = validateBatchRows(
      [
        ['0', 'alice@example.com', 'XLM', ''],
        ['10', 'not-an-email', 'XLM', ''],
        ['10', 'bob@example.com', 'USDC', ''],
        ['10', 'bob@example.com', 'USDC', ISSUER],
      ],
      mapping,
      SELLER,
    );
    expect(results[0].errors.amount).toBeDefined();
    expect(results[0].input).toBeUndefined();
    expect(results[1].errors.customerEmail).toBeDefined();
    expect(results[2].errors.assetIssuer).toBeDefined();
    expect(results[3].errors).toEqual({});
    expect(results[3].input?.assetIssuer).toBe(ISSUER);
  });

  it('allows identical rows but flags duplicate memos after the first', () => {
    const mapping = guessColumnMapping(['amount', 'customerName', 'memo']);
    const results = validateBatchRows(
      [
        ['10', 'Alice', ''],
        ['10', 'Alice', ''],
        ['10', 'Bob', 'MEMO-1'],
        ['10', 'Carol', 'MEMO-1'],
      ],
      mapping,
      SELLER,
    );
    expect(results[0].errors).toEqual({});
    expect(results[1].errors).toEqual({});
    expect(results[2].errors).toEqual({});
    expect(results[3].errors.memo).toBeDefined();
  });

  it('flags an over-long memo and a past expiry', () => {
    const mapping = guessColumnMapping(['amount', 'memo', 'expiresAt']);
    const [row] = validateBatchRows(
      [['10', 'x'.repeat(29), '2020-01-01']],
      mapping,
      SELLER,
    );
    expect(row.errors.memo).toBeDefined();
    expect(row.errors.expiresAt).toBeDefined();
  });
});

describe('buildBatchResultCsv', () => {
  it('includes payment links and neutralises formula-injection cells', () => {
    const csv = buildBatchResultCsv([
      {
        invoice: {
          id: 'inv-1',
          customerName: '=HYPERLINK("https://evil.example")',
          customerEmail: 'alice@example.com',
          amount: 10,
          assetCode: 'XLM',
          memo: '@SUM(1+1)',
          status: 'PENDING',
          expiresAt: '2027-01-01T00:00:00.000Z',
          sellerPublicKey: SELLER,
          createdAt: '2026-12-22T00:00:00.000Z',
        },
        paymentUrl: 'https://quittance.example/pay/inv-1',
      },
      {
        invoice: {
          id: 'inv-2',
          customerName: '+cmd',
          amount: 2,
          assetCode: 'XLM',
          memo: '-2+3',
          status: 'PENDING',
          expiresAt: '2027-01-01T00:00:00.000Z',
          sellerPublicKey: SELLER,
          createdAt: '2026-12-22T00:00:00.000Z',
        },
        paymentUrl: 'https://quittance.example/pay/inv-2',
      },
    ]);
    const lines = csv.split('\n');
    expect(lines[0]).toContain('Payment link');
    expect(lines[1]).toContain(`"'=HYPERLINK`);
    expect(lines[1]).toContain(`'@SUM(1+1)`);
    expect(lines[1]).toContain('https://quittance.example/pay/inv-1');
    expect(lines[2]).toContain(`'+cmd`);
    expect(lines[2]).toContain(`'-2+3`);
    // No data cell starts with a bare formula trigger.
    for (const line of lines.slice(1)) {
      expect(line).not.toMatch(/(^|,)[=+\-@]/);
    }
  });

  it('neutraliseFormulaCell leaves ordinary values alone', () => {
    expect(neutraliseFormulaCell('Alice')).toBe('Alice');
    expect(neutraliseFormulaCell(10)).toBe('10');
    expect(neutraliseFormulaCell(' =1+1')).toBe(`' =1+1`);
    expect(neutraliseFormulaCell(null)).toBe('');
  });
});
