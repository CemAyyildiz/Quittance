import { beforeEach, describe, expect, it } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';

import memoryStorage from '../src/storage/memory-storage';
import invoiceMemoryService from '../src/services/invoice-memory.service';
import {
  ContractEventIndexer,
  parseAnchoredEvent,
  type ContractEventRpc,
} from '../src/services/contract-event-indexer';
import { createContractEventIndexerJob } from '../src/jobs/mvp-jobs';
import type { GetEventsResponse, SorobanEventRecord, SorobanHealth } from '../src/services/soroban-rpc-client';
import { computeCanonicalDigest } from '../src/utils/canonical-proof';

const SELLER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const PAYER = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBV';
const OTHER_SELLER = StellarSdk.Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const INVOICE_ID = '11111111-1111-1111-1111-111111111111';
const PAYMENT_TX = 'ab'.repeat(32);
const ANCHOR_TX = 'cd'.repeat(32);
const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

function toXdr(value: StellarSdk.xdr.ScVal): string {
  return value.toXDR('base64');
}

function anchoredEvent(input: {
  digest: string;
  invoiceId?: string;
  seller?: string;
  ledger?: number;
  txHash?: string;
  contractId?: string;
}): SorobanEventRecord {
  const ledger = input.ledger ?? 123;
  const topics = [
    toXdr(StellarSdk.xdr.ScVal.scvSymbol('anchored')),
    toXdr(new StellarSdk.Address(input.seller ?? SELLER).toScVal()),
    toXdr(StellarSdk.xdr.ScVal.scvString(input.invoiceId ?? INVOICE_ID)),
  ];
  const value = toXdr(
    StellarSdk.xdr.ScVal.scvVec([
      StellarSdk.xdr.ScVal.scvBytes(Buffer.from(input.digest, 'hex')),
      StellarSdk.xdr.ScVal.scvU32(ledger),
    ]),
  );
  return {
    id: `evt-${ledger}`,
    contractId: input.contractId ?? CONTRACT_ID,
    ledger,
    txHash: input.txHash ?? ANCHOR_TX,
    topics,
    value,
  };
}

class FakeRpc implements ContractEventRpc {
  calls: Array<Record<string, unknown>> = [];
  health: SorobanHealth = {};
  constructor(
    private readonly handler: (
      params: Record<string, unknown>,
    ) => GetEventsResponse | Promise<GetEventsResponse>,
  ) {}

  async getEvents(params: Record<string, unknown>): Promise<GetEventsResponse> {
    this.calls.push(params);
    return this.handler(params);
  }

  async getHealth(): Promise<SorobanHealth> {
    return this.health;
  }
}

function paidInvoice(): any {
  const invoice = memoryStorage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 10,
    assetCode: 'XLM',
    memo: 'INV-INDEX-1',
    id: INVOICE_ID,
  });
  return memoryStorage.markAsPaid(invoice.id, PAYMENT_TX, PAYER, { ledger: 12345 })!;
}

function makeIndexer(rpc: ContractEventRpc, contractId = CONTRACT_ID) {
  return new ContractEventIndexer(rpc, { contractId, pageLimit: 100 });
}

