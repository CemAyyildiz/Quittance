import { beforeEach, describe, expect, it } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';
import memoryStorage from '../src/storage/memory-storage';
import { configuredInvoiceKey } from '../src/utils/invoice-key';
import {
  inspectEscrowCreateTransaction,
  inspectEscrowTransaction,
  parseEscrowEvents,
  parseEscrowTokenTransfers,
  processEscrowEvents,
  verifyEscrowFunding,
} from '../src/utils/escrow-rpc';
import { EscrowIndexingService } from '../src/services/escrow-indexing.service';

const SELLER = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGSNFHEYVXM3XOJMDS674JZ';
const PAYER = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';
const CONTRACT = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 3));
const TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 4));
const OTHER_TOKEN = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 5));
const FUND_TX = '11'.repeat(32);
const FUND_TX_2 = '12'.repeat(32);
const RELEASE_TX = '22'.repeat(32);
const REFUND_TX = '33'.repeat(32);
const CREATE_TX = '44'.repeat(32);

const xdr = StellarSdk.xdr;

type FixtureType = 'created' | 'funded' | 'released' | 'refunded';

function scMap(fields: Record<string, unknown>) {
  return xdr.ScVal.scvMap(
    Object.entries(fields).map(([key, value]) => {
      let val: StellarSdk.xdr.ScVal;
      if (value === undefined || value === null) {
        val = xdr.ScVal.scvVoid();
      } else if (key === 'seller' || key === 'token' || key === 'payer') {
        val = StellarSdk.Address.fromString(String(value)).toScVal();
      } else if (key === 'release_after' || key === 'expires_at') {
        val = StellarSdk.nativeToScVal(BigInt(Number(value)), { type: 'u64' });
      } else if (typeof value === 'bigint') {
        val = StellarSdk.nativeToScVal(value, { type: 'i128' });
      } else {
        val = StellarSdk.nativeToScVal(value);
      }
      return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
    }),
  );
}

function keyTopic(key: string) {
  return StellarSdk.nativeToScVal(Buffer.from(key, 'hex'), { type: 'bytes' });
}

const TOPIC_NAMES: Record<FixtureType, string> = {
  created: 'escrow_created_event',
  funded: 'funded_event',
  released: 'released_event',
  refunded: 'refunded_event',
};

interface EventFixture {
  type: FixtureType;
  key: string;
  txHash?: string;
  contractId?: string;
  payer?: string;
  seller?: string;
  token?: string;
  amount?: bigint;
  funded?: bigint;
  releaseAfter?: number;
}

function eventData(options: EventFixture) {
  const token = options.token ?? TOKEN;
  if (options.type === 'created') {
    return {
      seller: options.seller ?? SELLER,
      token,
      amount: options.amount ?? 100_000_000n,
      expires_at: 1_900_000_000,
      release_after: options.releaseAfter ?? 1_800_000_000,
      quorum: null,
    };
  }
  if (options.type === 'funded') {
    return {
      amount: options.amount ?? 100_000_000n,
      funded: options.funded ?? options.amount ?? 100_000_000n,
    };
  }
  return { seller: options.seller ?? SELLER, amount: options.amount ?? 100_000_000n };
}

function eventTopics(options: EventFixture) {
  const topics = [xdr.ScVal.scvSymbol(TOPIC_NAMES[options.type]), keyTopic(options.key)];
  if (options.type === 'funded') {
    topics.push(StellarSdk.Address.fromString(options.payer ?? PAYER).toScVal());
  }
  return topics;
}

function contractEvent(options: EventFixture) {
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: Buffer.from(
      StellarSdk.StrKey.decodeContract(options.contractId ?? CONTRACT),
    ) as any,
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics: eventTopics(options),
        data: scMap(eventData(options)),
      }),
    ),
  });
}

