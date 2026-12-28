import { Account, Asset, Claimant, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { sellerHeaders } from './seller-session-fixture';
import {
  CLAIMABLE_RECLAIM_GRACE_MS,
  deriveClaimableBalanceId,
  verifyClaimableCreation,
  type ClaimableInvoice,
} from '../src/utils/claimable-settlement';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const OTHER = 'GBRPYHIL2C4DBQMTG2K4QXEWSD72OPLZS4UAJWD6JMTHFS2U6PG4IGHA';

const now = Date.now();
const invoice: ClaimableInvoice = {
  id: 'inv-claimable',
  status: 'PENDING',
  sellerPublicKey: SELLER,
  amount: 10,
  receivedAmount: '0',
  assetCode: 'XLM',
  memo: 'QT-CLAIM01',
  expiresAt: new Date(now + 86_400_000),
};
const reclaimAt = new Date(invoice.expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS);

function creationTx(
  overrides: Record<string, any> = {},
  target: { memo: string; expiresAt: Date } = invoice,
) {
  const targetReclaim = new Date(target.expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS);
  const transaction = {
    source_account: PAYER,
    source_account_sequence: '12345',
    successful: true,
    memo: target.memo,
    memo_type: 'text',
    ledger_sequence: 900,
    created_at: new Date(now).toISOString(),
    preconditions: { timebounds: { max_time: String(Math.floor(target.expiresAt.getTime() / 1000)) } },
    ...(overrides.transaction ?? {}),
  };
  const operation = {
    type: 'create_claimable_balance',
    source_account: PAYER,
    asset: 'native',
    amount: '10.0000000',
    claimants: [
      { destination: SELLER, predicate: { unconditional: true } },
      {
        destination: PAYER,
        predicate: { not: { abs_before_epoch: String(Math.floor(targetReclaim.getTime() / 1000)) } },
      },
    ],
    ...(overrides.operation ?? {}),
  };
  return { transaction, operations: overrides.operations ?? [operation] };
}

describe('claimable balance settlement matcher', () => {
  it('accepts the seller-unconditional and payer-reclaim structure', () => {
    const { transaction, operations } = creationTx();
    const result = verifyClaimableCreation(invoice, transaction, operations);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.balanceId).toMatch(/^[0-9a-f]{72}$/);
    expect(result.payerPublicKey).toBe(PAYER);
    expect(result.reclaimAt.toISOString()).toBe(reclaimAt.toISOString());
  });

  it('rejects an unconditional payer predicate', () => {
    const { transaction, operations } = creationTx({
      operation: {
        claimants: [
          { destination: SELLER, predicate: { unconditional: true } },
          { destination: PAYER, predicate: { unconditional: true } },
        ],
      },
    });
    expect(verifyClaimableCreation(invoice, transaction, operations)).toEqual({
      ok: false,
      error: 'Payer reclaim predicate does not match the invoice grace period',
    });
  });

  it('rejects a third claimant', () => {
    const { transaction, operations } = creationTx({
      operation: {
        claimants: [
          { destination: SELLER, predicate: { unconditional: true } },
          {
            destination: PAYER,
            predicate: { not: { abs_before_epoch: String(Math.floor(reclaimAt.getTime() / 1000)) } },
          },
          { destination: OTHER, predicate: { unconditional: true } },
        ],
      },
    });
    expect(verifyClaimableCreation(invoice, transaction, operations).ok).toBe(false);
  });

  it('rejects a different asset', () => {
    const { transaction, operations } = creationTx({ operation: { asset: `${'USDC'}:${OTHER}` } });
    expect(verifyClaimableCreation(invoice, transaction, operations)).toEqual({
      ok: false,
      error: 'Claimable balance asset does not match the invoice asset',
    });
  });

  it('requires the full remaining amount of a partially paid invoice', () => {
    const partiallyPaid = { ...invoice, receivedAmount: '4' };
    const forTotal = creationTx({ operation: { amount: '10.0000000' } });
    expect(verifyClaimableCreation(partiallyPaid, forTotal.transaction, forTotal.operations).ok).toBe(false);

    const forRemainder = creationTx({ operation: { amount: '6.0000000' } });
    expect(verifyClaimableCreation(partiallyPaid, forRemainder.transaction, forRemainder.operations).ok).toBe(true);
  });

  it('rejects a mismatched memo', () => {
    const { transaction, operations } = creationTx({ transaction: { memo: 'QT-OTHER01' } });
    expect(verifyClaimableCreation(invoice, transaction, operations).ok).toBe(false);
  });

  it('rejects a balance funded by the seller', () => {
    const { transaction, operations } = creationTx({
      transaction: { source_account: SELLER },
      operation: { source_account: SELLER },
    });
    expect(verifyClaimableCreation(invoice, transaction, operations).ok).toBe(false);
  });

  it('rejects a transaction with a second operation', () => {
    const { transaction, operations } = creationTx();
    const extra = { ...operations[0], type: 'payment' };
    expect(verifyClaimableCreation(invoice, transaction, [...operations, extra]).ok).toBe(false);
  });

  it('derives the balance id from the envelope and from the operation id fields', () => {
    const keypair = Keypair.random();
    const account = new Account(keypair.publicKey(), '500');
    const tx = new TransactionBuilder(account, { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.createClaimableBalance({
        asset: Asset.native(),
        amount: '1',
        claimants: [new Claimant(keypair.publicKey(), Claimant.predicateUnconditional())],
      }))
      .setTimeout(300)
      .build();

    const fromEnvelope = deriveClaimableBalanceId(
      { envelope_xdr: tx.toEnvelope().toXDR('base64') },
      0,
    );
    const fromFields = deriveClaimableBalanceId(
      { source_account: account.accountId(), source_account_sequence: account.sequenceNumber() },
      0,
    );

    expect(fromEnvelope).toBe(tx.getClaimableBalanceId(0));
    expect(fromFields).toBe(fromEnvelope);
  });
});

// ---------------------------------------------------------------------------
// HTTP flows
// ---------------------------------------------------------------------------

const getTransaction = vi.fn();
vi.mock('../src/services/stellar.service', () => ({
  default: { getTransaction: (hash: string) => getTransaction(hash) },
}));

const { default: app } = await import('../src/server-mvp');
const { default: storage } = await import('../src/storage/memory-storage');

let server: Server;
let baseUrl: string;

function seedInvoice() {
  return storage.createInvoice({
    sellerPublicKey: SELLER,
    amount: 10,
    assetCode: 'XLM',
    memo: `CLAIM-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
}

async function verifyClaimable(id: string, txHash: string, seller?: string) {
  const response = await fetch(`${baseUrl}/api/invoices/${id}/claimable/verify`, {
    method: 'POST',
    headers: sellerHeaders(seller, true),
    body: JSON.stringify({ txHash }),
  });
  return { status: response.status, body: (await response.json()) as any };
}

beforeEach(async () => {
  storage.clear();
  getTransaction.mockReset();
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('claimable balance routes', () => {
  it('records a creation, then the seller claim moves the invoice to PAID', async () => {
    const created = seedInvoice();
    const creationHash = 'd'.repeat(64);
    getTransaction.mockResolvedValue({
      transaction: { ...creationTx({}, created).transaction, source_account_sequence: '777' },
      operations: creationTx({}, created).operations,
    });

    const verify = await verifyClaimable(created.id, creationHash);
    expect(verify.status).toBe(200);
    expect(verify.body.data.status).toBe('CLAIMABLE');
    const balanceId = verify.body.data.claimableBalanceId as string;
    expect(balanceId).toMatch(/^[0-9a-f]{72}$/);
    expect(verify.body.data.claimableReclaimAt).toBe(
      new Date(created.expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS).toISOString(),
    );

    const claimHash = 'e'.repeat(64);
    getTransaction.mockResolvedValue({
      transaction: {
        source_account: SELLER,
        successful: true,
        ledger_sequence: 901,
        created_at: new Date().toISOString(),
      },
      operations: [{ type: 'claim_claimable_balance', balance_id: balanceId, source_account: SELLER }],
    });

    const claim = await verifyClaimable(created.id, claimHash, SELLER);
    expect(claim.status).toBe(200);
    expect(claim.body.data).toMatchObject({ status: 'PAID', claimTxHash: claimHash });
    expect(storage.getInvoiceById(created.id)?.paymentTxHash).toBe(creationHash);
  });

  it('requires the seller session to record a seller claim', async () => {
    const created = seedInvoice();
    const creationHash = 'f'.repeat(64);
    getTransaction.mockResolvedValue({ transaction: creationTx({}, created).transaction, operations: creationTx({}, created).operations });
    const verify = await verifyClaimable(created.id, creationHash);
    const balanceId = verify.body.data.claimableBalanceId as string;

    getTransaction.mockResolvedValue({
      transaction: { source_account: SELLER, successful: true, ledger_sequence: 901, created_at: new Date().toISOString() },
      operations: [{ type: 'claim_claimable_balance', balance_id: balanceId, source_account: SELLER }],
    });

    const anonymous = await verifyClaimable(created.id, '1'.repeat(64));
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe('SELLER_SESSION_REQUIRED');
    expect(storage.getInvoiceById(created.id)?.status).toBe('CLAIMABLE');
  });

  it('rejects a payer reclaim before the grace period and accepts it after', async () => {
    const created = seedInvoice();
    const creationHash = '2'.repeat(64);
    getTransaction.mockResolvedValue({ transaction: creationTx({}, created).transaction, operations: creationTx({}, created).operations });
    const verify = await verifyClaimable(created.id, creationHash);
    const balanceId = verify.body.data.claimableBalanceId as string;

    getTransaction.mockResolvedValue({
      transaction: {
        source_account: PAYER,
        successful: true,
        ledger_sequence: 902,
        created_at: new Date(created.expiresAt.getTime() + 1000).toISOString(),
      },
      operations: [{ type: 'claim_claimable_balance', balance_id: balanceId, source_account: PAYER }],
    });
    const early = await verifyClaimable(created.id, '3'.repeat(64));
    expect(early.status).toBe(400);
    expect(early.body.code).toBe('CLAIMABLE_NOT_RECLAIMABLE');

    getTransaction.mockResolvedValue({
      transaction: {
        source_account: PAYER,
        successful: true,
        ledger_sequence: 903,
        created_at: new Date(created.expiresAt.getTime() + CLAIMABLE_RECLAIM_GRACE_MS + 1000).toISOString(),
      },
      operations: [{ type: 'claim_claimable_balance', balance_id: balanceId, source_account: PAYER }],
    });
    const late = await verifyClaimable(created.id, '4'.repeat(64));
    expect(late.status).toBe(200);
    expect(late.body.data.status).toBe('EXPIRED');
    expect(late.body.data.claimableReclaimedAt).toBeTruthy();
  });

  it('rejects a claim from an account that is not a claimant', async () => {
    const created = seedInvoice();
    const creationHash = '5'.repeat(64);
    getTransaction.mockResolvedValue({ transaction: creationTx({}, created).transaction, operations: creationTx({}, created).operations });
    const verify = await verifyClaimable(created.id, creationHash);
    const balanceId = verify.body.data.claimableBalanceId as string;

    getTransaction.mockResolvedValue({
      transaction: { source_account: OTHER, successful: true, ledger_sequence: 904, created_at: new Date().toISOString() },
      operations: [{ type: 'claim_claimable_balance', balance_id: balanceId, source_account: OTHER }],
    });
    const result = await verifyClaimable(created.id, '6'.repeat(64));
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('CLAIMABLE_SOURCE_MISMATCH');
  });

  it('returns 404 for an unknown invoice', async () => {
    const result = await verifyClaimable('missing-invoice', '7'.repeat(64));
    expect(result.status).toBe(404);
  });
});
