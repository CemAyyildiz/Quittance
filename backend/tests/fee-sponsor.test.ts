import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as StellarSdk from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE, server } from '../src/config/stellar';
import { feeSponsorService } from '../src/services/fee-sponsor.service';

const payer = StellarSdk.Keypair.random();
const seller = StellarSdk.Keypair.random();
const sponsor = StellarSdk.Keypair.random();

function accountResponse(
  publicKey: string,
  sequence: string,
  signerKey: string,
  balance = '10.0000000',
  lowThreshold = 0,
) {
  return {
    account_id: publicKey,
    sequence,
    thresholds: { low_threshold: lowThreshold, med_threshold: 1, high_threshold: 1 },
    signers: [{ key: signerKey, type: 'ed25519_public_key', weight: 1 }],
    balances: [{ asset_type: 'native', balance }],
  } as unknown as StellarSdk.Horizon.AccountResponse;
}

function buildInner(memo: string, sequence = '9', sign = true): StellarSdk.Transaction {
  const account = new StellarSdk.Account(payer.publicKey(), sequence);
  const transaction = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(StellarSdk.Operation.payment({
      destination: seller.publicKey(),
      asset: StellarSdk.Asset.native(),
      amount: '1',
    }))
    .addMemo(StellarSdk.Memo.text(memo))
    .setTimeout(120)
    .build();
  if (sign) transaction.sign(payer);
  return transaction;
}

function invoice(id: string, memo: string) {
  return {
    id,
    status: 'PENDING',
    sellerPublicKey: seller.publicKey(),
    amount: 1,
    assetCode: 'XLM',
    memo,
    expiresAt: new Date(Date.now() + 300_000),
    feeSponsorshipEnabled: true,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.DATABASE_URL;
  delete process.env.FEE_SPONSOR_SECRET_KEY;
  delete process.env.FEE_SPONSOR_SELLER_ALLOWLIST;
  delete process.env.FEE_SPONSOR_MAX_INVOICE_ATTEMPTS;
});

describe('fee sponsorship', () => {
  beforeEach(() => {
    process.env.FEE_SPONSOR_SELLER_ALLOWLIST = seller.publicKey();
  });

  it('signs and returns the same fee-bump envelope for a repeated inner hash', async () => {
    process.env.FEE_SPONSOR_SECRET_KEY = sponsor.secret();
    const loadAccount = vi.spyOn(server, 'loadAccount').mockImplementation(async (publicKey) =>
      publicKey === payer.publicKey()
        ? accountResponse(publicKey, '9', payer.publicKey())
        : accountResponse(publicKey, '30', sponsor.publicKey()),
    );
    vi.spyOn(server, 'feeStats').mockResolvedValue({
      fee_charged: { p90: String(StellarSdk.BASE_FEE) },
    } as never);

    const record = invoice(crypto.randomUUID(), `SP-${crypto.randomUUID().slice(0, 20)}`);
    const xdr = buildInner(record.memo).toXDR();
    const first = await feeSponsorService.sponsor(record, xdr, '127.0.0.1', payer.publicKey());
    const second = await feeSponsorService.sponsor(record, xdr, '127.0.0.1', payer.publicKey());

    expect(first).toEqual(second);
    const envelope = StellarSdk.TransactionBuilder.fromXDR(first.signedXdr, NETWORK_PASSPHRASE);
    expect(envelope).toBeInstanceOf(StellarSdk.FeeBumpTransaction);
    expect(envelope.signatures).toHaveLength(1);
    expect(loadAccount).toHaveBeenCalledTimes(2);
  });

  it('rejects another invoice memo before loading accounts or signing', async () => {
    process.env.FEE_SPONSOR_SECRET_KEY = sponsor.secret();
    const loadAccount = vi.spyOn(server, 'loadAccount');
    const record = invoice(crypto.randomUUID(), `EX-${crypto.randomUUID().slice(0, 20)}`);

    await expect(
      feeSponsorService.sponsor(
        record,
        buildInner(`OT-${crypto.randomUUID().slice(0, 20)}`).toXDR(),
        '127.0.0.1',
        payer.publicKey(),
      ),
    ).rejects.toMatchObject({ name: 'FeeSponsorError' });
    expect(loadAccount).not.toHaveBeenCalled();
  });

  it('rejects an unsigned inner envelope', async () => {
    process.env.FEE_SPONSOR_SECRET_KEY = sponsor.secret();
    vi.spyOn(server, 'loadAccount').mockImplementation(async (publicKey) =>
      accountResponse(publicKey, '9', payer.publicKey()),
    );
    const record = invoice(crypto.randomUUID(), `UN-${crypto.randomUUID().slice(0, 20)}`);

    await expect(
      feeSponsorService.sponsor(
        record,
        buildInner(record.memo, '9', false).toXDR(),
        '127.0.0.1',
        payer.publicKey(),
      ),
    ).rejects.toThrow('signature threshold');
  });

  it('rejects a client key that differs from the signed inner transaction source', async () => {
    process.env.FEE_SPONSOR_SECRET_KEY = sponsor.secret();
    const record = invoice(crypto.randomUUID(), `CK-${crypto.randomUUID().slice(0, 20)}`);

    await expect(
      feeSponsorService.sponsor(record, buildInner(record.memo).toXDR(), '127.0.0.1', seller.publicKey()),
    ).rejects.toThrow('Client key must match');
  });

  it('rejects sellers outside the configured allowlist', async () => {
    process.env.FEE_SPONSOR_SECRET_KEY = sponsor.secret();
    process.env.FEE_SPONSOR_SELLER_ALLOWLIST = payer.publicKey();
    const record = invoice(crypto.randomUUID(), `AL-${crypto.randomUUID().slice(0, 20)}`);

    await expect(
      feeSponsorService.sponsor(record, buildInner(record.memo).toXDR(), '127.0.0.1', payer.publicKey()),
    ).rejects.toMatchObject({ statusCode: 403 });
  });
});
