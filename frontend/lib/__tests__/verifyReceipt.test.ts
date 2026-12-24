import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Account,
  Address,
  Contract,
  MuxedAccount,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
} from '@stellar/stellar-sdk';

vi.mock('../stellar', () => ({
  NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  getTransaction: vi.fn(),
  server: {},
  loadAccount: vi.fn(),
  getUserPublicKey: vi.fn(),
}));
vi.mock('@stellar/freighter-api', () => ({ signTransaction: vi.fn() }));

import { findAnchorInvocation, hexToBytes, readAnchoredReceipt } from '../anchor';
import {
  MAX_PROOF_JSON_BYTES,
  parseProofJson,
  verifyPaymentOnHorizon,
  verifyReceipt,
  type PublicReceiptRecord,
} from '../verifyReceipt';

const SELLER = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';
const PAYER = 'GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U';
const TX_HASH = 'ab'.repeat(32);
const OTHER_TX = 'ee'.repeat(32);
const INVOICE_ID = '11111111-1111-1111-1111-111111111111';
const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const DIGEST = '39'.repeat(32);

const receipt: PublicReceiptRecord = {
  id: INVOICE_ID,
  status: 'PAID',
  amount: 10,
  assetCode: 'XLM',
  memo: 'INV-1',
  sellerPublicKey: SELLER,
  payerPublicKey: PAYER,
  paymentTxHash: TX_HASH,
  ledger: 100,
};

function horizon(op: Record<string, unknown> = {}, tx: Record<string, unknown> = {}) {
  return async () => ({
    transaction: { successful: true, memo: 'INV-1', memo_type: 'text', ledger_attr: 100, ...tx },
    operations: [
      { type: 'payment', to: SELLER, from: PAYER, amount: '10.0000000', asset_type: 'native', ...op },
    ],
  });
}

function failed(result: Awaited<ReturnType<typeof verifyPaymentOnHorizon>>): string[] {
  return result.status === 'mismatch' ? result.mismatches.map((m) => m.field) : [];
}

afterEach(() => vi.unstubAllEnvs());

describe('parseProofJson', () => {
  it('refuses a document larger than 256 KiB before parsing it', () => {
    expect(parseProofJson(' '.repeat(MAX_PROOF_JSON_BYTES + 1))).toEqual({ ok: false, error: 'tooLarge' });
  });

  it('names the missing fields', () => {
    expect(parseProofJson('{"status":"PAID"}')).toEqual({
      ok: false,
      error: 'missingFields',
      fields: ['paymentTxHash', 'sellerPublicKey', 'amount', 'assetCode'],
    });
  });
});

describe('verifyPaymentOnHorizon', () => {
  it('passes when every field matches', async () => {
    expect((await verifyPaymentOnHorizon(receipt, horizon())).status).toBe('verified');
  });

  it('compares the amount with the payments[] entry for this transaction', async () => {
    const partial: PublicReceiptRecord = {
      ...receipt,
      payments: [
        { txHash: OTHER_TX, amount: '6', payerPublicKey: PAYER, ledger: 90 },
        { txHash: TX_HASH, amount: '4', payerPublicKey: PAYER, ledger: 100 },
      ],
    };
    expect((await verifyPaymentOnHorizon(partial, horizon({ amount: '4.0000000' }))).status).toBe('verified');
    expect(failed(await verifyPaymentOnHorizon(partial, horizon({ amount: '10.0000000' })))).toEqual(['amount']);
    expect(failed(await verifyPaymentOnHorizon(partial, horizon({ amount: '6.0000000' })))).toEqual(['amount']);
  });

  it('fails the amount when payments[] has no entry for this transaction', async () => {
    const other = { ...receipt, payments: [{ txHash: OTHER_TX, amount: '10' }] };
    expect(failed(await verifyPaymentOnHorizon(other, horizon()))).toEqual(['amount']);
  });

  it('checks the payer, comparing a muxed sender by its base account', async () => {
    const muxed = new MuxedAccount(new Account(PAYER, '0'), '42').accountId();
    expect((await verifyPaymentOnHorizon(receipt, horizon({ from: muxed }))).status).toBe('verified');
    expect(failed(await verifyPaymentOnHorizon(receipt, horizon({ from: SELLER })))).toEqual(['payer']);
    expect(failed(await verifyPaymentOnHorizon({ ...receipt, payerPublicKey: undefined }, horizon()))).toEqual([
      'payer',
    ]);
  });

  it('checks the ledger', async () => {
    expect(failed(await verifyPaymentOnHorizon(receipt, horizon({}, { ledger_attr: 101 })))).toEqual(['ledger']);
    expect(failed(await verifyPaymentOnHorizon({ ...receipt, ledger: undefined }, horizon()))).toEqual(['ledger']);
  });

  it('never accepts an empty memo', async () => {
    const result = await verifyPaymentOnHorizon(
      { ...receipt, memo: '' },
      horizon({}, { memo: '', memo_type: 'none' }),
    );
    expect(failed(result)).toEqual(['memo']);
  });
});

