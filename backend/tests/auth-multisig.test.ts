/**
 * Multisig seller authentication (issue #1206).
 *
 * Horizon is stubbed through `setAccountAuthLoader` so the cases stay offline:
 * 2-of-3 success, 1-of-3 rejection, zero-weight master key, duplicate
 * signatures, and an unfunded account.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

import app from '../src/server-mvp';
import { server } from '../src/config/stellar';
import {
  clearConsumedChallenges,
  setAccountAuthLoader,
} from '../src/services/auth.service';
import stellarService, {
  HorizonUnavailableError,
  type AccountAuthState,
} from '../src/services/stellar.service';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';

const NETWORK = Networks.TESTNET;

function ed25519(key: string, weight: number) {
  return { key, weight, type: 'ed25519_public_key' };
}

async function issueChallenge(account: string): Promise<string> {
  const response = await request(app)
    .get('/api/auth/challenge')
    .query({ account })
    .expect(200);
  expect(response.body.transaction).toEqual(expect.any(String));
  return response.body.transaction as string;
}

function decode(xdr: string): Transaction {
  return TransactionBuilder.fromXDR(xdr, NETWORK) as Transaction;
}

async function exchange(xdr: string) {
  return request(app).post('/api/auth/token').send({ transaction: xdr });
}

beforeEach(() => {
  clearRateLimitStore();
  clearConsumedChallenges();
  setAccountAuthLoader(null);
});

afterEach(() => {
  setAccountAuthLoader(null);
  clearConsumedChallenges();
});

describe('multisig seller authentication', () => {
  it('accepts a 2-of-3 challenge and records the authenticated signers', async () => {
    const master = Keypair.random();
    const signerB = Keypair.random();
    const signerC = Keypair.random();
    const state: AccountAuthState = {
      exists: true,
      medThreshold: 2,
      signers: [
        ed25519(master.publicKey(), 1),
        ed25519(signerB.publicKey(), 1),
        ed25519(signerC.publicKey(), 1),
      ],
    };
    setAccountAuthLoader(async () => state);

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(master, signerB);

    const response = await exchange(tx.toXDR());
    expect(response.status).toBe(200);
    expect(response.body.account).toBe(master.publicKey());
    expect(response.body.signers).toEqual(
      expect.arrayContaining([master.publicKey(), signerB.publicKey()]),
    );
    expect(response.body.signers).toHaveLength(2);

    const session = await request(app)
      .get('/api/auth/session')
      .set('Authorization', `Bearer ${response.body.token}`)
      .expect(200);
    expect(session.body.account).toBe(master.publicKey());
    expect(session.body.signers).toEqual(
      expect.arrayContaining([master.publicKey(), signerB.publicKey()]),
    );
  });

  it('rejects a 1-of-3 challenge with required and provided weight', async () => {
    const master = Keypair.random();
    const signerB = Keypair.random();
    const signerC = Keypair.random();
    setAccountAuthLoader(async () => ({
      exists: true,
      medThreshold: 2,
      signers: [
        ed25519(master.publicKey(), 1),
        ed25519(signerB.publicKey(), 1),
        ed25519(signerC.publicKey(), 1),
      ],
    }));

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(signerB);

    const response = await exchange(tx.toXDR());
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('INSUFFICIENT_SIGNER_WEIGHT');
    expect(response.body.requiredWeight).toBe(2);
    expect(response.body.providedWeight).toBe(1);
    expect(response.body.canCollectMoreSignatures).toBe(true);
  });

  it('accepts a challenge that is signed incrementally after an under-weight attempt', async () => {
    const master = Keypair.random();
    const signerB = Keypair.random();
    const signerC = Keypair.random();
    setAccountAuthLoader(async () => ({
      exists: true,
      medThreshold: 2,
      signers: [
        ed25519(master.publicKey(), 1),
        ed25519(signerB.publicKey(), 1),
        ed25519(signerC.publicKey(), 1),
      ],
    }));

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(signerB);
    const first = await exchange(tx.toXDR());
    expect(first.status).toBe(401);
    expect(first.body.canCollectMoreSignatures).toBe(true);

    tx.sign(signerC);
    const second = await exchange(tx.toXDR());
    expect(second.status).toBe(200);
    expect(second.body.signers).toEqual(
      expect.arrayContaining([signerB.publicKey(), signerC.publicKey()]),
    );
  });

  it('rejects a master key whose weight is 0 when it signs alone', async () => {
    const master = Keypair.random();
    const signerB = Keypair.random();
    setAccountAuthLoader(async () => ({
      exists: true,
      medThreshold: 1,
      signers: [
        ed25519(master.publicKey(), 0),
        ed25519(signerB.publicKey(), 1),
      ],
    }));

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(master);

    const response = await exchange(tx.toXDR());
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('INSUFFICIENT_SIGNER_WEIGHT');
    expect(response.body.requiredWeight).toBe(1);
    expect(response.body.providedWeight).toBe(0);
  });

  it('counts duplicate signatures from the same signer once', async () => {
    const master = Keypair.random();
    const signerB = Keypair.random();
    const signerC = Keypair.random();
    setAccountAuthLoader(async () => ({
      exists: true,
      medThreshold: 2,
      signers: [
        ed25519(master.publicKey(), 1),
        ed25519(signerB.publicKey(), 1),
        ed25519(signerC.publicKey(), 1),
      ],
    }));

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(signerB);
    const signerBSignature = tx.signatures[tx.signatures.length - 1];
    tx.signatures.push(signerBSignature);

    const duplicateOnly = await exchange(tx.toXDR());
    expect(duplicateOnly.status).toBe(401);
    expect(duplicateOnly.body.code).toBe('INSUFFICIENT_SIGNER_WEIGHT');
    expect(duplicateOnly.body.providedWeight).toBe(1);

    tx.sign(signerC);
    const accepted = await exchange(tx.toXDR());
    expect(accepted.status).toBe(200);
    expect(accepted.body.signers).toEqual(
      expect.arrayContaining([signerB.publicKey(), signerC.publicKey()]),
    );
  });

  it('falls back to master-key verification when the account is not on the ledger', async () => {
    const master = Keypair.random();
    setAccountAuthLoader(async () => ({
      exists: false,
      medThreshold: 0,
      signers: [],
    }));

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(master);

    const response = await exchange(tx.toXDR());
    expect(response.status).toBe(200);
    expect(response.body.account).toBe(master.publicKey());
    expect(response.body.signers).toEqual([master.publicKey()]);
  });

  it('ignores pre-authorized transaction and hash(x) signers for weight', async () => {
    const master = Keypair.random();
    const extra = Keypair.random();
    setAccountAuthLoader(async () => ({
      exists: true,
      medThreshold: 2,
      signers: [
        ed25519(master.publicKey(), 1),
        { key: 'T' + 'A'.repeat(55), weight: 2, type: 'preauth_tx' },
        { key: 'X' + 'A'.repeat(55), weight: 2, type: 'sha256_hash' },
        ed25519(extra.publicKey(), 1),
      ],
    }));

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(master);

    const response = await exchange(tx.toXDR());
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('INSUFFICIENT_SIGNER_WEIGHT');
    expect(response.body.providedWeight).toBe(1);
    expect(response.body.requiredWeight).toBe(2);
  });

  it('requires at least one valid signature when the medium threshold is 0', async () => {
    const master = Keypair.random();
    setAccountAuthLoader(async () => ({
      exists: true,
      medThreshold: 0,
      signers: [ed25519(master.publicKey(), 1)],
    }));

    const unsigned = await exchange(await issueChallenge(master.publicKey()));
    expect(unsigned.status).toBe(401);
    expect(unsigned.body.code).toBe('INVALID_CHALLENGE');

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(master);
    const signed = await exchange(tx.toXDR());
    expect(signed.status).toBe(200);
  });

  it('returns 503 when Horizon is unavailable instead of falling back to the master key', async () => {
    const master = Keypair.random();
    setAccountAuthLoader(async () => {
      throw new HorizonUnavailableError(new Error('connect timeout'));
    });

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(master);

    const response = await exchange(tx.toXDR());
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('HORIZON_UNAVAILABLE');
  });

  it('uses the ledger signer set at token exchange, not at challenge issue', async () => {
    const master = Keypair.random();
    const signerB = Keypair.random();
    let state: AccountAuthState = {
      exists: true,
      medThreshold: 1,
      signers: [ed25519(master.publicKey(), 1), ed25519(signerB.publicKey(), 1)],
    };
    setAccountAuthLoader(async () => state);

    const tx = decode(await issueChallenge(master.publicKey()));
    tx.sign(signerB);

    state = {
      exists: true,
      medThreshold: 1,
      signers: [ed25519(master.publicKey(), 1)],
    };

    const response = await exchange(tx.toXDR());
    expect(response.status).toBe(401);
    expect(response.body.code).toBe('INVALID_CHALLENGE');
  });
});

describe('account signer lookup cache', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    stellarService.clearAccountAuthCache();
  });

  it('reuses a brief per-account Horizon lookup', async () => {
    const account = Keypair.random().publicKey();
    const loadAccount = vi.spyOn(server, 'loadAccount').mockResolvedValue({
      thresholds: { med_threshold: 2 },
      signers: [{ key: account, weight: 1, type: 'ed25519_public_key' }],
    } as any);

    const first = await stellarService.loadAccountAuthState(account);
    const second = await stellarService.loadAccountAuthState(account);

    expect(first.medThreshold).toBe(2);
    expect(second).toEqual(first);
    expect(loadAccount).toHaveBeenCalledTimes(1);
  });
});
