import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'http';
import { Keypair } from '@stellar/stellar-sdk';
import { sellerHeaders } from './seller-session-fixture';

// Real keys: the session token only names a valid Stellar account.
const SELLER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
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

async function lookup(body: unknown, seller: string | null = SELLER) {
  const response = await fetch(`${baseUrl}/api/invoices/lookup`, {
    method: 'POST', headers: sellerHeaders(seller ?? undefined, true),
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
      txHashes: [own.txHash, foreign.txHash, 'f'.repeat(64), 'not-a-hash', own.txHash],
    });
    expect(status).toBe(200);
    expect(Object.keys(body.data)).toEqual([own.txHash]);
    expect(body.data[own.txHash].invoiceId).toBe(own.invoice.id);
    expect(body.data[own.txHash].invoiceNumber).toBeTruthy();

    // The seller comes from the session, not from the body.
    const asOther = await lookup({ sellerPublicKey: SELLER, txHashes: [own.txHash] }, OTHER);
    expect(asOther.status).toBe(200);
    expect(asOther.body.data).toEqual({});
  });

  it('enforces limits and requires a session', async () => {
    const anonymous = await lookup({ sellerPublicKey: SELLER, txHashes: ['a'.repeat(64)] }, null);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe('SESSION_REQUIRED');
    expect((await lookup({ txHashes: [] })).status).toBe(400);
    expect((await lookup({ txHashes: 'x' })).status).toBe(400);
    const tooMany = Array.from({ length: 101 }, (_, i) => i.toString(16).padStart(64, '0'));
    expect((await lookup({ txHashes: tooMany })).status).toBe(400);
    const atLimit = tooMany.slice(0, 100);
    expect((await lookup({ txHashes: atLimit })).status).toBe(200);
  });
});