describe('verifyReceipt statuses', () => {
  const fetchHorizonTx = horizon();

  it('verifies PAID and REFUNDED receipts', async () => {
    for (const status of ['PAID', 'REFUNDED']) {
      const report = await verifyReceipt({ ...receipt, status }, { fetchHorizonTx, configuredNetwork: 'TESTNET' });
      expect(report.outcome, status).toBe('verified_not_anchored');
    }
  });

  it('has nothing to verify for other statuses', async () => {
    for (const status of ['PENDING', 'EXPIRED', 'CANCELLED']) {
      const report = await verifyReceipt({ ...receipt, status }, { fetchHorizonTx, configuredNetwork: 'TESTNET' });
      expect(report.outcome, status).toBe('not_paid');
    }
  });
});

describe('anchor reads', () => {
  function envelope(args: ReturnType<typeof nativeToScVal>[], source = SELLER) {
    return new TransactionBuilder(new Account(source, '1'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(CONTRACT_ID).call('anchor', ...args))
      .setTimeout(30)
      .build()
      .toEnvelope()
      .toXDR('base64');
  }
  const sellerArg = () => new Address(SELLER).toScVal();
  const invoiceArg = (id = INVOICE_ID) => nativeToScVal(id, { type: 'string' });
  const digestArg = () => nativeToScVal(hexToBytes(DIGEST), { type: 'bytes' });
  const expected = { seller: SELLER, invoiceId: INVOICE_ID };

  it('finds the seller-keyed anchor call and its contract', () => {
    expect(findAnchorInvocation(envelope([sellerArg(), invoiceArg(), digestArg()]), expected, Networks.TESTNET)).toEqual({
      contractId: CONTRACT_ID,
      digest: DIGEST,
    });
  });

  it('rejects the legacy two-argument call, another invoice and another source', () => {
    expect(findAnchorInvocation(envelope([invoiceArg(), digestArg()]), expected, Networks.TESTNET)).toBeNull();
    expect(
      findAnchorInvocation(envelope([sellerArg(), invoiceArg('other'), digestArg()]), expected, Networks.TESTNET),
    ).toBeNull();
    expect(
      findAnchorInvocation(envelope([sellerArg(), invoiceArg(), digestArg()], PAYER), expected, Networks.TESTNET),
    ).toBeNull();
  });

  it('reports an unconfigured Soroban RPC instead of calling one', async () => {
    vi.stubEnv('NEXT_PUBLIC_STELLAR_NETWORK', 'PUBLIC');
    vi.stubEnv('NEXT_PUBLIC_SOROBAN_RPC_URL', '');
    const result = await readAnchoredReceipt({ contractId: CONTRACT_ID, seller: SELLER, invoiceId: INVOICE_ID });
    expect(result).toEqual({ status: 'unconfigured' });
  });
});
