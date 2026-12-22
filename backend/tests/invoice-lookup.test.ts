import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'http';

const SELLER = 'G' + 'A'.repeat(55);
const OTHER = 'G' + 'B'.repeat(55);
const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

let server: Server;
let baseUrl: string;
let seq = 0;

function seedPaid(sellerPublicKey: string, hashChar: string) {
  seq += 1;
  const invoice = memoryStorage.createInvoice({
    sellerPublicKey, amount: 10, assetCode: 'XLM', memo: `LOOKUP-${seq}`,
    expiresAt: new Date(Date.now() + 86400000),
  });
  const txHash = hashChar.repeat(64);
  memoryStorage.markAsPaid(invoice.id, txHash, 'G' + 'C'.repeat(55), { ledger: 123 });
  return { invoice, txHash };
}

async function lookup(body: unknown) {
  const response = await fetch(`${baseUrl}/api/invoices/lookup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

beforeEach(async () => {
  memoryStorage.clear(); seq = 0;
  await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});
afterEach(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

describe('POST /api/invoices/lookup', () => {
  it('maps own hashes and returns nothing for another seller', async () => {
    const own = seedPaid(SELLER, 'a');
    const foreign = seedPaid(OTHER, 'b');
    const { status, body } = await lookup({
      sellerPublicKey: SELLER,
      txHashes: [own.txHash, foreign.txHash, 'f'.repeat(64), 'not-a-hash', own.txHash],
    });
    expect(status).toBe(200);
    expect(Object.keys(body.data)).toEqual([own.txHash]);
    expect(body.data[own.txHash].invoiceId).toBe(own.invoice.id);
    expect(body.data[own.txHash].invoiceNumber).toBeTruthy();
  });

  it('enforces limits and seller validation', async () => {
    expect((await lookup({ sellerPublicKey: 'nope', txHashes: ['a'.repeat(64)] })).status).toBe(400);
    expect((await lookup({ sellerPublicKey: SELLER, txHashes: [] })).status).toBe(400);
    expect((await lookup({ sellerPublicKey: SELLER, txHashes: 'x' })).status).toBe(400);
    const tooMany = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0'));
    expect((await lookup({ sellerPublicKey: SELLER, txHashes: tooMany })).status).toBe(400);
    const atLimit = tooMany.slice(0, 100);
    expect((await lookup({ sellerPublicKey: SELLER, txHashes: atLimit })).status).toBe(200);
  });
});