function tokenTransferEvent(options: {
  token?: string;
  from?: string;
  to?: string;
  amount?: bigint;
}) {
  const token = options.token ?? TOKEN;
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: Buffer.from(StellarSdk.StrKey.decodeContract(token)) as any,
    type: xdr.ContractEventType.contract(),
    body: new xdr.ContractEventBody(
      0,
      new xdr.ContractEventV0({
        topics: [
          xdr.ScVal.scvSymbol('transfer'),
          StellarSdk.Address.fromString(options.from ?? PAYER).toScVal(),
          StellarSdk.Address.fromString(options.to ?? CONTRACT).toScVal(),
        ],
        data: StellarSdk.nativeToScVal(options.amount ?? 100_000_000n, { type: 'i128' }),
      }),
    ),
  });
}

/** Current SDK getTransaction success shape: TransactionMeta v3 with events. */
function transactionMeta(events: StellarSdk.xdr.ContractEvent[]) {
  const sorobanMeta = new xdr.SorobanTransactionMeta({
    ext: new xdr.ExtensionPoint(0),
    events,
    returnValue: xdr.ScVal.scvVoid(),
    diagnosticEvents: [],
    resourceFee: new xdr.Int64(0),
  });
  return new xdr.TransactionMeta(
    3,
    new xdr.TransactionMetaV3({
      ext: new xdr.ExtensionPoint(0),
      txChangesBefore: [],
      operations: [],
      txChangesAfter: [],
      sorobanMeta,
    }),
  );
}

function rpcTransaction(events: StellarSdk.xdr.ContractEvent[]) {
  return {
    getTransaction: async () => ({
      status: StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS,
      resultMetaXdr: transactionMeta(events),
    }),
  };
}

interface RawEventFixture extends EventFixture {
  ledger?: number;
  closedAt?: string;
  pagingToken?: string;
}

/** Raw Soroban RPC getEvents record (base64 XDR topics and value). */
function rawRpcEvent(options: RawEventFixture) {
  return {
    id: options.pagingToken,
    pagingToken: options.pagingToken,
    contractId: options.contractId ?? CONTRACT,
    ledger: options.ledger ?? 123,
    txHash: options.txHash ?? FUND_TX,
    closedAt: options.closedAt ?? '2026-12-24T00:00:00Z',
    topics: eventTopics(options).map((topic) => topic.toXDR('base64')),
    value: scMap(eventData(options)).toXDR('base64'),
  };
}

function createEscrowInvoice(id: string, overrides: Record<string, unknown> = {}) {
  const key = configuredInvoiceKey(id);
  return memoryStorage.createInvoice({
    id,
    sellerPublicKey: SELLER,
    amount: 10,
    assetCode: 'USDC',
    memo: `ESCROW-${id}`,
    settlement: 'escrow',
    escrowContractId: CONTRACT,
    tokenContractAddress: TOKEN,
    escrowInvoiceKey: key,
    holdSecs: 3600,
    // The create call was already verified against the configured token.
    escrowCreateTxHash: CREATE_TX,
    ...overrides,
  } as any);
}

