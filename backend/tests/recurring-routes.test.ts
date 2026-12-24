import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import app from '../src/server-mvp';
import { sellerAuthorization } from './seller-session-fixture';

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';

const TOKEN = 'recurring-sync-test-token';

afterEach(() => {
  delete process.env.RECURRING_SYNC_TOKEN;
  delete process.env.RECURRING_CONTRACT_ID;
});

describe('POST /api/recurring/sync', () => {
  it('refuses callers without the operator token', async () => {
    await request(app).post('/api/recurring/sync').send({ startLedger: 1 }).expect(401);
    process.env.RECURRING_SYNC_TOKEN = TOKEN;
    await request(app).post('/api/recurring/sync').send({ startLedger: 1 }).expect(401);
    await request(app)
      .post('/api/recurring/sync')
      .set('Authorization', 'Bearer wrong-token')
      .send({ startLedger: 1 })
      .expect(401);
  });

  it('needs a configured contract and ignores any contract in the body', async () => {
    process.env.RECURRING_SYNC_TOKEN = TOKEN;
    const response = await request(app)
      .post('/api/recurring/sync')
      .set('Authorization', `Bearer ${TOKEN}`)
      .send({ startLedger: 1, contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })
      .expect(503);
    expect(response.body.success).toBe(false);
  });

  it('validates startLedger and bounds the page size', async () => {
    process.env.RECURRING_SYNC_TOKEN = TOKEN;
    process.env.RECURRING_CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    const sync = (body: unknown) =>
      request(app).post('/api/recurring/sync').set('Authorization', `Bearer ${TOKEN}`).send(body as object);
    await sync({}).expect(400);
    await sync({ startLedger: 0 }).expect(400);
    await sync({ startLedger: 1, limit: 0 }).expect(400);
    await sync({ startLedger: 1, limit: 201 }).expect(400);
  });
});

describe('GET /api/recurring/subscriptions', () => {
  it('requires a seller session', async () => {
    const anonymous = await request(app).get('/api/recurring/subscriptions').query({ sellerPublicKey: SELLER });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.code).toBe('SESSION_REQUIRED');
    // The operator token is not a seller session.
    process.env.RECURRING_SYNC_TOKEN = TOKEN;
    await request(app).get('/api/recurring/subscriptions').set('Authorization', `Bearer ${TOKEN}`).expect(401);
  });

  it('lists the session seller\'s subscriptions', async () => {
    const response = await request(app)
      .get('/api/recurring/subscriptions')
      .set('Authorization', sellerAuthorization(SELLER))
      .expect(200);
    expect(response.body.success).toBe(true);
    expect(Array.isArray(response.body.data)).toBe(true);
  });
});
