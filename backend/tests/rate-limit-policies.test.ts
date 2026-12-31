import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryRateLimitStore,
  RedisRateLimitStore,
  REDIS_SLIDING_WINDOW_SCRIPT,
  anchorRestoreRateLimit,
  anonymousReadRateLimit,
  clearRateLimitStore,
  emailSendRateLimit,
  getRateLimitStore,
  invoiceVerifyRateLimit,
  rateLimitClientAddress,
  rateLimitStub,
  sellerCreateRateLimit,
  setRateLimitStore,
  type RedisLikeClient,
} from '../src/middleware/rate-limit-stub';
import { setConfigForTests } from '../src/config/env';

const SELLER_A = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const SELLER_B = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const SELLER_C = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';

function mockRes() {
  const res: any = {
    headers: {} as Record<string, string>,
    set(name: string, value: string) {
      res.headers[name] = value;
      return res;
    },
    statusCode: 200,
    body: undefined as any,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(body: unknown) {
      res.body = body;
      return res;
    },
  };
  return res;
}

function req(overrides: Record<string, any> = {}) {
  return {
    ip: '203.0.113.10',
    socket: { remoteAddress: undefined },
    path: '/api/invoices',
    params: {},
    body: {},
    headers: {},
    ...overrides,
  } as any;
}

beforeEach(() => {
  setRateLimitStore(null);
  clearRateLimitStore();
  setConfigForTests({});
});

afterEach(() => {
  setRateLimitStore(null);
  setConfigForTests({});
  vi.useRealTimers();
});

describe('rate limit stores and failure policy', () => {
  it('uses the in-memory store without opening Redis when REDIS_URL is unset', () => {
    expect(getRateLimitStore()).toBeInstanceOf(InMemoryRateLimitStore);
  });

  it('implements increment(key, windowMs) with a sliding window', () => {
    let now = 1_000_000;
    const store = new InMemoryRateLimitStore(100, () => now);
    expect(store.increment('k', 1000).count).toBe(1);
    now += 400;
    expect(store.increment('k', 1000).count).toBe(2);
    now += 700; // first entry has left the window
    expect(store.increment('k', 1000).count).toBe(2);
  });

  it('runs one atomic Lua script on Redis and parses the count', async () => {
    const calls: any[][] = [];
    const client: RedisLikeClient = {
      async eval(script, numKeys, ...args) {
        calls.push([script, numKeys, ...args]);
        return 3;
      },
    };
    const store = new RedisRateLimitStore(client);
    const result = await store.increment('rl:key', 5000);
    expect(result.count).toBe(3);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(REDIS_SLIDING_WINDOW_SCRIPT);
    expect(calls[0][1]).toBe(1);
    expect(calls[0][2]).toBe('rl:key');
  });

  it('follows allow/deny failure policy and logs once per interval', async () => {
    let now = 10_000;
    const logs: Array<{ message: string; meta: Record<string, unknown> }> = [];
    const failing: RedisLikeClient = {
      async eval() {
        throw new Error('connect ECONNREFUSED');
      },
    };
    const allowStore = new RedisRateLimitStore(failing, {
      failurePolicy: 'allow',
      errorLogIntervalMs: 60_000,
      onError: (message, meta) => logs.push({ message, meta }),
      now: () => now,
    });
    await expect(allowStore.increment('a', 1000)).resolves.toMatchObject({ count: 0, unavailable: true });
    await allowStore.increment('a', 1000);
    await allowStore.increment('a', 1000);
    expect(logs).toHaveLength(1);
    now += 60_000;
    await allowStore.increment('a', 1000);
    expect(logs).toHaveLength(2);

    const denyStore = new RedisRateLimitStore(failing, { failurePolicy: 'deny', now: () => now });
    await expect(denyStore.increment('a', 1000)).rejects.toThrow(/unavailable/i);
  });

  it('preserves standard RateLimit headers and Retry-After on rejection', () => {
    const middleware = rateLimitStub({ windowMs: 60_000, maxRequests: 1 });
    const request = req({ ip: '203.0.113.20' });
    const first = mockRes();
    const next = vi.fn();
    middleware(request, first, next);
    expect(first.headers['RateLimit-Limit']).toBe('1');
    expect(first.headers['RateLimit-Remaining']).toBe('0');
    expect(first.headers['RateLimit-Reset']).toMatch(/^\d+$/);
    expect(first.headers['X-RateLimit-Limit']).toBe('1');

    const second = mockRes();
    middleware(request, second, next);
    expect(second.statusCode).toBe(429);
    expect(second.headers['Retry-After']).toMatch(/^\d+$/);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not double a burst straddling a fixed window boundary', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:59.500Z'));
    const middleware = rateLimitStub({ windowMs: 60_000, maxRequests: 2 });
    const request = req({ ip: '203.0.113.21' });
    const next = vi.fn();
    middleware(request, mockRes(), next);
    vi.advanceTimersByTime(700); // still inside the sliding window
    middleware(request, mockRes(), next);
    const third = mockRes();
    middleware(request, third, next);
    expect(third.statusCode).toBe(429);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('buckets IPv6 clients by /64 prefix', () => {
    expect(rateLimitClientAddress('2001:db8:abcd:12::1')).toBe('2001:db8:abcd:12::/64');
    expect(rateLimitClientAddress('2001:db8:abcd:12::ffff')).toBe('2001:db8:abcd:12::/64');
    expect(rateLimitClientAddress('::ffff:198.51.100.7')).toBe('198.51.100.7');
  });

  it('ignores spoofed X-Forwarded-For when req.ip is the direct peer', () => {
    const middleware = rateLimitStub({ windowMs: 60_000, maxRequests: 1 });
    const next = vi.fn();
    middleware(req({ ip: '198.51.100.1', headers: { 'x-forwarded-for': '1.1.1.1' } }), mockRes(), next);
    const second = mockRes();
    middleware(req({ ip: '198.51.100.1', headers: { 'x-forwarded-for': '2.2.2.2' } }), second, next);
    expect(second.statusCode).toBe(429);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not consume a bucket for health probes', () => {
    const middleware = rateLimitStub({ windowMs: 60_000, maxRequests: 1, keyPrefix: 'client' });
    const next = vi.fn();
    for (const path of ['/api/health', '/api/health/live', '/api/health/ready']) {
      for (let i = 0; i < 3; i += 1) {
        const res = mockRes();
        middleware(req({ path, ip: '198.51.100.9' }), res, next);
        expect(res.statusCode).toBe(200);
      }
    }
    expect(next).toHaveBeenCalledTimes(9);
  });
});