describe('escrow event parsing', () => {
  it('parses the merged contract event names and current SDK getEvents records', () => {
    const key = configuredInvoiceKey('invoice-a');
    const raw = {
      events: [
        rawRpcEvent({ type: 'funded', key, payer: PAYER }),
        rawRpcEvent({ type: 'released', key, txHash: RELEASE_TX }),
        rawRpcEvent({ type: 'refunded', key, txHash: REFUND_TX }),
        rawRpcEvent({ type: 'created', key, txHash: CREATE_TX, releaseAfter: 1_800_000_000 }),
      ],
    };
    const parsed = parseEscrowEvents(raw);
    expect(parsed).toHaveLength(4);
    expect(parsed[0]).toMatchObject({
      type: 'funded',
      invoiceKey: key,
      payer: PAYER,
      amount: 100_000_000n,
      funded: 100_000_000n,
      txHash: FUND_TX,
      contractId: CONTRACT,
    });
    expect(parsed[1]).toMatchObject({ type: 'released', invoiceKey: key, seller: SELLER });
    expect(parsed[2]).toMatchObject({ type: 'refunded', invoiceKey: key, seller: SELLER });
    expect(parsed[3]).toMatchObject({
      type: 'created',
      invoiceKey: key,
      seller: SELLER,
      token: TOKEN,
      amount: 100_000_000n,
      releaseAfter: 1_800_000_000,
    });
  });

  it('parses xdr contract events from current SDK getTransaction TransactionMeta', () => {
    const key = configuredInvoiceKey('invoice-b');
    const parsed = parseEscrowEvents(
      {
        status: 'SUCCESS',
        resultMetaXdr: transactionMeta([
          contractEvent({ type: 'funded', key, payer: PAYER }),
        ]),
      },
      FUND_TX,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      type: 'funded',
      invoiceKey: key,
      payer: PAYER,
      amount: 100_000_000n,
      funded: 100_000_000n,
      txHash: FUND_TX,
      contractId: CONTRACT,
    });
  });

  it('deduplicates diagnostic and metadata copies of the same event', () => {
    const key = configuredInvoiceKey('invoice-c');
    const event = contractEvent({ type: 'funded', key, payer: PAYER });
    const diagnostic = new xdr.DiagnosticEvent({
      inSuccessfulContractCall: true,
      event,
    });
    const parsed = parseEscrowEvents(
      {
        status: 'SUCCESS',
        resultMetaXdr: transactionMeta([event]),
        diagnosticEventsXdr: [diagnostic],
      },
      FUND_TX,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ type: 'funded', invoiceKey: key });
  });

  it('reads the token transfer emitted by the SAC contract', () => {
    const key = configuredInvoiceKey('invoice-d');
    const response = {
      status: 'SUCCESS',
      resultMetaXdr: transactionMeta([
        contractEvent({ type: 'funded', key, payer: PAYER }),
        tokenTransferEvent({ token: TOKEN }),
      ]),
    };
    const parsed = parseEscrowEvents(response, FUND_TX);
    expect(parsed[0]).toMatchObject({ type: 'funded', invoiceKey: key });
    expect(parseEscrowTokenTransfers(response, FUND_TX)).toEqual([
      {
        txHash: FUND_TX,
        contractId: TOKEN,
        token: TOKEN,
        from: PAYER,
        to: CONTRACT,
        amount: 100_000_000n,
      },
    ]);
  });
});

