import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import {
  INVOICE_KEY_DOMAIN,
  deriveInvoiceKey,
  invoiceKeyForNetwork,
} from './invoiceKey';

const fixturePath = resolve(
  __dirname,
  '../../contracts/invoice_key/fixtures/invoice_key_vectors.tsv',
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

  it('matches the shared fixture file from the Rust crate', () => {
    const rows = fixtureRows();
    expect(rows.length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      expect(
        deriveInvoiceKey(row.networkId, row.invoiceId),
        `network=${row.networkId} id=${row.invoiceId}`,
      ).toBe(row.key);
    }
  });

  it('includes the network id in the derivation', () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    expect(invoiceKeyForNetwork('TESTNET', id)).not.toBe(
      invoiceKeyForNetwork('PUBLIC', id),
    );
  });

  it('does not normalise UUID text case', () => {
    const lower = '550e8400-e29b-41d4-a716-446655440000';
    const upper = '550E8400-E29B-41D4-A716-446655440000';
    expect(invoiceKeyForNetwork('TESTNET', lower)).not.toBe(
      invoiceKeyForNetwork('TESTNET', upper),
    );
  });

  it('accepts non-UUID backup ids and returns 64 lowercase hex characters', () => {
    const key = invoiceKeyForNetwork('TESTNET', 'legacy-import/INV 42');
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});
