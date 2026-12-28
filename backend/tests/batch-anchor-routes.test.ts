/**
 * Batch anchoring is recorded only after Soroban RPC confirms the seller's
 * `anchor_batch(seller, root, leaf_count)` call: transaction status, signed
 * envelope and the batch record on chain. Same model as single anchors.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';
import { setConfigForTests } from '../src/config/env';
import { sellerAuthorization } from './seller-session-fixture';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const OTHER_SELLER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const PAYER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const CONTRACT_ID = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 7));
const BATCH_TX_HASH = 'c'.repeat(64);

const { rpcGetTransaction, rpcGetBatchAnchor } = vi.hoisted(() => ({
  rpcGetTransaction: vi.fn(),
  rpcGetBatchAnchor: vi.fn(),
}));

vi.mock('../src/services/soroban-rpc-client', () => ({
  SorobanRpcClient: class {
    getTransaction(hash: string) {
      return rpcGetTransaction(hash);
    }

    getBatchAnchor(contractId: string, seller: string, root: string) {
      return rpcGetBatchAnchor(contractId, seller, root);
    }
  },
}));

const { default: app } = await import('../src/app');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

let counter = 0;

function seedPaidInvoice(seller = SELLER) {
  counter += 1;
  const invoice = memoryStorage.createInvoice({
    sellerPublicKey: seller,
    amount: counter,
    assetCode: 'XLM',
    memo: `BATCH-${counter}`,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
  });
  const paymentHash = counter.toString(16).padStart(64, '0');
  return memoryStorage.markAsPaid(invoice.id, paymentHash, PAYER, { ledger: 42 })!;
}

function batchEnvelope(
  root: string,
  leafCount: number,
  options: { source?: string; seller?: string; fn?: string } = {},
) {
  const envelopeXdr = new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(options.source ?? SELLER, '1'),
    { fee: StellarSdk.BASE_FEE, networkPassphrase: StellarSdk.Networks.TESTNET },
  )
    .addOperation(
      new StellarSdk.Contract(CONTRACT_ID).call(
        options.fn ?? 'anchor_batch',
        new StellarSdk.Address(options.seller ?? SELLER).toScVal(),
        StellarSdk.nativeToScVal(Buffer.from(root, 'hex'), { type: 'bytes' }),
        StellarSdk.nativeToScVal(leafCount, { type: 'u32' }),
      ),
    )
    .setTimeout(30)
    .build()
    .toXDR();
  return { status: 'SUCCESS' as const, envelopeXdr };
}

const auth = (seller = SELLER) => ({ Authorization: sellerAuthorization(seller) });

async function prepare(invoiceIds: string[]) {
  const response = await request(app).post('/api/anchors/batch/prepare').set(auth()).send({ invoiceIds });
  expect(response.status).toBe(200);
  return response.body.data as { root: string; leafCount: number };
}

const record = (invoiceIds: string[], seller = SELLER) =>
  request(app).post('/api/anchors/batch').set(auth(seller)).send({ invoiceIds, txHash: BATCH_TX_HASH });

function expectNothingRecorded(ids: string[]) {
  for (const id of ids) {
    expect(memoryStorage.getInvoiceById(id)!.batchAnchor).toBeUndefined();
  }
}

beforeEach(() => {
  setConfigForTests({ RECEIPT_ANCHOR_CONTRACT_ID: CONTRACT_ID });
  memoryStorage.clear();
  counter = 0;
  rpcGetTransaction.mockReset();
  rpcGetBatchAnchor.mockReset();
});

describe('batch anchor routes', () => {
  it('records the batch after RPC confirms the envelope and the on-chain record', async () => {
    const ids = [seedPaidInvoice().id, seedPaidInvoice().id, seedPaidInvoice().id];
    const plan = await prepare(ids);
    rpcGetTransaction.mockResolvedValue(batchEnvelope(plan.root, plan.leafCount));
    rpcGetBatchAnchor.mockResolvedValue({ root: plan.root, leafCount: plan.leafCount });

    const response = await record(ids);

    expect(response.status).toBe(200);
    expect(rpcGetTransaction).toHaveBeenCalledWith(BATCH_TX_HASH);
    expect(rpcGetBatchAnchor).toHaveBeenCalledWith(CONTRACT_ID, SELLER, plan.root);
    for (const id of ids) {
      expect(memoryStorage.getInvoiceById(id)!.batchAnchor).toMatchObject({
        root: plan.root,
        txHash: BATCH_TX_HASH,
        leafCount: 3,
      });
    }

    const proof = await request(app).get(`/api/invoices/${ids[0]}/anchor-proof`).set(auth());
    expect(proof.status).toBe(200);
    expect(proof.body.data.root).toBe(plan.root);
  });

  it('refuses a single anchor for an invoice that is already batch anchored', async () => {
    const ids = [seedPaidInvoice().id, seedPaidInvoice().id];
    const plan = await prepare(ids);
    rpcGetTransaction.mockResolvedValue(batchEnvelope(plan.root, plan.leafCount));
    rpcGetBatchAnchor.mockResolvedValue({ root: plan.root, leafCount: plan.leafCount });
    expect((await record(ids)).status).toBe(200);

    const { default: invoiceService } = await import('../src/services/invoice.service');
    await expect(invoiceService.anchorProof(ids[0], 'a'.repeat(64), 'd'.repeat(64))).rejects.toMatchObject({
      code: 'ALREADY_ANCHORED',
    });
    expect((memoryStorage.getInvoiceById(ids[0]) as any).anchoringTxHash).toBeUndefined();
  });

  it('answers 202 and records nothing while the transaction is not final', async () => {
    const ids = [seedPaidInvoice().id, seedPaidInvoice().id];
    await prepare(ids);
    rpcGetTransaction.mockResolvedValue({ status: 'NOT_FOUND' });
    rpcGetBatchAnchor.mockResolvedValue(null);

    const response = await record(ids);

    expect(response.status).toBe(202);
    expect(response.body.code).toBe('ANCHOR_TX_NOT_FINAL');
    expect(response.headers['retry-after']).toBe('5');
    expectNothingRecorded(ids);
  });

  it('rejects a failed transaction', async () => {
    const ids = [seedPaidInvoice().id];
    const plan = await prepare(ids);
    rpcGetTransaction.mockResolvedValue({ ...batchEnvelope(plan.root, plan.leafCount), status: 'FAILED' });

    const response = await record(ids);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('TX_FAILED');
    expect(rpcGetBatchAnchor).not.toHaveBeenCalled();
    expectNothingRecorded(ids);
  });

  it('rejects an envelope for another root, leaf count, function or seller', async () => {
    const ids = [seedPaidInvoice().id, seedPaidInvoice().id];
    const plan = await prepare(ids);
    rpcGetBatchAnchor.mockResolvedValue({ root: plan.root, leafCount: plan.leafCount });

    const cases: Array<[ReturnType<typeof batchEnvelope>, string]> = [
      [batchEnvelope('ef'.repeat(32), plan.leafCount), 'WRONG_ROOT'],
      [batchEnvelope(plan.root, plan.leafCount + 1), 'WRONG_LEAF_COUNT'],
      [batchEnvelope(plan.root, plan.leafCount, { fn: 'anchor' }), 'WRONG_FUNCTION'],
      [batchEnvelope(plan.root, plan.leafCount, { seller: OTHER_SELLER }), 'WRONG_SELLER'],
      [batchEnvelope(plan.root, plan.leafCount, { source: OTHER_SELLER }), 'NOT_AUTHORISED'],
    ];
    for (const [transaction, reason] of cases) {
      rpcGetTransaction.mockResolvedValue(transaction);
      const response = await record(ids);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe(reason);
    }
    expectNothingRecorded(ids);
  });

  it('rejects a confirmed envelope when the contract holds no matching batch record', async () => {
    const ids = [seedPaidInvoice().id, seedPaidInvoice().id];
    const plan = await prepare(ids);
    rpcGetTransaction.mockResolvedValue(batchEnvelope(plan.root, plan.leafCount));

    rpcGetBatchAnchor.mockResolvedValue(null);
    let response = await record(ids);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('ANCHOR_STATE_MISSING');

    rpcGetBatchAnchor.mockResolvedValue({ root: plan.root, leafCount: plan.leafCount + 1 });
    response = await record(ids);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('WRONG_LEAF_COUNT');
    expectNothingRecorded(ids);
  });

  it('answers 503 when Soroban RPC cannot be reached', async () => {
    const ids = [seedPaidInvoice().id];
    await prepare(ids);
    rpcGetTransaction.mockRejectedValue(new Error('rpc down'));

    const response = await record(ids);

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('ANCHOR_RPC_UNAVAILABLE');
    expectNothingRecorded(ids);
  });

  it('does not let a seller batch another seller\'s invoices', async () => {
    const ids = [seedPaidInvoice().id];
    const response = await record(ids, OTHER_SELLER);

    expect(response.status).toBe(404);
    expect(rpcGetTransaction).not.toHaveBeenCalled();
    expectNothingRecorded(ids);
  });

  it('requires a seller session', async () => {
    const ids = [seedPaidInvoice().id];
    const response = await request(app)
      .post('/api/anchors/batch')
      .send({ invoiceIds: ids, txHash: BATCH_TX_HASH });
    expect(response.status).toBe(401);
    expectNothingRecorded(ids);
  });
});