describe('escrow settlement from contract events', () => {
  beforeEach(() => {
    memoryStorage.clear();
  });

  it('moves a pending invoice to ESCROWED with the funding hash on a funded event', async () => {
    const invoice = createEscrowInvoice('escrow-invoice-1');
    expect(invoice.status).toBe('PENDING');
    const key = configuredInvoiceKey(invoice.id);
    const changed = await processEscrowEvents(memoryStorage, {
      events: [rawRpcEvent({ type: 'funded', key, payer: PAYER })],
    });
    expect(changed).toBe(1);
    const updated = memoryStorage.getInvoiceById(invoice.id)!;
    expect(updated.status).toBe('ESCROWED');
    expect(updated.fundingTxHash).toBe(FUND_TX);
    expect(updated.payerPublicKey).toBe(PAYER);
  });

  it('records a verified create event as the create confirmation', async () => {
    const invoice = createEscrowInvoice('escrow-invoice-create', {
      escrowCreateTxHash: undefined,
      releaseAfter: undefined,
    });
    const key = configuredInvoiceKey(invoice.id);
    const changed = await processEscrowEvents(memoryStorage, {
      events: [
        rawRpcEvent({
          type: 'created',
          key,
          txHash: CREATE_TX,
          releaseAfter: 1_800_000_000,
        }),
      ],
    });
    expect(changed).toBe(1);
    const updated = memoryStorage.getInvoiceById(invoice.id)!;
    expect(updated.escrowCreateTxHash).toBe(CREATE_TX);
    expect(updated.tokenContractAddress).toBe(TOKEN);
    expect(updated.releaseAfter).toBe(1_800_000_000);
  });

  it('does not record a create event that names another token contract', async () => {
    const invoice = createEscrowInvoice('escrow-invoice-hostile-create', {
      escrowCreateTxHash: undefined,
    });
    const key = configuredInvoiceKey(invoice.id);
    const changed = await processEscrowEvents(memoryStorage, {
      events: [rawRpcEvent({ type: 'created', key, txHash: CREATE_TX, token: OTHER_TOKEN })],
    });
    expect(changed).toBe(0);
    const stored = memoryStorage.getInvoiceById(invoice.id)!;
    expect(stored.escrowCreateTxHash).toBeUndefined();
    expect(stored.tokenContractAddress).toBe(TOKEN);
  });

  it('ignores funding and release events until the create call is verified', async () => {
    const invoice = createEscrowInvoice('escrow-invoice-unverified', {
      escrowCreateTxHash: undefined,
    });
    const key = configuredInvoiceKey(invoice.id);
    const changed = await processEscrowEvents(memoryStorage, {
      events: [
        rawRpcEvent({ type: 'created', key, txHash: CREATE_TX, token: OTHER_TOKEN }),
        rawRpcEvent({ type: 'funded', key, payer: PAYER }),
        rawRpcEvent({ type: 'released', key, txHash: RELEASE_TX }),
      ],
    });
    expect(changed).toBe(0);
    expect(memoryStorage.getInvoiceById(invoice.id)!.status).toBe('PENDING');
  });

  it('keeps an invoice pending on partial funding and completes with the second payer', async () => {
    const invoice = createEscrowInvoice('escrow-invoice-partial');
    const key = configuredInvoiceKey(invoice.id);
    const first = await processEscrowEvents(memoryStorage, {
      events: [
        rawRpcEvent({
          type: 'funded',
          key,
          payer: PAYER,
          amount: 40_000_000n,
          funded: 40_000_000n,
          txHash: FUND_TX,
        }),
      ],
    });
    expect(first).toBe(0);
    expect(memoryStorage.getInvoiceById(invoice.id)!.status).toBe('PENDING');

    const second = await processEscrowEvents(memoryStorage, {
      events: [
        rawRpcEvent({
          type: 'funded',
          key,
          payer: SELLER,
          amount: 60_000_000n,
          funded: 100_000_000n,
          txHash: FUND_TX_2,
        }),
      ],
    });
    expect(second).toBe(1);
    const updated = memoryStorage.getInvoiceById(invoice.id)!;
    expect(updated.status).toBe('ESCROWED');
    expect(updated.fundingTxHash).toBe(FUND_TX_2);
  });

  it('ignores a funded event for an unknown invoice key', async () => {
    const invoice = createEscrowInvoice('escrow-invoice-unknown');
    const changed = await processEscrowEvents(memoryStorage, {
      events: [rawRpcEvent({ type: 'funded', key: 'ef'.repeat(32) })],
    });
    expect(changed).toBe(0);
    expect(memoryStorage.getInvoiceById(invoice.id)!.status).toBe('PENDING');
  });

  it('settles released events to PAID and refunded events to REFUNDED', async () => {
    const released = createEscrowInvoice('released-invoice');
    const releasedKey = configuredInvoiceKey(released.id);
    memoryStorage.updateInvoice(released.id, { status: 'ESCROWED', fundingTxHash: FUND_TX });
    const changedRelease = await processEscrowEvents(memoryStorage, {
      events: [rawRpcEvent({ type: 'released', key: releasedKey, txHash: RELEASE_TX })],
    });
    expect(changedRelease).toBe(1);
    const paid = memoryStorage.getInvoiceById(released.id)!;
    expect(paid.status).toBe('PAID');
    expect(paid.releaseTxHash).toBe(RELEASE_TX);
    expect(paid.paymentTxHash).toBe(RELEASE_TX);

    const refunded = createEscrowInvoice('refunded-invoice');
    const refundedKey = configuredInvoiceKey(refunded.id);
    memoryStorage.updateInvoice(refunded.id, { status: 'ESCROWED', fundingTxHash: FUND_TX });
    const changedRefund = await processEscrowEvents(memoryStorage, {
      events: [rawRpcEvent({ type: 'refunded', key: refundedKey, txHash: REFUND_TX })],
    });
    expect(changedRefund).toBe(1);
    const refund = memoryStorage.getInvoiceById(refunded.id)!;
    expect(refund.status).toBe('REFUNDED');
    expect(refund.refundTxHash).toBe(REFUND_TX);
  });

  it('is idempotent when the same event is replayed', async () => {
    const invoice = createEscrowInvoice('escrow-invoice-idempotent');
    const key = configuredInvoiceKey(invoice.id);
    const response = { events: [rawRpcEvent({ type: 'funded', key, payer: PAYER })] };
    expect(await processEscrowEvents(memoryStorage, response)).toBe(1);
    expect(await processEscrowEvents(memoryStorage, response)).toBe(0);
    expect(memoryStorage.getInvoiceById(invoice.id)!.status).toBe('ESCROWED');
  });
});

