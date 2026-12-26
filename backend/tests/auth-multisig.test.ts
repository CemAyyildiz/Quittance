/**
 * Multisig seller sign-in (issue #1206). Horizon is stubbed through
 * stellarService.loadAccountAuthState; every key is generated per test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Keypair, Networks, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import app from '../src/server-mvp';
import { server } from '../src/config/stellar';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import type { AccountAuthState } from '../src/services/auth.service';
import stellarService, { HorizonUnavailableError } from '../src/services/stellar.service';
import { MemorySessionStore, resetSessionStore, setSessionStore } from '../src/storage/session-store';

const ed25519 = (key: string, weight: number) => ({ key, weight, type: 'ed25519_public_key' });

function onLedger(state: AccountAuthState | (() => AccountAuthState)) {
  return vi.spyOn(stellarService, 'loadAccountAuthState')
    .mockImplementation(async () => (typeof state === 'function' ? state() : state));
}

async function challenge(account: string): Promise<Transaction> {
  const response = await request(app).get('/api/auth/challenge').query({ account }).expect(200);
  return TransactionBuilder.fromXDR(response.body.transaction, Networks.TESTNET) as Transaction;
}

const exchange = (tx: Transaction | string) =>
  request(app).post('/api/auth/token').send({ transaction: typeof tx === 'string' ? tx : tx.toXDR() });

const exchangePayer = (tx: Transaction) =>
  request(app).post('/api/auth/payer-token').send({ transaction: tx.toXDR() });

async function sessionAccount(token: string) {
  return (await request(app).get('/api/auth/session').set('Authorization', `Bearer ${token}`).expect(200))
    .body.account;
}

beforeEach(() => {
  clearRateLimitStore();
  setSessionStore(new MemorySessionStore());
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSessionStore();
});

describe('multisig seller sign-in', () => {
  it('accepts two of three signers when the medium threshold is 2', async () => {
    const [master, b, c] = [Keypair.random(), Keypair.random(), Keypair.random()];
    onLedger({ exists: true, medThreshold: 2, signers: [ed25519(master.publicKey(), 1), ed25519(b.publicKey(), 1), ed25519(c.publicKey(), 1)] });
    const tx = await challenge(master.publicKey());
    tx.sign(master, b);
    const response = await exchange(tx).expect(200);
    expect(await sessionAccount(response.body.token)).toBe(master.publicKey());
  });

  it('reports the weights for one of three and accepts more signatures on the same challenge', async () => {
    const [master, b, c] = [Keypair.random(), Keypair.random(), Keypair.random()];
    onLedger({ exists: true, medThreshold: 2, signers: [ed25519(master.publicKey(), 1), ed25519(b.publicKey(), 1), ed25519(c.publicKey(), 1)] });
    const tx = await challenge(master.publicKey());
    tx.sign(b);
    const first = await exchange(tx).expect(401);
    expect(first.body).toMatchObject({ code: 'INSUFFICIENT_SIGNER_WEIGHT', requiredWeight: 2, providedWeight: 1 });
    tx.sign(c);
    const second = await exchange(tx).expect(200);
    expect(await sessionAccount(second.body.token)).toBe(master.publicKey());
  });

  it('refuses a master key of weight 0 on its own', async () => {
    const [master, b] = [Keypair.random(), Keypair.random()];
    onLedger({ exists: true, medThreshold: 1, signers: [ed25519(master.publicKey(), 0), ed25519(b.publicKey(), 1)] });
    const tx = await challenge(master.publicKey());
    tx.sign(master);
    const response = await exchange(tx).expect(401);
    expect(response.body).toMatchObject({ code: 'INSUFFICIENT_SIGNER_WEIGHT', requiredWeight: 1, providedWeight: 0 });
  });

  it('refuses a repeated signature and a signature from a key that is not a signer', async () => {
    const [master, b, outsider] = [Keypair.random(), Keypair.random(), Keypair.random()];
    onLedger({ exists: true, medThreshold: 2, signers: [ed25519(master.publicKey(), 1), ed25519(b.publicKey(), 1)] });
    const repeated = await challenge(master.publicKey());
    repeated.sign(b);
    repeated.signatures.push(repeated.signatures[repeated.signatures.length - 1]);
    expect((await exchange(repeated).expect(401)).body.code).toBe('INVALID_CHALLENGE');

    const foreign = await challenge(master.publicKey());
    foreign.sign(master, outsider);
    expect((await exchange(foreign).expect(401)).body.code).toBe('INVALID_CHALLENGE');
  });

  it('lets an account that is not on the ledger sign in with its master key', async () => {
    const master = Keypair.random();
    onLedger({ exists: false, medThreshold: 0, signers: [] });
    const tx = await challenge(master.publicKey());
    tx.sign(master);
    const response = await exchange(tx).expect(200);
    expect(await sessionAccount(response.body.token)).toBe(master.publicKey());
  });

  it('gives no weight to pre-authorized transaction and hash(x) signers', async () => {
    const master = Keypair.random();
    onLedger({
      exists: true,
      medThreshold: 2,
      signers: [
        ed25519(master.publicKey(), 1),
        { key: 'T' + 'A'.repeat(55), weight: 2, type: 'preauth_tx' },
        { key: 'X' + 'A'.repeat(55), weight: 2, type: 'sha256_hash' },
      ],
    });
    const tx = await challenge(master.publicKey());
    tx.sign(master);
    const response = await exchange(tx).expect(401);
    expect(response.body).toMatchObject({ code: 'INSUFFICIENT_SIGNER_WEIGHT', requiredWeight: 2, providedWeight: 1 });
  });

  it('needs at least one signature when the medium threshold is 0', async () => {
    const master = Keypair.random();
    onLedger({ exists: true, medThreshold: 0, signers: [ed25519(master.publicKey(), 1)] });
    const unsigned = await challenge(master.publicKey());
    expect((await exchange(unsigned).expect(401)).body.code).toBe('INVALID_CHALLENGE');
    const signed = await challenge(master.publicKey());
    signed.sign(master);
    await exchange(signed).expect(200);
  });

  it('answers 503 when Horizon is unavailable and keeps the challenge open', async () => {
    const master = Keypair.random();
    const lookup = vi.spyOn(stellarService, 'loadAccountAuthState')
      .mockRejectedValueOnce(new HorizonUnavailableError(new Error('timeout')));
    const tx = await challenge(master.publicKey());
    tx.sign(master);
    expect((await exchange(tx).expect(503)).body.code).toBe('HORIZON_UNAVAILABLE');
    lookup.mockResolvedValue({ exists: false, medThreshold: 0, signers: [] });
    await exchange(tx).expect(200);
  });

  it('uses the signers on the ledger at exchange time', async () => {
    const [master, b] = [Keypair.random(), Keypair.random()];
    let state: AccountAuthState = { exists: true, medThreshold: 1, signers: [ed25519(master.publicKey(), 1), ed25519(b.publicKey(), 1)] };
    onLedger(() => state);
    const tx = await challenge(master.publicKey());
    tx.sign(b);
    state = { exists: true, medThreshold: 1, signers: [ed25519(master.publicKey(), 1)] };
    expect((await exchange(tx).expect(401)).body.code).toBe('INVALID_CHALLENGE');
  });
});

// The payer token comes from the same challenge, so it has to pass the same
// on-ledger signer check as a seller session.
describe('multisig payer token', () => {
  it('refuses the master key alone when the medium threshold needs two signers', async () => {
    const [master, b] = [Keypair.random(), Keypair.random()];
    const lookup = onLedger({ exists: true, medThreshold: 2, signers: [ed25519(master.publicKey(), 1), ed25519(b.publicKey(), 1)] });
    const tx = await challenge(master.publicKey());
    tx.sign(master);
    const first = await exchangePayer(tx).expect(401);
    expect(first.body).toMatchObject({ code: 'INSUFFICIENT_SIGNER_WEIGHT', requiredWeight: 2, providedWeight: 1 });
    expect(first.body.token).toBeUndefined();
    expect(lookup).toHaveBeenCalledWith(master.publicKey());
    tx.sign(b);
    const second = await exchangePayer(tx).expect(200);
    await request(app).get('/api/payer/receipts').set('Authorization', `Bearer ${second.body.token}`).expect(200);
  });

  it('refuses a master key of weight 0 on its own', async () => {
    const [master, b] = [Keypair.random(), Keypair.random()];
    onLedger({ exists: true, medThreshold: 1, signers: [ed25519(master.publicKey(), 0), ed25519(b.publicKey(), 1)] });
    const tx = await challenge(master.publicKey());
    tx.sign(master);
    const response = await exchangePayer(tx).expect(401);
    expect(response.body).toMatchObject({ code: 'INSUFFICIENT_SIGNER_WEIGHT', requiredWeight: 1, providedWeight: 0 });
  });

  it('answers 503 when Horizon is unavailable instead of falling back to the master key', async () => {
    const master = Keypair.random();
    vi.spyOn(stellarService, 'loadAccountAuthState')
      .mockRejectedValue(new HorizonUnavailableError(new Error('timeout')));
    const tx = await challenge(master.publicKey());
    tx.sign(master);
    const response = await exchangePayer(tx).expect(503);
    expect(response.body.code).toBe('HORIZON_UNAVAILABLE');
    expect(response.body.token).toBeUndefined();
  });
});

describe('account signer lookup', () => {
  afterEach(() => stellarService.clearAccountAuthCache());

  it('caches a lookup briefly', async () => {
    const account = Keypair.random().publicKey();
    const loadAccount = vi.spyOn(server, 'loadAccount').mockResolvedValue({
      thresholds: { med_threshold: 2 },
      signers: [{ key: account, weight: 1, type: 'ed25519_public_key' }],
    } as any);
    const first = await stellarService.loadAccountAuthState(account);
    expect(await stellarService.loadAccountAuthState(account)).toEqual(first);
    expect(first.medThreshold).toBe(2);
    expect(loadAccount).toHaveBeenCalledTimes(1);
  });

  it('treats only a 404 as an unfunded account', async () => {
    const account = Keypair.random().publicKey();
    vi.spyOn(server, 'loadAccount').mockRejectedValueOnce(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
    await expect(stellarService.loadAccountAuthState(account)).rejects.toBeInstanceOf(HorizonUnavailableError);
    vi.spyOn(server, 'loadAccount').mockRejectedValueOnce({ response: { status: 404 } });
    expect((await stellarService.loadAccountAuthState(account)).exists).toBe(false);
  });
});
