import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sellerAuthorization } from './seller-session-fixture';
import { configuredInvoiceKey } from '../src/utils/invoice-key';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const CONTRACT = 'CDLDVFKHEZ2RVB3NG4UQA4VPD3TSHV6XMHXMHP2BSGCJ2IIWVTOHGDSG';
const TOKEN = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M';
const TX = 'ab'.repeat(32);

const mocks = vi.hoisted(() => ({
  inspectCreate: vi.fn(),
  inspectTx: vi.fn(),
  contract: vi.fn(),
  token: vi.fn(),
}));

vi.mock('../src/utils/escrow-rpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/escrow-rpc')>();
  return {
    ...actual,
    configuredEscrowContractId: () => mocks.contract(),
    configuredEscrowTokenContract: (...args: unknown[]) => mocks.token(...args),
    inspectEscrowCreateTransaction: (...args: unknown[]) => mocks.inspectCreate(...args),
    inspectEscrowTransaction: (...args: unknown[]) => mocks.inspectTx(...args),
  };
});

const { default: app } = await import('../src/app');
const { default: storage } = await import('../src/storage/memory-storage');

function seedEscrow(status: 'PENDING' | 'ESCROWED' = 'PENDING') {
  const invoice = storage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 10,
    assetCode: 'USDC',
    memo: `ESCROW-ROUTE-${Date.now()}-${Math.random()}`,
    settlement: 'escrow',
    escrowContractId: CONTRACT,
    tokenContractAddress: TOKEN,
    escrowInvoiceKey: 'cd'.repeat(32),
    holdSecs: 3600,
  });
  if (status === 'ESCROWED') {
    storage.updateInvoice(invoice.id, { status: 'ESCROWED', fundingTxHash: '11'.repeat(32) });
  }
  return storage.getInvoiceById(invoice.id)!;
}

const auth = () => ({ Authorization: sellerAuthorization(SELLER) });

beforeEach(() => {
  storage.clear();
  mocks.inspectCreate.mockReset();
  mocks.inspectTx.mockReset();
  mocks.contract.mockReset().mockReturnValue(CONTRACT);
  mocks.token.mockReset().mockReturnValue(TOKEN);
});

const HOSTILE_CONTRACT = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM';

