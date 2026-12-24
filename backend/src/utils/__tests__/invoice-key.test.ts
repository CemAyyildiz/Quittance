import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  INVOICE_KEY_DOMAIN,
  INVOICE_KEY_NETWORKS,
  deriveInvoiceKey,
  invoiceKeyForNetwork,
  resolveInvoiceKeyNetwork,
} from '../invoice-key';

const fixturePath = resolve(
  __dirname,
  '../../../../contracts/invoice_key/fixtures/invoice_key_vectors.tsv',
);

function fixtureRows(): Array<{ networkId: string; invoiceId: string; key: string }> {
  return readFileSync(fixturePath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => {
      const [networkId, invoiceId, rest] = line.split('\t');
      const key = rest.trim().split(/\s+/)[0];
      return { networkId, invoiceId, key };
    });
}

describe('invoice key derivation', () => {
  it('uses the shared domain separator', () => {
    expect(INVOICE_KEY_DOMAIN).toBe('Quittance/InvoiceKey/v1');
  });

  it('matches every pair in the shared fixture file', () => {
    const rows = fixtureRows();
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      expect(
        deriveInvoiceKey(row.networkId, row.invoiceId),
        `network=${row.networkId} id=${row.invoiceId}`,
      ).toBe(row.key);
    }
  });

  it('derives different keys for the same id on testnet and public', () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    expect(invoiceKeyForNetwork('TESTNET', id)).not.toBe(
      invoiceKeyForNetwork('PUBLIC', id),
    );
  });

  it('treats upper-case and lower-case UUID text as different ids', () => {
    const lower = '550e8400-e29b-41d4-a716-446655440000';
    const upper = '550E8400-E29B-41D4-A716-446655440000';
    expect(invoiceKeyForNetwork('TESTNET', lower)).not.toBe(
      invoiceKeyForNetwork('TESTNET', upper),
    );
  });

  it('accepts non-UUID ids from imported backups', () => {
    expect(() => invoiceKeyForNetwork('TESTNET', 'legacy-import/INV 42')).not.toThrow();
  });

  it('returns a 64-character lowercase hex key', () => {
    const key = deriveInvoiceKey(INVOICE_KEY_NETWORKS.TESTNET, 'inv-001');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('resolves network labels like the DTO', () => {
    expect(resolveInvoiceKeyNetwork('PUBLIC')).toBe('PUBLIC');
    expect(resolveInvoiceKeyNetwork('public')).toBe('PUBLIC');
    expect(resolveInvoiceKeyNetwork('TESTNET')).toBe('TESTNET');
    expect(resolveInvoiceKeyNetwork('')).toBe('TESTNET');
  });
});