describe('rate limit route policies', () => {
  it('limits invoice create per account and per client', () => {
    const middleware = sellerCreateRateLimit({ windowMs: 60_000, maxRequests: 1, perClientMaxRequests: 2 });
    const next = vi.fn();
    const a = req({ body: { sellerPublicKey: SELLER_A }, ip: '203.0.113.31' });
    middleware(a, mockRes(), next);
    const a2 = mockRes();
    middleware(a, a2, next);
    expect(a2.statusCode).toBe(429);
    expect(a2.body.code).toBe('SELLER_RATE_LIMITED');

    const b = req({ body: { sellerPublicKey: SELLER_B }, ip: '203.0.113.31' });
    const bRes = mockRes();
    middleware(b, bRes, next);
    expect(bRes.statusCode).toBe(200);

    const c = req({ body: { sellerPublicKey: SELLER_C }, ip: '203.0.113.32' });
    const cRes = mockRes();
    middleware(c, cRes, next);
    expect(cRes.statusCode).toBe(200);
  });

  it('limits verify per client and per invoice with distinct codes and no cross-client lockout', () => {
    const middleware = invoiceVerifyRateLimit({
      windowMs: 60_000,
      perClientMaxRequests: 2,
      perInvoiceMaxRequests: 4,
    });
    const next = vi.fn();
    const attacker = req({ params: { id: 'inv-1' }, ip: '203.0.113.41' });
    middleware(attacker, mockRes(), next);
    middleware(attacker, mockRes(), next);
    const blocked = mockRes();
    middleware(attacker, blocked, next);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.body.code).toBe('CLIENT_RATE_LIMITED');

    // Another client can still verify the same invoice: the per-invoice bucket
    // is separate and larger than one client's quota.
    const payer = req({ params: { id: 'inv-1' }, ip: '203.0.113.42' });
    const payerRes = mockRes();
    middleware(payer, payerRes, next);
    expect(payerRes.statusCode).toBe(200);

    // Filling the per-invoice bucket rejects with a distinct code.
    const middle = invoiceVerifyRateLimit({
      windowMs: 60_000,
      perClientMaxRequests: 100,
      perInvoiceMaxRequests: 1,
    });
    const midNext = vi.fn();
    const first = mockRes();
    middle(req({ params: { id: 'inv-2' }, ip: '203.0.113.43' }), first, midNext);
    const second = mockRes();
    middle(req({ params: { id: 'inv-2' }, ip: '203.0.113.44' }), second, midNext);
    expect(second.statusCode).toBe(429);
    expect(second.body.code).toBe('INVOICE_VERIFY_RATE_LIMITED');
  });

  it('applies anonymous read and email send policies', () => {
    const anon = anonymousReadRateLimit({ windowMs: 60_000, maxRequests: 1 });
    const next = vi.fn();
    const r = req({ ip: '203.0.113.51', path: '/api/invoices/1' });
    const first = mockRes();
    anon(r, first, next);
    expect(first.headers['RateLimit-Limit']).toBe('1');
    const second = mockRes();
    anon(r, second, next);
    expect(second.statusCode).toBe(429);

    const email = emailSendRateLimit({ windowMs: 60_000, maxRequests: 1 });
    const emailReq = req({ sellerAccount: SELLER_A, ip: '203.0.113.52', path: '/api/invoices/1/send' });
    const e1 = mockRes();
    email(emailReq, e1, next);
    expect(e1.statusCode).toBe(200);
    const e2 = mockRes();
    email(emailReq, e2, next);
    expect(e2.statusCode).toBe(429);
  });
});