describe('escrow invoice creation', () => {
  const create = (body: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/invoices')
      .set(auth())
      .send({ amount: 10, assetCode: 'XLM', sellerPublicKey: SELLER, settlement: 'escrow', ...body });

  it('takes the escrow and token contracts from server configuration, never from the request', async () => {
    const response = await create({
      escrowContractId: HOSTILE_CONTRACT,
      tokenContractAddress: HOSTILE_CONTRACT,
      escrowInvoiceKey: 'ef'.repeat(32),
      escrowCreateTxHash: TX,
    });

    expect(response.status).toBe(201);
    const stored = storage.getInvoiceById(response.body.data.invoice.id)!;
    expect(stored.settlement).toBe('escrow');
    expect(stored.escrowContractId).toBe(CONTRACT);
    expect(stored.tokenContractAddress).toBe(TOKEN);
    expect(stored.escrowInvoiceKey).toBe(configuredInvoiceKey(stored.id));
    expect(stored.escrowCreateTxHash).toBeUndefined();
    expect(mocks.token).toHaveBeenCalledWith('XLM');
  });

  it('refuses an escrow invoice when no token contract is configured for the asset', async () => {
    mocks.token.mockReturnValue(undefined);
    const response = await create({ tokenContractAddress: HOSTILE_CONTRACT });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('ESCROW_ASSET_NOT_SUPPORTED');
    expect(storage.getAllInvoices()).toHaveLength(0);
  });

  it('refuses an escrow invoice when no escrow contract is configured', async () => {
    mocks.contract.mockReturnValue(undefined);
    const response = await create({ escrowContractId: HOSTILE_CONTRACT });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('ESCROW_NOT_CONFIGURED');
    expect(storage.getAllInvoices()).toHaveLength(0);
  });

  it('refuses escrow rows in a batch', async () => {
    const response = await request(app)
      .post('/api/invoices/batch')
      .set(auth())
      .send({
        invoices: [
          { amount: 10, assetCode: 'XLM', settlement: 'escrow', tokenContractAddress: HOSTILE_CONTRACT },
        ],
      });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(storage.getAllInvoices()).toHaveLength(0);
  });
});

describe('escrow routes', () => {
  it('confirms a create call from the session, config and RPC check, not the body', async () => {
    const invoice = seedEscrow();
    mocks.inspectCreate.mockResolvedValue({
      ok: true,
      event: {
        type: 'created',
        invoiceKey: 'derived',
        txHash: TX,
        contractId: CONTRACT,
        token: TOKEN,
        seller: SELLER,
        amount: 100_000_000n,
        releaseAfter: 1_900_000_000,
      },
    });

    const response = await request(app)
      .post(`/api/invoices/${invoice.id}/escrow/confirm`)
      .set(auth())
      .send({
        txHash: TX,
        escrowContractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
        tokenContractAddress: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
        escrowInvoiceKey: 'ef'.repeat(32),
      });

    expect(response.status).toBe(200);
    expect(mocks.inspectCreate).toHaveBeenCalledWith(
      TX,
      expect.objectContaining({
        seller: SELLER,
        contractId: CONTRACT,
        expectedToken: TOKEN,
        invoice: expect.objectContaining({ id: invoice.id }),
      }),
    );
    const stored = storage.getInvoiceById(invoice.id)!;
    expect(stored.escrowCreateTxHash).toBe(TX);
    expect(stored.settlement).toBe('escrow');
    expect(stored.holdSecs).toBe(3600);
    expect(stored.escrowInvoiceKey).not.toBe('ef'.repeat(32));
    expect(stored.releaseAfter).toBe(1_900_000_000);
  });

  it('refuses to confirm when no token contract is configured for the asset', async () => {
    const invoice = seedEscrow();
    mocks.token.mockReturnValue(undefined);
    mocks.inspectCreate.mockResolvedValue({
      ok: true,
      event: { type: 'created', invoiceKey: 'derived', txHash: TX, contractId: CONTRACT, token: HOSTILE_CONTRACT, seller: SELLER },
    });

    const response = await request(app)
      .post(`/api/invoices/${invoice.id}/escrow/confirm`)
      .set(auth())
      .send({ txHash: TX });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('ESCROW_NOT_CONFIGURED');
    expect(mocks.inspectCreate).not.toHaveBeenCalled();
    expect(storage.getInvoiceById(invoice.id)!.escrowCreateTxHash).toBeUndefined();
  });

  it('records the configured token, not the token named by the create event', async () => {
    const invoice = seedEscrow();
    mocks.inspectCreate.mockResolvedValue({
      ok: true,
      event: { type: 'created', invoiceKey: 'derived', txHash: TX, contractId: CONTRACT, token: HOSTILE_CONTRACT, seller: SELLER },
    });

    const response = await request(app)
      .post(`/api/invoices/${invoice.id}/escrow/confirm`)
      .set(auth())
      .send({ txHash: TX });

    expect(response.status).toBe(200);
    expect(storage.getInvoiceById(invoice.id)!.tokenContractAddress).toBe(TOKEN);
  });

  it('does not record a create hash when the RPC event does not match', async () => {
    const invoice = seedEscrow();
    mocks.inspectCreate.mockResolvedValue({
      ok: false,
      error: 'Escrow create seller does not match the seller session',
    });

    const response = await request(app)
      .post(`/api/invoices/${invoice.id}/escrow/confirm`)
      .set(auth())
      .send({ txHash: TX });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('ESCROW_CREATE_MISMATCH');
    expect(storage.getInvoiceById(invoice.id)!.escrowCreateTxHash).toBeUndefined();
  });

  it('refunds a funded escrow invoice from the owner session after an RPC refund check', async () => {
    const invoice = seedEscrow('ESCROWED');
    mocks.inspectTx.mockResolvedValue({
      ok: true,
      action: 'refunded',
      event: {
        type: 'refunded',
        invoiceKey: 'derived',
        txHash: TX,
        seller: SELLER,
        amount: 100_000_000n,
        ledger: 55,
        closedAt: new Date(),
      },
    });

    const response = await request(app)
      .post(`/api/invoices/${invoice.id}/refund`)
      .set(auth())
      .send({ refundTxHash: TX });

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ status: 'REFUNDED', refundTxHash: TX, refundLedger: 55 });
    expect(storage.getInvoiceById(invoice.id)!.status).toBe('REFUNDED');
  });

  it('rejects an escrow refund transaction without a matching refund event', async () => {
    const invoice = seedEscrow('ESCROWED');
    mocks.inspectTx.mockResolvedValue({
      ok: true,
      action: 'released',
      event: { type: 'released', invoiceKey: 'derived', txHash: TX, seller: SELLER },
    });

    const response = await request(app)
      .post(`/api/invoices/${invoice.id}/refund`)
      .set(auth())
      .send({ refundTxHash: TX });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('REFUND_MISMATCH');
    expect(storage.getInvoiceById(invoice.id)!.status).toBe('ESCROWED');
  });

  it('refuses to refund an unconfirmed escrow invoice', async () => {
    const invoice = seedEscrow('PENDING');
    const response = await request(app)
      .post(`/api/invoices/${invoice.id}/refund`)
      .set(auth())
      .send({ refundTxHash: TX });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVOICE_NOT_ESCROWED');
    expect(mocks.inspectTx).not.toHaveBeenCalled();
  });
});
