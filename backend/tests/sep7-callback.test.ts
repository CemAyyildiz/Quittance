/**
 * sep7-callback.test.ts (issue #1247)
 *
 * POST /api/sep7/callback/:invoiceId receives a wallet-signed SEP-7 tx
 * envelope. Covered here: accept and settle, reject mismatched/invalid
 * envelopes (including a fee bump), idempotent replay per transaction hash,
 * and the per-invoice rate limit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'http';
import * as Stellar from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE, server as horizon } from '../src/config/stellar';
import { resetConfigForTests, setConfigForTests } from '../src/config/env';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';

const payer = Stellar.Keypair.random();
const seller = Stellar.Keypair.random();
const other = Stellar.Keypair.random();

const { default: app } = await import('../src/server-mvp');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

let server: Server;
let baseUrl: string;
let memoCounter = 0;

function seedInvoice(overrides: Record<string, unknown> = {}) {
  memoCounter += 1;
  return memoryStorage.createInvoice({
    sellerPublicKey: seller.publicKey(),
    amount: 1.5,
    assetCode: 'XLM',
    memo: `SEP7-${memoCounter}`,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    ...overrides,
  } as any);
}

interface BuildOptions {
  memo?: string;
  destination?: string;
  amount?: string;
  asset?: Stellar.Asset;
  expiresAt?: Date;
  signer?: Stellar.Keypair;
  extraOperation?: boolean;
  feeBump?: boolean;
}

function signedEnvelope(invoice: any, options: BuildOptions = {}): Stellar.Transaction {
  const expiry = Math.floor((options.expiresAt ?? invoice.expiresAt).getTime() / 1000);
  const account = new Stellar.Account(payer.publicKey(), '41');
  const builder = new Stellar.TransactionBuilder(account, {
    fee: Stellar.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
    timebounds: { minTime: 0, maxTime: expiry },
  })
    .addOperation(
      Stellar.Operation.payment({
        destination: options.destination ?? invoice.sellerPublicKey,
        asset: options.asset ?? Stellar.Asset.native(),
        amount: options.amount ?? '1.5',
      }),
    )
    .addMemo(Stellar.Memo.text(options.memo ?? invoice.memo));
  if (options.extraOperation) {
    builder.addOperation(
      Stellar.Operation.payment({
        destination: other.publicKey(),
        asset: Stellar.Asset.native(),
        amount: '0.0000001',
      }),
    );
  }
  const tx = builder.build();
  tx.sign(options.signer ?? payer);
  return tx;
}

function feeBumpEnvelope(invoice: any): Stellar.FeeBumpTransaction {
  const inner = signedEnvelope(invoice);
  const bump = Stellar.TransactionBuilder.buildFeeBumpTransaction(
    other.publicKey(),
    Stellar.BASE_FEE,
    inner,
    NETWORK_PASSPHRASE,
  );
  bump.sign(other);
  return bump;
}

async function postCallback(
  invoiceId: string,
  options: {
    body?: Record<string, unknown>;
    form?: Record<string, string>;
  } = {},
) {
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;
  if (options.form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(options.form).toString();
  } else if (options.body) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}/api/sep7/callback/${invoiceId}`, {
    method: 'POST',
    headers,
    body,
  });
  return { status: response.status, body: (await response.json()) as any };
}

beforeEach(async () => {
  memoryStorage.clear();
  memoCounter = 0;
  clearRateLimitStore();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  resetConfigForTests();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('POST /api/sep7/callback/:invoiceId', () => {
  it('accepts a wallet-signed envelope, submits it through Horizon and settles the invoice', async () => {
    const invoice = seedInvoice();
    const tx = signedEnvelope(invoice);
    const txHash = tx.hash().toString('hex');
    const submit = vi.spyOn(horizon, 'submitTransaction').mockResolvedValue({
      hash: txHash,
      ledger: 98765,
    } as any);

    const { status, body } = await postCallback(invoice.id, { form: { xdr: tx.toXDR() } });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      message: 'Payment settled on Stellar',
      txHash,
      replayed: false,
    });
    expect(body.data.status).toBe('PAID');
    expect(body.data.paymentTxHash).toBe(txHash);
    expect(body.data.payerPublicKey).toBe(payer.publicKey());
    expect(submit).toHaveBeenCalledTimes(1);

    const stored = memoryStorage.getInvoiceById(invoice.id);
    expect(stored?.status).toBe('PAID');
  });

  it('accepts the signed_envelope_xdr field in a JSON body', async () => {
    const invoice = seedInvoice();
    const tx = signedEnvelope(invoice);
    const submit = vi.spyOn(horizon, 'submitTransaction').mockResolvedValue({
      hash: tx.hash().toString('hex'),
      ledger: 98766,
    } as any);

    const { status, body } = await postCallback(invoice.id, {
      body: { signed_envelope_xdr: tx.toXDR() },
    });
    expect(status).toBe(200);
    expect(body.data.status).toBe('PAID');
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('rejects a payment that does not match the invoice and does not submit it', async () => {
    const invoice = seedInvoice();
    const submit = vi.spyOn(horizon, 'submitTransaction').mockResolvedValue({ ledger: 1 } as any);

    const wrongMemo = signedEnvelope(invoice, { memo: 'OTHER-MEMO' });
    const memoResult = await postCallback(invoice.id, { body: { xdr: wrongMemo.toXDR() } });
    expect(memoResult.status).toBe(400);
    expect(memoResult.body.code).toBe('MEMO_MISMATCH');

    const wrongAmount = signedEnvelope(invoice, { amount: '1' });
    const amountResult = await postCallback(invoice.id, { body: { xdr: wrongAmount.toXDR() } });
    expect(amountResult.status).toBe(400);
    expect(amountResult.body.code).toBe('AMOUNT_MISMATCH');

    const wrongDestination = signedEnvelope(invoice, { destination: other.publicKey() });
    const destinationResult = await postCallback(invoice.id, { body: { xdr: wrongDestination.toXDR() } });
    expect(destinationResult.status).toBe(400);
    expect(destinationResult.body.code).toBe('DESTINATION_MISMATCH');

    const wrongAsset = signedEnvelope(invoice, {
      asset: new Stellar.Asset('USDC', Stellar.Keypair.random().publicKey()),
    });
    const assetResult = await postCallback(invoice.id, { body: { xdr: wrongAsset.toXDR() } });
    expect(assetResult.status).toBe(400);
    expect(assetResult.body.code).toBe('ASSET_MISMATCH');

    const twoOps = signedEnvelope(invoice, { extraOperation: true });
    const opsResult = await postCallback(invoice.id, { body: { xdr: twoOps.toXDR() } });
    expect(opsResult.status).toBe(400);
    expect(opsResult.body.code).toBe('INVALID_ENVELOPE');

    expect(submit).not.toHaveBeenCalled();
    expect(memoryStorage.getInvoiceById(invoice.id)?.status).toBe('PENDING');
  });

  it('rejects a fee-bump envelope, an unsigned envelope and an expired invoice', async () => {
    const invoice = seedInvoice();
    const submit = vi.spyOn(horizon, 'submitTransaction').mockResolvedValue({ ledger: 1 } as any);

    const bump = feeBumpEnvelope(invoice);
    const bumpResult = await postCallback(invoice.id, { body: { xdr: bump.toXDR() } });
    expect(bumpResult.status).toBe(400);
    expect(bumpResult.body.code).toBe('INVALID_FEE_BUMP');

    const unsignedTx = new Stellar.TransactionBuilder(
      new Stellar.Account(payer.publicKey(), '41'),
      {
        fee: Stellar.BASE_FEE,
        networkPassphrase: NETWORK_PASSPHRASE,
        timebounds: { minTime: 0, maxTime: Math.floor(invoice.expiresAt.getTime() / 1000) },
      },
    )
      .addOperation(
        Stellar.Operation.payment({
          destination: invoice.sellerPublicKey,
          asset: Stellar.Asset.native(),
          amount: '1.5',
        }),
      )
      .addMemo(Stellar.Memo.text(invoice.memo))
      .build();
    const unsignedResult = await postCallback(invoice.id, { body: { xdr: unsignedTx.toXDR() } });
    expect(unsignedResult.status).toBe(400);
    expect(unsignedResult.body.code).toBe('INVALID_SIGNATURE');

    const expired = seedInvoice({ expiresAt: new Date(Date.now() - 60_000) });
    const expiredTx = signedEnvelope(expired);
    const expiredResult = await postCallback(expired.id, { body: { xdr: expiredTx.toXDR() } });
    expect(expiredResult.status).toBe(400);
    expect(expiredResult.body.code).toBe('INVOICE_EXPIRED');

    expect(submit).not.toHaveBeenCalled();
  });

  it('is idempotent per transaction hash', async () => {
    const invoice = seedInvoice();
    const tx = signedEnvelope(invoice);
    const txHash = tx.hash().toString('hex');
    const submit = vi.spyOn(horizon, 'submitTransaction').mockResolvedValue({
      hash: txHash,
      ledger: 555,
    } as any);

    const first = await postCallback(invoice.id, { body: { xdr: tx.toXDR() } });
    const second = await postCallback(invoice.id, { body: { xdr: tx.toXDR() } });

    expect(first.status).toBe(200);
    expect(first.body.replayed).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.replayed).toBe(true);
    expect(second.body.data.status).toBe('PAID');
    expect(submit).toHaveBeenCalledTimes(1);
    expect(memoryStorage.getInvoiceById(invoice.id)?.payments).toHaveLength(1);

    const otherInvoice = seedInvoice({ memo: invoice.memo, amount: 1.5 });
    const reused = await postCallback(otherInvoice.id, { body: { xdr: tx.toXDR() } });
    expect(reused.status).toBe(400);
    expect(reused.body.code).toBe('TX_HASH_ALREADY_USED');
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('rate-limits callback requests per invoice', async () => {
    setConfigForTests({
      SELLER_RATE_LIMIT_ENABLED: 'true',
      SELLER_RATE_LIMIT_MAX: '2',
      SELLER_RATE_LIMIT_WINDOW_MS: '60000',
    });
    clearRateLimitStore();
    const invoice = seedInvoice();

    const first = await postCallback(invoice.id, { body: { xdr: 'not-xdr' } });
    const second = await postCallback(invoice.id, { body: { xdr: 'not-xdr' } });
    const third = await postCallback(invoice.id, { body: { xdr: 'not-xdr' } });

    expect(first.status).toBe(400);
    expect(second.status).toBe(400);
    expect(third.status).toBe(429);
  });
});
