import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as StellarSdk from '@stellar/stellar-sdk';
import { resetConfigForTests, setConfigForTests } from '../src/config/env';
import { NETWORK_PASSPHRASE, server } from '../src/config/stellar';
import {
  FeeSponsorError,
  FeeSponsorService,
  type FeeSponsorLimits,
  type FeeSponsorRecord,
  type FeeSponsorStore,
} from '../src/services/fee-sponsor.service';

const payer = StellarSdk.Keypair.random();
const seller = StellarSdk.Keypair.random();
const sponsor = StellarSdk.Keypair.random();

/** In-memory store with the same contract as the Postgres one. */
function memoryStore() {
  const rows = new Map<string, FeeSponsorRecord>();
  const reserve = vi.fn(async (record: FeeSponsorRecord, limits: FeeSponsorLimits) => {
    const existing = rows.get(record.innerHash);
    if (existing) return existing.signedXdr;
    const all = [...rows.values()];
    if (all.filter((row) => row.invoiceId === record.invoiceId).length >= limits.perInvoice ||
        all.filter((row) => row.payer === record.payer).length >= limits.perPayerDaily ||
        all.reduce((sum, row) => sum + row.feeStroops, 0n) + record.feeStroops > limits.dailyBudgetStroops) {
      throw new FeeSponsorError(429, 'Fee sponsorship limit reached. Try again later.');
    }
    rows.set(record.innerHash, record);
    return record.signedXdr;
  });
  const store: FeeSponsorStore = {
    find: async (hash) => rows.get(hash)?.signedXdr,
    reserve,
  };
  return { store, rows, reserve };
}

function account(publicKey: string, sequence: string, balance = '10.0000000', medThreshold = 0) {
  return {
    account_id: publicKey,
    sequence,
    thresholds: { low_threshold: 0, med_threshold: medThreshold, high_threshold: 0 },
    signers: [{ key: publicKey, type: 'ed25519_public_key', weight: 1 }],
    balances: [{ asset_type: 'native', balance, selling_liabilities: '0.0000000' }],
  } as unknown as StellarSdk.Horizon.AccountResponse;
}

type Inner = {
  memo: string;
  sequence?: string;
  sign?: StellarSdk.Keypair[];
  amount?: string;
  timeout?: number;
  extra?: StellarSdk.xdr.Operation;
  opSource?: string;
};

function buildInner({
  memo, sequence = '9', sign = [payer], amount = '1', timeout = 120, extra, opSource,
}: Inner): StellarSdk.Transaction {
  const builder = new StellarSdk.TransactionBuilder(new StellarSdk.Account(payer.publicKey(), sequence), {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(StellarSdk.Operation.payment({
      destination: seller.publicKey(),
      asset: StellarSdk.Asset.native(),
      amount,
      ...(opSource ? { source: opSource } : {}),
    }))
    .addMemo(StellarSdk.Memo.text(memo))
    .setTimeout(timeout);
  if (extra) builder.addOperation(extra);
  const transaction = builder.build();
  for (const key of sign) transaction.sign(key);
  return transaction;
}

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: randomUUID(),
    status: 'PENDING',
    sellerPublicKey: seller.publicKey(),
    amount: 1,
    receivedAmount: '0',
    assetCode: 'XLM',
    memo: `FS-${randomUUID().slice(0, 20)}`,
    expiresAt: new Date(Date.now() + 3_600_000),
    feeSponsorshipEnabled: true,
    ...overrides,
  };
}

function mockHorizon(sponsorBalance = '100.0000000') {
  const loadAccount = vi.spyOn(server, 'loadAccount').mockImplementation(async (publicKey) =>
    publicKey === payer.publicKey()
      ? account(publicKey, '9')
      : account(publicKey, '30', sponsorBalance));
  vi.spyOn(server, 'feeStats').mockResolvedValue({
    fee_charged: { p90: String(StellarSdk.BASE_FEE) },
  } as never);
  return loadAccount;
}