describe('rate limit failure policy on routes', () => {
  const brokenStore = {
    increment() {
      throw new Error('connect ECONNREFUSED');
    },
  };
  const unavailableStore = {
    async increment() {
      return { count: 0, resetAt: Date.now() + 1000, unavailable: true };
    },
  };

  it('answers 503 and never reaches the handler when the store fails in production', async () => {
    setConfigForTests({ NODE_ENV: 'production', FRONTEND_URL: 'https://app.example.com' });
    for (const store of [brokenStore, unavailableStore]) {
      for (const middleware of [
        invoiceVerifyRateLimit({ store }),
        sellerCreateRateLimit({ store }),
        anonymousReadRateLimit({ store }),
        emailSendRateLimit({ store }),
        anchorRestoreRateLimit({ store }),
        rateLimitStub({ store }),
      ]) {
        const res = mockRes();
        const next = vi.fn();
        middleware(req({ params: { id: 'inv-1' }, body: { sellerPublicKey: SELLER_A } }), res, next);
        await new Promise((resolve) => setImmediate(resolve));
        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(503);
        expect(res.body).toMatchObject({ success: false, code: 'RATE_LIMIT_UNAVAILABLE' });
      }
    }
  });

  it('lets the request through outside production, where the default is allow', async () => {
    for (const store of [brokenStore, unavailableStore]) {
      const res = mockRes();
      const next = vi.fn();
      invoiceVerifyRateLimit({ store })(req({ params: { id: 'inv-1' } }), res, next);
      await new Promise((resolve) => setImmediate(resolve));
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
    }
  });

  it('keeps the anchor restore limit at 5 per minute per invoice and client, always on', () => {
    setConfigForTests({ SELLER_RATE_LIMIT_ENABLED: 'false' });
    const middleware = anchorRestoreRateLimit();
    for (let i = 0; i < 5; i += 1) {
      const next = vi.fn();
      middleware(req({ params: { id: 'inv-9' } }), mockRes(), next);
      expect(next).toHaveBeenCalledTimes(1);
    }
    const limited = mockRes();
    const blocked = vi.fn();
    middleware(req({ params: { id: 'inv-9' } }), limited, blocked);
    expect(blocked).not.toHaveBeenCalled();
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['Retry-After']).toMatch(/^\d+$/);

    const other = vi.fn();
    middleware(req({ params: { id: 'inv-9' }, ip: '203.0.113.77' }), mockRes(), other);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('switches the seller-scoped policies off with SELLER_RATE_LIMIT_ENABLED=false', () => {
    setConfigForTests({ SELLER_RATE_LIMIT_ENABLED: 'false' });
    for (const middleware of [
      invoiceVerifyRateLimit({ maxRequests: 1 }),
      anonymousReadRateLimit({ maxRequests: 1 }),
      emailSendRateLimit({ maxRequests: 1 }),
    ]) {
      for (let i = 0; i < 3; i += 1) {
        const next = vi.fn();
        middleware(req({ params: { id: 'inv-1' } }), mockRes(), next);
        expect(next).toHaveBeenCalledTimes(1);
      }
    }
  });
});
