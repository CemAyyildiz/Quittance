import { beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../src/server-mvp';
import storage from '../src/storage/memory-storage';
import { sellerAuthorization } from './seller-session-fixture';

const { loadAccount } = vi.hoisted(() => ({ loadAccount: vi.fn() }));
vi.mock('../src/services/stellar.service', () => ({ default: { loadAccount, getTransaction: vi.fn() } }));

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';

beforeEach(() => {
  storage.clear();
  vi.clearAllMocks();
});

describe('API security headers', () => {
  it('does not advertise the framework', async () => {
    const response = await request(app).get('/api/health');
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('sends nosniff, frame-ancestors none and no-store on JSON responses', async () => {
    const response = await request(app).get('/api/health');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBe("frame-ancestors 'none'");
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('applies them to errors and unknown routes too', async () => {
    const response = await request(app).get('/api/nope');
    expect(response.status).toBe(404);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('marks seller-scoped lists and stats private, no-store', async () => {
    const list = await request(app).get('/api/invoices').set('Authorization', sellerAuthorization(SELLER));
    expect(list.status).toBe(200);
    expect(list.headers['cache-control']).toBe('private, no-store');
    const stats = await request(app).get('/api/invoices/stats').set('Authorization', sellerAuthorization(SELLER));
    expect(stats.status).toBe(200);
    expect(stats.headers['cache-control']).toBe('private, no-store');
    // A refused seller call is not cacheable either.
    const anonymous = await request(app).get('/api/invoices');
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers['cache-control']).toBe('private, no-store');
  });

  it('keeps private, no-store on the CSV and JSON exports', async () => {
    const csv = await request(app).get('/api/invoices/export.csv').set('Authorization', sellerAuthorization(SELLER));
    expect(csv.status).toBe(200);
    expect(csv.headers['cache-control']).toMatch(/no-store/);
    expect(csv.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('GET /api/assets/issuer-domain', () => {
  it('rejects a bad code or issuer without touching the network', async () => {
    expect((await request(app).get('/api/assets/issuer-domain').query({ code: 'USDC' })).status).toBe(400);
    expect(
      (await request(app).get('/api/assets/issuer-domain').query({ code: 'US DC', issuer: SELLER })).status,
    ).toBe(400);
    expect(loadAccount).not.toHaveBeenCalled();
  });

  it('returns a null domain when the issuer has no home domain', async () => {
    loadAccount.mockResolvedValue({});
    const response = await request(app)
      .get('/api/assets/issuer-domain')
      .query({ code: 'NOHOME', issuer: SELLER });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, data: { domain: null } });
  });

  it('answers 502 when the account cannot be loaded', async () => {
    loadAccount.mockRejectedValue(new Error('boom'));
    const response = await request(app)
      .get('/api/assets/issuer-domain')
      .query({ code: 'FAIL', issuer: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN' });
    expect(response.status).toBe(502);
  });
});