describe('escrow transaction verification', () => {
  beforeEach(() => {
    memoryStorage.clear();
  });

  it('verifies a funding hash against invoice key, token and amount from RPC metadata', async () => {
    const invoice = createEscrowInvoice('verify-funding');
    const key = configuredInvoiceKey(invoice.id);
    const rpc = rpcTransaction([
      contractEvent({ type: 'funded', key, payer: PAYER }),
      tokenTransferEvent({ token: TOKEN, amount: 100_000_000n }),
    ]);
    await expect(verifyEscrowFunding(FUND_TX, invoice, rpc)).resolves.toEqual({ ok: true });
    const inspection = await inspectEscrowTransaction(FUND_TX, invoice, rpc);
    expect(inspection).toMatchObject({ ok: true, action: 'funded', payer: PAYER, token: TOKEN });
  });

  it('rejects a funding hash for another invoice key', async () => {
    const invoice = createEscrowInvoice('verify-wrong-key');
    const rpc = rpcTransaction([
      contractEvent({ type: 'funded', key: configuredInvoiceKey('other-invoice'), payer: PAYER }),
    ]);
    const result = await verifyEscrowFunding(FUND_TX, invoice, rpc);
    expect(result.ok).toBe(false);
  });

  it('rejects a funding hash with the wrong token or amount', async () => {
    const invoice = createEscrowInvoice('verify-wrong-token');
    const key = configuredInvoiceKey(invoice.id);
    const wrongToken = rpcTransaction([
      contractEvent({ type: 'funded', key, payer: PAYER }),
      tokenTransferEvent({ token: OTHER_TOKEN }),
    ]);
    expect((await verifyEscrowFunding(FUND_TX, invoice, wrongToken)).ok).toBe(false);

    const wrongAmount = rpcTransaction([
      contractEvent({
        type: 'funded',
        key,
        payer: PAYER,
        amount: 50_000_000n,
        funded: 50_000_000n,
      }),
      tokenTransferEvent({ token: TOKEN, amount: 50_000_000n }),
    ]);
    expect((await verifyEscrowFunding(FUND_TX, invoice, wrongAmount)).ok).toBe(false);
  });

  it('treats a partial funded event as not complete', async () => {
    const invoice = createEscrowInvoice('verify-partial');
    const key = configuredInvoiceKey(invoice.id);
    const partial = rpcTransaction([
      contractEvent({
        type: 'funded',
        key,
        payer: PAYER,
        amount: 40_000_000n,
        funded: 40_000_000n,
      }),
      tokenTransferEvent({ token: TOKEN, amount: 40_000_000n }),
    ]);
    await expect(verifyEscrowFunding(FUND_TX, invoice, partial)).resolves.toEqual({
      ok: false,
      error: 'Escrow funding is not complete yet',
    });
  });

  it('recognises release and refund transactions with the seller check', async () => {
    const invoice = createEscrowInvoice('verify-release-refund');
    const key = configuredInvoiceKey(invoice.id);
    memoryStorage.updateInvoice(invoice.id, { status: 'ESCROWED', fundingTxHash: FUND_TX });
    const released = await inspectEscrowTransaction(
      RELEASE_TX,
      invoice,
      rpcTransaction([contractEvent({ type: 'released', key, seller: SELLER })]),
    );
    expect(released).toMatchObject({ ok: true, action: 'released' });
    const refunded = await inspectEscrowTransaction(
      REFUND_TX,
      invoice,
      rpcTransaction([contractEvent({ type: 'refunded', key, seller: SELLER })]),
    );
    expect(refunded).toMatchObject({ ok: true, action: 'refunded' });

    const wrongSeller = await inspectEscrowTransaction(
      REFUND_TX,
      invoice,
      rpcTransaction([contractEvent({ type: 'refunded', key, seller: PAYER })]),
    );
    expect(wrongSeller.ok).toBe(false);
  });

  it('verifies a create hash against the seller session, contract, token and key', async () => {
    const invoice = createEscrowInvoice('verify-create');
    const key = configuredInvoiceKey(invoice.id);
    const rpc = rpcTransaction([
      contractEvent({
        type: 'created',
        key,
        seller: SELLER,
        token: TOKEN,
        releaseAfter: 1_900_000_000,
      }),
    ]);
    const ok = await inspectEscrowCreateTransaction(CREATE_TX, {
      invoice,
      seller: SELLER,
      contractId: CONTRACT,
      expectedToken: TOKEN,
    }, rpc);
    expect(ok).toMatchObject({
      ok: true,
      event: { type: 'created', seller: SELLER, token: TOKEN, releaseAfter: 1_900_000_000 },
    });

    for (const expectation of [
      { seller: PAYER, contractId: CONTRACT, expectedToken: TOKEN },
      { seller: SELLER, contractId: OTHER_TOKEN, expectedToken: TOKEN },
      { seller: SELLER, contractId: CONTRACT, expectedToken: OTHER_TOKEN },
      { seller: SELLER, contractId: CONTRACT, expectedToken: TOKEN, wrongInvoiceKey: true },
    ]) {
      const attempt = await inspectEscrowCreateTransaction(CREATE_TX, {
        invoice: expectation.wrongInvoiceKey ? { ...invoice, id: 'wrong-invoice' } : invoice,
        seller: expectation.seller,
        contractId: expectation.contractId,
        expectedToken: expectation.expectedToken,
      }, rpc);
      expect(attempt.ok).toBe(false);
    }
  });

  it('fails when RPC reports a failed transaction', async () => {
    const invoice = createEscrowInvoice('verify-failed');
    const rpc = { getTransaction: async () => ({ status: 'FAILED' }) };
    const result = await verifyEscrowFunding(FUND_TX, invoice, rpc);
    expect(result.ok).toBe(false);
  });
});