describe('ContractEventIndexer', () => {
  beforeEach(() => memoryStorage.clear());

  it('decodes an anchored event into seller, invoice, digest and ledger', () => {
    const digest = '11'.repeat(32);
    const parsed = parseAnchoredEvent(anchoredEvent({ digest, ledger: 777 }));
    expect(parsed).toMatchObject({
      seller: SELLER,
      invoiceId: INVOICE_ID,
      digest,
      ledger: 777,
      txHash: ANCHOR_TX,
    });
  });

  it('applies a matching anchored event and persists the cursor', async () => {
    const invoice = paidInvoice();
    const digest = computeCanonicalDigest(invoice);
    const rpc = new FakeRpc(() => ({
      events: [anchoredEvent({ digest, ledger: 200 })],
      latestLedger: 500,
    }));

    const result = await makeIndexer(rpc).runOnce();

    expect(result).toMatchObject({ applied: 1, mismatches: 0, cursor: 500 });
    expect(memoryStorage.getInvoiceById(INVOICE_ID)?.anchoringTxHash).toBe(ANCHOR_TX);
    expect(memoryStorage.getEventCursor(CONTRACT_ID)).toBe(500);
    expect(rpc.calls[0]).toMatchObject({
      startLedger: 1,
      contractIds: [CONTRACT_ID],
    });
  });

  it('is idempotent when the same event is delivered twice', async () => {
    const invoice = paidInvoice();
    const digest = computeCanonicalDigest(invoice);
    const event = anchoredEvent({ digest, ledger: 200 });
    const rpc = new FakeRpc(() => ({
      events: [event, event],
      latestLedger: 500,
    }));

    const result = await makeIndexer(rpc).runOnce();

    expect(result).toMatchObject({ applied: 1, alreadyAnchored: 1, mismatches: 0 });
    expect(memoryStorage.getInvoiceById(INVOICE_ID)?.anchoringTxHash).toBe(ANCHOR_TX);
  });

  it('converges with the explicit anchor route without a conflict', async () => {
    const invoice = paidInvoice();
    const digest = computeCanonicalDigest(invoice);
    await invoiceMemoryService.anchorProof(INVOICE_ID, digest, ANCHOR_TX);

    const rpc = new FakeRpc(() => ({
      events: [anchoredEvent({ digest, ledger: 200 })],
      latestLedger: 500,
    }));
    const result = await makeIndexer(rpc).runOnce();

    expect(result).toMatchObject({ applied: 0, alreadyAnchored: 1, mismatches: 0 });
    expect(memoryStorage.getInvoiceById(INVOICE_ID)?.anchoringTxHash).toBe(ANCHOR_TX);
    expect(memoryStorage.getAnchorMismatchFindings()).toHaveLength(0);
  });

  it('records a mismatch finding and never writes the invoice', async () => {
    const invoice = paidInvoice();
    const wrongDigest = '00'.repeat(32);
    const expected = computeCanonicalDigest(invoice);
    const rpc = new FakeRpc(() => ({
      events: [anchoredEvent({ digest: wrongDigest, ledger: 200 })],
      latestLedger: 500,
    }));

    const result = await makeIndexer(rpc).runOnce();

    expect(result).toMatchObject({ applied: 0, mismatches: 1 });
    expect(memoryStorage.getInvoiceById(INVOICE_ID)?.anchoringTxHash).toBeUndefined();
    const findings = memoryStorage.getAnchorMismatchFindings({ invoiceId: INVOICE_ID });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      invoiceId: INVOICE_ID,
      sellerPublicKey: SELLER,
      claimedDigest: wrongDigest,
      expectedDigest: expected,
      txHash: ANCHOR_TX,
      ledger: 200,
      contractId: CONTRACT_ID,
    });

    // Replaying the same mismatched event does not duplicate the finding.
    await makeIndexer(rpc).runOnce();
    expect(memoryStorage.getAnchorMismatchFindings()).toHaveLength(1);
  });

  it('skips an event for an unknown invoice, a non-PAID invoice, or another seller', async () => {
    const digest = '22'.repeat(32);

    const unknown = new FakeRpc(() => ({
      events: [anchoredEvent({ digest, invoiceId: '22222222-2222-2222-2222-222222222222' })],
      latestLedger: 500,
    }));
    expect(await makeIndexer(unknown).runOnce()).toMatchObject({ applied: 0, skipped: 1 });

    const pending = memoryStorage.createInvoice({
      sellerPublicKey: SELLER,
      amount: 10,
      assetCode: 'XLM',
      memo: 'INV-PENDING',
      id: INVOICE_ID,
    });
    expect(pending.status).toBe('PENDING');
    const notPaid = new FakeRpc(() => ({
      events: [anchoredEvent({ digest })],
      latestLedger: 500,
    }));
    expect(await makeIndexer(notPaid).runOnce()).toMatchObject({ applied: 0, skipped: 1 });
    expect(memoryStorage.getInvoiceById(INVOICE_ID)?.anchoringTxHash).toBeUndefined();

    memoryStorage.clear();
    const invoice = paidInvoice();
    const canonical = computeCanonicalDigest(invoice);
    const wrongSeller = new FakeRpc(() => ({
      events: [anchoredEvent({ digest: canonical, seller: OTHER_SELLER })],
      latestLedger: 500,
    }));
    expect(await makeIndexer(wrongSeller).runOnce()).toMatchObject({ applied: 0, skipped: 1 });
    expect(memoryStorage.getInvoiceById(INVOICE_ID)?.anchoringTxHash).toBeUndefined();
  });

  it('resumes from the oldest available ledger and records the retention gap', async () => {
    const invoice = paidInvoice();
    const digest = computeCanonicalDigest(invoice);
    memoryStorage.setEventCursor(CONTRACT_ID, 10);
    const rpc = new FakeRpc((params) => {
      if (Number(params.startLedger) < 150) {
        throw new Error('startLedger 11 is outside the ledger range: oldest ledger is 150');
      }
      return {
        events: [anchoredEvent({ digest, ledger: 160 })],
        latestLedger: 200,
      };
    });
    rpc.health = { oldestLedger: 150, latestLedger: 200 };

    const indexer = makeIndexer(rpc);
    const result = await indexer.runOnce();

    expect(result).toMatchObject({ applied: 1, gaps: 1, cursor: 200 });
    expect(indexer.getRetentionGaps()).toEqual([
      {
        fromLedger: 11,
        toLedger: 149,
        resumedFromLedger: 150,
        reason: 'rpc_retention_window',
        detectedAt: expect.any(Date),
      },
    ]);
    expect(rpc.calls[0].startLedger).toBe(11);
    expect(rpc.calls[1].startLedger).toBe(150);
  });

  it('starts a new indexer from the persisted cursor', async () => {
    const invoice = paidInvoice();
    const digest = computeCanonicalDigest(invoice);
    const first = new FakeRpc(() => ({
      events: [anchoredEvent({ digest, ledger: 200 })],
      latestLedger: 250,
    }));
    await makeIndexer(first).runOnce();
    expect(memoryStorage.getEventCursor(CONTRACT_ID)).toBe(250);

    const restarted = new FakeRpc((params) => {
      expect(params.startLedger).toBe(251);
      return { events: [], latestLedger: 300 };
    });
    const result = await makeIndexer(restarted).runOnce();
    expect(result).toMatchObject({ fetched: 0, cursor: 300 });
    expect(memoryStorage.getEventCursor(CONTRACT_ID)).toBe(300);
  });

  it('does not advance the cursor when the batch fails', async () => {
    memoryStorage.setEventCursor(CONTRACT_ID, 100);
    const rpc = new FakeRpc(() => {
      throw new Error('rpc unavailable');
    });

    await expect(makeIndexer(rpc).runOnce()).rejects.toThrow('rpc unavailable');
    expect(memoryStorage.getEventCursor(CONTRACT_ID)).toBe(100);
  });

  it('never overlaps concurrent passes', async () => {
    let release!: (value: GetEventsResponse) => void;
    const pending = new Promise<GetEventsResponse>((resolve) => {
      release = resolve;
    });
    const rpc = new FakeRpc(() => pending);
    const indexer = makeIndexer(rpc);

    const first = indexer.runOnce();
    const second = indexer.runOnce();
    expect(second).toBe(first);
    release({ events: [], latestLedger: 200 });
    await expect(first).resolves.toMatchObject({ fetched: 0 });
    expect(rpc.calls).toHaveLength(1);
  });

  it('is disabled when no contract id is configured', async () => {
    const rpc = new FakeRpc(() => ({ events: [], latestLedger: 200 }));
    const indexer = new ContractEventIndexer(rpc, { contractId: '' });

    expect(indexer.enabled).toBe(false);
    await expect(indexer.runOnce()).resolves.toMatchObject({ disabled: true, fetched: 0 });
    expect(rpc.calls).toHaveLength(0);
    expect(createContractEventIndexerJob(indexer)).toBeNull();
    expect(createContractEventIndexerJob(makeIndexer(rpc), 5_000)).toMatchObject({
      name: 'contract-event-indexer',
      intervalMs: 5_000,
    });
  });

  it('ignores events emitted by another contract id', async () => {
    const invoice = paidInvoice();
    const digest = computeCanonicalDigest(invoice);
    const rpc = new FakeRpc(() => ({
      events: [
        anchoredEvent({ digest, ledger: 200, contractId: 'COTHER' }),
      ],
      latestLedger: 500,
    }));

    const result = await makeIndexer(rpc).runOnce();
    expect(result).toMatchObject({ applied: 0, skipped: 1 });
    expect(memoryStorage.getInvoiceById(INVOICE_ID)?.anchoringTxHash).toBeUndefined();
  });
});