function configure(overrides: Record<string, string> = {}) {
  setConfigForTests({
    FEE_SPONSOR_SECRET_KEY: sponsor.secret(),
    FEE_SPONSOR_SELLER_ALLOWLIST: seller.publicKey(),
    ...overrides,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  resetConfigForTests();
});

describe('fee sponsorship', () => {
  beforeEach(() => configure());

  it('signs one capped fee bump and returns the same envelope for a repeat', async () => {
    const loadAccount = mockHorizon();
    const { store, reserve } = memoryStore();
    const service = new FeeSponsorService(store);
    const record = invoice();
    const xdr = buildInner({ memo: record.memo }).toXDR();

    const first = await service.sponsor(record, xdr, payer.publicKey());
    const second = await service.sponsor(record, xdr, payer.publicKey());

    expect(second).toEqual(first);
    const envelope = StellarSdk.TransactionBuilder.fromXDR(first.signedXdr, NETWORK_PASSPHRASE);
    expect(envelope).toBeInstanceOf(StellarSdk.FeeBumpTransaction);
    const bump = envelope as StellarSdk.FeeBumpTransaction;
    expect(bump.feeSource).toBe(sponsor.publicKey());
    expect(bump.fee).toBe(String(Number(StellarSdk.BASE_FEE) * 2));
    expect(bump.signatures).toHaveLength(1);
    expect(loadAccount).toHaveBeenCalledTimes(2);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(reserve.mock.calls[0][1]).toEqual({ perInvoice: 3, perPayerDaily: 5, dailyBudgetStroops: 5_000_000n });
  });

  it('does not hand an issued envelope to a request with other signatures', async () => {
    mockHorizon();
    const service = new FeeSponsorService(memoryStore().store);
    const record = invoice();
    const signed = buildInner({ memo: record.memo });
    await service.sponsor(record, signed.toXDR(), payer.publicKey());

    const unsigned = buildInner({ memo: record.memo, sign: [] });
    expect(unsigned.hash().equals(signed.hash())).toBe(true);
    await expect(service.sponsor(record, unsigned.toXDR(), payer.publicKey()))
      .rejects.toMatchObject({ status: 409 });
  });

  it.each([
    ['another invoice memo', (record: ReturnType<typeof invoice>) => buildInner({ memo: `${record.memo}X` })],
    ['a partial amount', (record: ReturnType<typeof invoice>) => buildInner({ memo: record.memo, amount: '0.5' })],
    ['a long validity window', (record: ReturnType<typeof invoice>) => buildInner({ memo: record.memo, timeout: 3_600 })],
    ['a second operation', (record: ReturnType<typeof invoice>) => buildInner({
      memo: record.memo,
      extra: StellarSdk.Operation.setOptions({ homeDomain: 'example.com' }),
    })],
    ['an operation from another source', (record: ReturnType<typeof invoice>) => buildInner({
      memo: record.memo,
      opSource: StellarSdk.Keypair.random().publicKey(),
    })],
  ])('rejects %s before contacting Horizon', async (_label, build) => {
    const loadAccount = vi.spyOn(server, 'loadAccount');
    const { store, reserve } = memoryStore();
    const record = invoice();
    await expect(new FeeSponsorService(store).sponsor(record, build(record).toXDR(), payer.publicKey()))
      .rejects.toMatchObject({ name: 'FeeSponsorError', status: 400 });
    expect(loadAccount).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
  });

  it('rejects a payer address that is not the inner source', async () => {
    const record = invoice();
    await expect(new FeeSponsorService(memoryStore().store)
      .sponsor(record, buildInner({ memo: record.memo }).toXDR(), StellarSdk.Keypair.random().publicKey()))
      .rejects.toMatchObject({ status: 400 });
  });

  it('rejects a fee bump as the inner transaction', async () => {
    const record = invoice();
    const outer = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
      StellarSdk.Keypair.random().publicKey(), String(StellarSdk.BASE_FEE),
      buildInner({ memo: record.memo }), NETWORK_PASSPHRASE,
    );
    await expect(new FeeSponsorService(memoryStore().store).sponsor(record, outer.toXDR(), payer.publicKey()))
      .rejects.toThrow('Only a regular transaction');
  });

  it('rejects an envelope the payer did not sign', async () => {
    mockHorizon();
    const record = invoice();
    const other = StellarSdk.Keypair.random();
    await expect(new FeeSponsorService(memoryStore().store)
      .sponsor(record, buildInner({ memo: record.memo, sign: [other] }).toXDR(), payer.publicKey()))
      .rejects.toThrow('not signed by the payer');
  });

  it('rejects a sequence number ahead of the payer account', async () => {
    mockHorizon();
    const record = invoice();
    await expect(new FeeSponsorService(memoryStore().store)
      .sponsor(record, buildInner({ memo: record.memo, sequence: '999' }).toXDR(), payer.publicKey()))
      .rejects.toThrow('sequence number is not current');
  });

  it('declines when the sponsor cannot cover the fee and its reserve', async () => {
    mockHorizon('1.0000001');
    const { store, reserve } = memoryStore();
    const record = invoice();
    await expect(new FeeSponsorService(store)
      .sponsor(record, buildInner({ memo: record.memo }).toXDR(), payer.publicKey()))
      .rejects.toMatchObject({ status: 503 });
    expect(reserve).not.toHaveBeenCalled();
  });

  it('enforces the per-invoice limit', async () => {
    configure({ FEE_SPONSOR_MAX_INVOICE_ATTEMPTS: '1' });
    mockHorizon();
    const service = new FeeSponsorService(memoryStore().store);
    const record = invoice();
    await service.sponsor(record, buildInner({ memo: record.memo }).toXDR(), payer.publicKey());
    await expect(service.sponsor(record, buildInner({ memo: record.memo, timeout: 100 }).toXDR(), payer.publicKey()))
      .rejects.toMatchObject({ status: 429 });
  });

  it.each([
    ['a seller outside the allowlist', { sellerPublicKey: StellarSdk.Keypair.random().publicKey() }],
    ['an invoice without the opt-in', { feeSponsorshipEnabled: false }],
    ['a split-payee invoice', { payees: [{ address: StellarSdk.Keypair.random().publicKey(), bps: 10_000 }] }],
  ])('answers 404 for %s', async (_label, overrides) => {
    const record = invoice(overrides);
    await expect(new FeeSponsorService(memoryStore().store)
      .sponsor(record, buildInner({ memo: record.memo }).toXDR(), payer.publicKey()))
      .rejects.toMatchObject({ status: 404 });
  });

  it('answers 409 for an invoice that is no longer pending', async () => {
    const record = invoice({ status: 'PAID' });
    await expect(new FeeSponsorService(memoryStore().store)
      .sponsor(record, buildInner({ memo: record.memo }).toXDR(), payer.publicKey()))
      .rejects.toMatchObject({ status: 409 });
  });
});