describe('escrow event poller', () => {
  beforeEach(() => {
    memoryStorage.clear();
  });

  it('starts from a recent ledger, processes events and resumes from the cursor', async () => {
    const invoice = createEscrowInvoice('poller-invoice');
    const key = configuredInvoiceKey(invoice.id);
    const calls: any[] = [];
    const firstEvent = rawRpcEvent({
      type: 'funded',
      key,
      payer: PAYER,
      pagingToken: 'token-1',
    });
    const releaseEvent = rawRpcEvent({
      type: 'released',
      key,
      txHash: RELEASE_TX,
      pagingToken: 'token-2',
    });
    const rpc = {
      getLatestLedger: async () => 1000,
      getEvents: async (params: any) => {
        calls.push(params);
        if (params.cursor === 'token-1') {
          return { events: [releaseEvent], cursor: 'token-2' };
        }
        return { events: [firstEvent], cursor: 'token-1' };
      },
    };
    const service = new EscrowIndexingService(rpc, memoryStorage);

    const first = await service.pollOnce(CONTRACT);
    expect(first.changed).toBe(1);
    expect(calls[0]).toMatchObject({ startLedger: 900, contractIds: [CONTRACT] });
    expect(memoryStorage.getInvoiceById(invoice.id)!.status).toBe('ESCROWED');

    const second = await service.pollOnce(CONTRACT);
    expect(second.changed).toBe(1);
    expect(calls.some((call) => call.cursor === 'token-1')).toBe(true);
    expect(memoryStorage.getInvoiceById(invoice.id)!.status).toBe('PAID');
  });
});
