import * as StellarSdk from '@stellar/stellar-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { NETWORK_PASSPHRASE, STELLAR_HORIZON_URL } from '../../src/config/stellar';
import { runMvpPaymentMonitorPass } from '../../src/services/mvp-payment-monitor';
import invoiceService from '../../src/services/invoice-memory.service';
import stellarService from '../../src/services/stellar.service';
import { sellerHeaders } from '../seller-session-fixture';
import { getRefundReference } from '../../src/utils/refund-reference';

const horizon = new StellarSdk.Horizon.Server(STELLAR_HORIZON_URL, { allowHttp: true });
const passphrase = NETWORK_PASSPHRASE;
const friendbotUrl = process.env.STELLAR_FRIENDBOT_URL || `${STELLAR_HORIZON_URL.replace(/\/$/, '')}/friendbot`;
const fixturePath = resolve(process.cwd(), 'tests/fixtures/stellar-horizon-recordings.json');
const { default: app } = await import('../../src/server-mvp');
const { default: storage } = await import('../../src/storage/memory-storage');
const recordedHorizonTransactions = new Map<string, { transaction: any; operations: any[] }>();
const capturedHorizonScenarios = new Map<string, { transaction: any; operations: any }>();

let server: Server;
let apiUrl: string;

async function fundAccount(keypair: StellarSdk.Keypair): Promise<void> {
  const deadline = Date.now() + 60_000;
  let funded = false;
  let lastError = 'Friendbot did not respond';
  while (Date.now() < deadline) {
    try {
      await horizon.loadAccount(keypair.publicKey());
      return;
    } catch (error: any) {
      lastError = error.message;
    }

    if (funded) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    } else {
      const response = await fetch(`${friendbotUrl}?addr=${encodeURIComponent(keypair.publicKey())}`);
      if (response.ok) {
        funded = true;
      } else {
        lastError = `HTTP ${response.status}: ${await response.text()}`;
        if (response.status < 500) break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Friendbot could not fund ${keypair.publicKey()} within 60000ms: ${lastError}`);
}

async function retry<T>(action: () => Promise<T>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      return await action();
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw lastError ?? new Error(`Operation did not succeed within ${timeoutMs}ms`);
}

async function waitForTransaction(hash: string): Promise<void> {
  const indexed = await retry(async () => {
    const [transaction, operations] = await Promise.all([
      horizon.transactions().transaction(hash).call(),
      horizon.operations().forTransaction(hash).call(),
    ]);
    if (!Number(transaction.ledger_sequence ?? transaction.ledger_attr ?? transaction.ledger) || operations.records.length === 0) {
      throw new Error(`Horizon has not indexed transaction ${hash}`);
    }
    return { transaction, operations: operations.records };
  }, 60_000);
  recordedHorizonTransactions.set(hash, indexed);
}

function horizonShape(value: any): any {
  if (Array.isArray(value)) return value.length ? [horizonShape(value[0])] : [];
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, horizonShape(value[key])]),
    );
  }
  return typeof value;
}

async function captureHorizonScenario(name: string, hash: string): Promise<void> {
  const baseUrl = STELLAR_HORIZON_URL.replace(/\/$/, '');
  const [transactionResponse, operationsResponse] = await Promise.all([
    fetch(`${baseUrl}/transactions/${hash}`),
    fetch(`${baseUrl}/transactions/${hash}/operations?limit=200`),
  ]);
  if (!transactionResponse.ok || !operationsResponse.ok) {
    throw new Error(`Could not record Horizon scenario ${name} (${transactionResponse.status}/${operationsResponse.status})`);
  }
  capturedHorizonScenarios.set(name, {
    transaction: await transactionResponse.json(),
    operations: await operationsResponse.json(),
  });
}

async function submitTransaction(
  source: StellarSdk.Keypair,
  operations: StellarSdk.xdr.Operation[],
  memo: string,
): Promise<string> {
  const account = await horizon.loadAccount(source.publicKey());
  const builder = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: passphrase,
  });
  for (const operation of operations) builder.addOperation(operation);
  const transaction = builder
    .addMemo(StellarSdk.Memo.text(memo))
    .setTimeout(180)
    .build();
  transaction.sign(source);
  const hash = (await horizon.submitTransaction(transaction)).hash;
  await waitForTransaction(hash);
  return hash;
}

async function submitPayment(
  source: StellarSdk.Keypair,
  destination: string,
  amount: string,
  memo: string,
  asset: StellarSdk.Asset = StellarSdk.Asset.native(),
): Promise<string> {
  return submitTransaction(source, [
    StellarSdk.Operation.payment({ destination, amount, asset }),
  ], memo);
}

async function createInvoice(
  sellerPublicKey: string,
  amount: number,
  options: { assetCode?: string; assetIssuer?: string; expiresAt?: Date } = {},
): Promise<any> {
  const response = await fetch(`${apiUrl}/api/invoices`, {
    method: 'POST',
    // A muxed seller signs in as its base account.
    headers: sellerHeaders(sellerPublicKey, true),
    body: JSON.stringify({
      sellerPublicKey,
      amount,
      assetCode: options.assetCode ?? 'XLM',
      ...(options.assetIssuer ? { assetIssuer: options.assetIssuer } : {}),
      ...(options.expiresAt ? { expiresAt: options.expiresAt.toISOString() } : {}),
    }),
  });
  const body = await response.json() as any;
  expect(response.status, JSON.stringify(body)).toBe(201);
  return body.data.invoice;
}

async function verify(invoiceId: string, txHash: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${apiUrl}/api/invoices/${invoiceId}/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ txHash }),
  });
  return { status: response.status, body: await response.json() as any };
}

async function fundFreshAccounts(count: number): Promise<StellarSdk.Keypair[]> {
  const accounts = Array.from({ length: count }, () => StellarSdk.Keypair.random());
  for (const account of accounts) await fundAccount(account);
  return accounts;
}

async function trustAsset(account: StellarSdk.Keypair, asset: StellarSdk.Asset): Promise<void> {
  await submitTransaction(account, [
    StellarSdk.Operation.changeTrust({ asset, limit: '1000000' }),
  ], 'trust asset');
}

async function issueAsset(
  issuer: StellarSdk.Keypair,
  holders: StellarSdk.Keypair[],
  code: string,
  amount = '1000',
): Promise<StellarSdk.Asset> {
  const asset = new StellarSdk.Asset(code, issuer.publicKey());
  for (const holder of holders) await trustAsset(holder, asset);
  for (const holder of holders) {
    await submitPayment(issuer, holder.publicKey(), amount, 'asset issue', asset);
  }
  return asset;
}

async function latestLedgerClosedAt(): Promise<number> {
  const response = await fetch(`${STELLAR_HORIZON_URL.replace(/\/$/, '')}/ledgers?order=desc&limit=1`);
  if (!response.ok) throw new Error(`Could not read the latest ledger: HTTP ${response.status}`);
  const payload = await response.json() as any;
  const closedAt = Date.parse(payload._embedded.records[0].closed_at);
  if (!Number.isFinite(closedAt)) throw new Error('Latest Horizon ledger has no close time');
  return closedAt;
}

async function waitForLedgerAfter(timestamp: number, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await latestLedgerClosedAt() > timestamp) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`No Stellar ledger closed after ${new Date(timestamp).toISOString()} within ${timeoutMs}ms`);
}

beforeAll(async () => {
  if (passphrase !== 'Standalone Network ; February 2017') {
    throw new Error(`Unexpected Quickstart network passphrase: ${passphrase}`);
  }
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  const address = server.address();
  apiUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

beforeEach(() => storage.clear());

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (capturedHorizonScenarios.size === 0) return;
  if (process.env.STELLAR_RECORD_HORIZON_FIXTURES === 'true') {
    let existingFixtures = {};
    try {
      existingFixtures = JSON.parse(await readFile(fixturePath, 'utf8'));
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error;
    }
    const fixtures = {
      ...existingFixtures,
      ...Object.fromEntries(
        [...capturedHorizonScenarios.entries()].map(([name, response]) => [
          name,
          { ...response, shape: horizonShape(response) },
        ]),
      ),
    };
    await mkdir(resolve(process.cwd(), 'tests/fixtures'), { recursive: true });
    await writeFile(fixturePath, `${JSON.stringify(fixtures, null, 2)}\n`);
    return;
  }

  const fixtures = JSON.parse(await readFile(fixturePath, 'utf8'));
  for (const [name, response] of capturedHorizonScenarios) {
    expect(fixtures[name]?.shape, `Missing recorded Horizon fixture for ${name}`).toEqual(horizonShape(response));
  }
});

describe('MVP invoice integration against Stellar Quickstart Horizon', () => {
  it('creates, funds, and verifies a native XLM invoice using a real Horizon transaction', async () => {
    const [seller, payer] = await fundFreshAccounts(2);
    const invoice = await createInvoice(seller.publicKey(), 12.5);
    const txHash = await submitPayment(payer, seller.publicKey(), '12.5', invoice.memo);
    await captureHorizonScenario('native-payment', txHash);

    const result = await verify(invoice.id, txHash);
    const stored = storage.getInvoiceById(invoice.id);
    const { transaction, operations } = recordedHorizonTransactions.get(txHash)!;

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.data).toMatchObject({ status: 'PAID', paymentTxHash: txHash, receivedAmount: '12.5' });
    expect(stored).toMatchObject({ status: 'PAID', paymentTxHash: txHash, payerPublicKey: payer.publicKey() });
    expect(transaction).toMatchObject({ successful: true, memo: invoice.memo, memo_type: 'text' });
    expect(operations[0]).toMatchObject({ type: 'payment', to: seller.publicKey(), amount: '12.5000000', asset_type: 'native' });
  });

  it('issues a credit asset on-chain and verifies the invoice against its exact issuer', async () => {
    const [seller, payer, issuer] = await fundFreshAccounts(3);
    const asset = await issueAsset(issuer, [seller, payer], 'QUSD');
    const invoice = await createInvoice(seller.publicKey(), 8, {
      assetCode: asset.getCode(),
      assetIssuer: issuer.publicKey(),
    });
    const txHash = await submitPayment(payer, seller.publicKey(), '8', invoice.memo, asset);
    await captureHorizonScenario('credit-asset-payment', txHash);

    const result = await verify(invoice.id, txHash);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.data).toMatchObject({
      status: 'PAID',
      assetCode: 'QUSD',
      assetIssuer: issuer.publicKey(),
      paymentTxHash: txHash,
    });
    expect(storage.getInvoiceById(invoice.id)?.paymentTxHash).toBe(txHash);
  });

  it('settles an invoice with two real partial payments', async () => {
    const [seller, payer] = await fundFreshAccounts(2);
    const invoice = await createInvoice(seller.publicKey(), 10);
    const firstHash = await submitPayment(payer, seller.publicKey(), '4', invoice.memo);
    await captureHorizonScenario('partial-payment-first', firstHash);
    const first = await verify(invoice.id, firstHash);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ status: 'PENDING', receivedAmount: '4', remainingAmount: '6' });
    expect(storage.getInvoiceById(invoice.id)?.payments).toHaveLength(1);

    const secondHash = await submitPayment(payer, seller.publicKey(), '6', invoice.memo);
    await captureHorizonScenario('partial-payment-second', secondHash);
    const second = await verify(invoice.id, secondHash);
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({
      status: 'PAID',
      receivedAmount: '10',
      remainingAmount: '0',
      paymentTxHash: secondHash,
    });
    expect(storage.getInvoiceById(invoice.id)?.payments).toHaveLength(2);
  });

  it('verifies a payment inside a valid fee-bump transaction', async () => {
    const [seller, payer, feePayer] = await fundFreshAccounts(3);
    const invoice = await createInvoice(seller.publicKey(), 3);
    const innerAccount = await horizon.loadAccount(payer.publicKey());
    const inner = new StellarSdk.TransactionBuilder(innerAccount, {
      fee: StellarSdk.BASE_FEE,
      networkPassphrase: passphrase,
    })
      .addOperation(StellarSdk.Operation.payment({
        destination: seller.publicKey(),
        asset: StellarSdk.Asset.native(),
        amount: '3',
      }))
      .addMemo(StellarSdk.Memo.text(invoice.memo))
      .setTimeout(180)
      .build();
    inner.sign(payer);
    const feeBump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
      feePayer.publicKey(),
      StellarSdk.BASE_FEE,
      inner,
      passphrase,
    );
    feeBump.sign(feePayer);
    const txHash = (await horizon.submitTransaction(feeBump)).hash;
    await waitForTransaction(txHash);
    await captureHorizonScenario('fee-bump-payment', txHash);

    const result = await verify(invoice.id, txHash);
    const actual = recordedHorizonTransactions.get(txHash)!;
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.data).toMatchObject({ status: 'PAID', paymentTxHash: txHash, payerPublicKey: payer.publicKey() });
    expect(actual.transaction.fee_account).toBe(feePayer.publicKey());
    expect(actual.operations[0]).toMatchObject({ type: 'payment', amount: '3.0000000' });
  });

  it('pays an invoice addressed to a muxed seller address', async () => {
    const [seller, payer] = await fundFreshAccounts(2);
    const muxedSeller = StellarSdk.encodeMuxedAccountToAddress(
      StellarSdk.encodeMuxedAccount(seller.publicKey(), '127'),
    );
    const invoice = await createInvoice(muxedSeller, 2);
    const txHash = await submitPayment(payer, muxedSeller, '2', invoice.memo);
    await captureHorizonScenario('muxed-payment', txHash);

    const result = await verify(invoice.id, txHash);
    const tx = recordedHorizonTransactions.get(txHash)!;
    expect(result.status).toBe(200);
    expect(result.body.data).toMatchObject({
      status: 'PAID',
      sellerPublicKey: seller.publicKey(),
      sellerMuxedAddress: muxedSeller,
      paymentTxHash: txHash,
    });
    expect(tx.operations[0]).toMatchObject({ to: seller.publicKey(), to_muxed: muxedSeller, to_muxed_id: '127' });
  });

  it('rejects a wrong memo and leaves the invoice pending', async () => {
    const [seller, payer] = await fundFreshAccounts(2);
    const invoice = await createInvoice(seller.publicKey(), 2);
    const txHash = await submitPayment(payer, seller.publicKey(), '2', 'not-the-invoice-memo');
    await captureHorizonScenario('wrong-memo-payment', txHash);

    const result = await verify(invoice.id, txHash);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('MEMO_MISMATCH');
    expect(storage.getInvoiceById(invoice.id)?.status).toBe('PENDING');
  });

  it('rejects an incorrect asset and an otherwise-matching asset from the wrong issuer', async () => {
    const [seller, payer, expectedIssuer, otherIssuer] = await fundFreshAccounts(4);
    const expectedAsset = await issueAsset(expectedIssuer, [seller], 'QUST');
    const wrongIssuerAsset = await issueAsset(otherIssuer, [seller, payer], 'QUST');

    const nativeInvoice = await createInvoice(seller.publicKey(), 2);
    const wrongAssetHash = await submitPayment(payer, seller.publicKey(), '2', nativeInvoice.memo, wrongIssuerAsset);
    await captureHorizonScenario('wrong-asset-payment', wrongAssetHash);
    const nativeAsWrongAsset = await verify(nativeInvoice.id, wrongAssetHash);
    expect(nativeAsWrongAsset.body.code).toBe('ASSET_MISMATCH');
    expect(storage.getInvoiceById(nativeInvoice.id)?.status).toBe('PENDING');

    const creditInvoice = await createInvoice(seller.publicKey(), 2, {
      assetCode: expectedAsset.getCode(),
      assetIssuer: expectedIssuer.publicKey(),
    });
    const wrongIssuerHash = await submitPayment(payer, seller.publicKey(), '2', creditInvoice.memo, wrongIssuerAsset);
    await captureHorizonScenario('wrong-issuer-payment', wrongIssuerHash);
    const wrongIssuerResult = await verify(creditInvoice.id, wrongIssuerHash);
    expect(wrongIssuerResult.body.code).toBe('ASSET_MISMATCH');
    expect(storage.getInvoiceById(creditInvoice.id)?.status).toBe('PENDING');
  });

  it('rejects a seller paying their own invoice', async () => {
    const [seller] = await fundFreshAccounts(1);
    const invoice = await createInvoice(seller.publicKey(), 1);
    const txHash = await submitPayment(seller, seller.publicKey(), '1', invoice.memo);
    await captureHorizonScenario('self-payment', txHash);

    const result = await verify(invoice.id, txHash);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('SELF_PAYMENT');
    expect(storage.getInvoiceById(invoice.id)?.status).toBe('PENDING');
  });

  it('rejects a payment after expiry using ledger close time rather than a fixed sleep', async () => {
    const [seller, payer] = await fundFreshAccounts(2);
    const closedAt = await latestLedgerClosedAt();
    const expiresAt = new Date(Math.max(Date.now(), closedAt) + 10_000);
    const invoice = await createInvoice(seller.publicKey(), 1, { expiresAt });
    await waitForLedgerAfter(expiresAt.getTime());

    const txHash = await submitPayment(payer, seller.publicKey(), '1', invoice.memo);
    await captureHorizonScenario('post-expiry-payment', txHash);
    const result = await verify(invoice.id, txHash);
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('INVOICE_EXPIRED');
    expect(storage.getInvoiceById(invoice.id)?.status).toBe('EXPIRED');
  });

  it('does not allow a confirmed transaction hash to settle a second invoice', async () => {
    const [seller, payer] = await fundFreshAccounts(2);
    const firstInvoice = await createInvoice(seller.publicKey(), 1);
    const secondInvoice = await createInvoice(seller.publicKey(), 1);
    const txHash = await submitPayment(payer, seller.publicKey(), '1', firstInvoice.memo);
    await captureHorizonScenario('hash-reuse-payment', txHash);

    expect((await verify(firstInvoice.id, txHash)).status).toBe(200);
    const replay = await verify(secondInvoice.id, txHash);
    expect(replay.status).toBe(400);
    expect(replay.body.code).toBe('TX_HASH_ALREADY_USED');
    expect(storage.getInvoiceById(secondInvoice.id)?.status).toBe('PENDING');
  });

  it('detects an incoming payment through the real Horizon monitor without calling verify', async () => {
    const [seller, payer] = await fundFreshAccounts(2);
    const invoice = await createInvoice(seller.publicKey(), 5);
    const txHash = await submitPayment(payer, seller.publicKey(), '5', invoice.memo);
    await captureHorizonScenario('monitor-payment', txHash);

    await retry(async () => {
      const payments = await stellarService.getRecentPayments(seller.publicKey(), 100);
      if (!payments.some((payment) => payment.txHash === txHash)) {
        throw new Error(`Horizon payment feed has not indexed transaction ${txHash}`);
      }
    }, 60_000);
    const observed = (await stellarService.getRecentPayments(seller.publicKey(), 100))
      .find((payment) => payment.txHash === txHash);
    expect(observed).toMatchObject({
      from: payer.publicKey(),
      to: seller.publicKey(),
      amount: '5.0000000',
      assetCode: 'XLM',
      memo: invoice.memo,
      memoType: 'text',
    });
    expect(observed?.ledger).toBeGreaterThan(0);
    await runMvpPaymentMonitorPass(invoiceService, stellarService);

    expect(storage.getInvoiceById(invoice.id)).toMatchObject({
      status: 'PAID',
      paymentTxHash: txHash,
      payerPublicKey: payer.publicKey(),
    });
  });

  it('records a refund after a verified payment', async () => {
    const [seller, payer] = await fundFreshAccounts(2);
    const invoice = await createInvoice(seller.publicKey(), 5);
    const paymentHash = await submitPayment(payer, seller.publicKey(), '5', invoice.memo);
    await captureHorizonScenario('refund-payment', paymentHash);
    expect((await verify(invoice.id, paymentHash)).status).toBe(200);

    // A refund carries the invoice's refund reference as its memo and names
    // the payment it reverses.
    const refundHash = await submitPayment(seller, payer.publicKey(), '5', getRefundReference(invoice.id));
    await captureHorizonScenario('refund-transaction', refundHash);
    const response = await fetch(`${apiUrl}/api/invoices/${invoice.id}/refund`, {
      method: 'POST',
      headers: sellerHeaders(seller.publicKey(), true),
      body: JSON.stringify({ refundTxHash: refundHash, paymentTxHash: paymentHash, refundAmount: '5' }),
    });
    const body = await response.json() as any;

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      status: 'REFUNDED',
      paymentTxHash: paymentHash,
      refundTxHash: refundHash,
      payerPublicKey: payer.publicKey(),
    });
    expect(storage.getInvoiceById(invoice.id)?.status).toBe('REFUNDED');
  });
});
