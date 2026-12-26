import { Keypair, Networks, TransactionBuilder, WebAuth } from '@stellar/stellar-sdk';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../src/server-mvp';
import { clearRateLimitStore } from '../src/middleware/rate-limit-stub';
import stellarService from '../src/services/stellar.service';
import {
  issueSellerToken, loadAuthConfig, UNFUNDED_ACCOUNT, verifySellerToken, type AuthConfig,
} from '../src/services/auth.service';

const config = loadAuthConfig({ VITEST: 'true' }, Networks.TESTNET) as AuthConfig;
const client = Keypair.random();

async function challenge() {
  const response = await request(app).get('/api/auth/challenge')
    .query({ account: client.publicKey() }).expect(200);
  expect(response.body.network_passphrase).toBe(Networks.TESTNET);
  return WebAuth.readChallengeTx(
    response.body.transaction, config.signer.publicKey(), Networks.TESTNET, config.domain, config.domain,
  ).tx;
}

describe('seller wallet authentication', () => {
  beforeEach(() => {
    clearRateLimitStore();
    // The test accounts are not on the ledger: the master key signs alone.
    vi.spyOn(stellarService, 'loadAccountAuthState').mockResolvedValue(UNFUNDED_ACCOUNT);
  });
  afterEach(() => vi.useRealTimers());

  it('exchanges a verified wallet signature for a session once', async () => {
    const tx = await challenge();
    expect(tx.sequence).toBe('0');
    tx.sign(client);
    const { body } = await request(app).post('/api/auth/token').send({ transaction: tx.toXDR() })
      .expect('Cache-Control', 'private, no-store').expect(200);
    await request(app).get('/api/auth/session').set('Authorization', `Bearer ${body.token}`)
      .expect(200, { account: client.publicKey() });
    const replay = await request(app).post('/api/auth/token').send({ transaction: tx.toXDR() })
      .expect(401);
    expect(replay.body.code).toBe('CHALLENGE_ALREADY_USED');
  });

  it('rejects missing, foreign and wrong-network signatures', async () => {
    const tx = await challenge();
    await request(app).post('/api/auth/token').send({ transaction: tx.toXDR() }).expect(401);
    tx.sign(Keypair.random());
    await request(app).post('/api/auth/token').send({ transaction: tx.toXDR() }).expect(401);
    const foreignChallenge = WebAuth.buildChallengeTx(
      config.signer, client.publicKey(), config.domain, 120, Networks.PUBLIC, config.domain,
    );
    const foreign = TransactionBuilder.fromXDR(foreignChallenge, Networks.PUBLIC);
    foreign.sign(client);
    await request(app).post('/api/auth/token').send({ transaction: foreign.toXDR() }).expect(401);
  });

  it('rejects an expired challenge and an altered envelope', async () => {
    const tx = await challenge();
    tx.sign(client);
    const xdr = tx.toXDR();
    await request(app).post('/api/auth/token').send({ transaction: `!${xdr.slice(1)}` }).expect(401);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Number(tx.timeBounds?.maxTime) * 1000);
    await request(app).post('/api/auth/token').send({ transaction: xdr }).expect(401);
  });

  it('requires bearer credentials and rate-limits the challenge endpoint', async () => {
    const missing = await request(app).get('/api/auth/session').expect(401);
    expect(missing.body.code).toBe('SESSION_REQUIRED');
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await request(app).get('/api/auth/challenge').query({ account: 'bad' }).expect(400);
    }
    await request(app).get('/api/auth/challenge').expect(429);
  });
});

describe('seller session tokens', () => {
  it('rejects a changed subject, expired token and token from another network', () => {
    const { token, expiresAt } = issueSellerToken(config, client.publicKey(), 1000);
    expect(verifySellerToken(config, token, 1000)).toBe(client.publicKey());
    const [header, payload, signature] = token.split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    claims.sub = Keypair.random().publicKey();
    const altered = Buffer.from(JSON.stringify(claims)).toString('base64url');
    expect(() => verifySellerToken(config, `${header}.${altered}.${signature}`, 1000))
      .toThrow('INVALID_SESSION');
    expect(() => verifySellerToken(config, token, expiresAt)).toThrow('EXPIRED_SESSION');
    expect(() => verifySellerToken({ ...config, network: Networks.PUBLIC }, token, 1000))
      .toThrow('INVALID_SESSION');
  });

  it('fails production startup configuration when secrets are absent', () => {
    expect(() => loadAuthConfig({ NODE_ENV: 'production' }, Networks.TESTNET))
      .toThrow('AUTH_SIGNING_SECRET');
    expect(() => loadAuthConfig({ NODE_ENV: 'production', VITEST: 'true' }, Networks.TESTNET))
      .toThrow('AUTH_SIGNING_SECRET');
  });

  it('never hands out test credentials for NODE_ENV=test alone', () => {
    expect(loadAuthConfig({ NODE_ENV: 'test' }, Networks.TESTNET)).toBeUndefined();
  });
});
