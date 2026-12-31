/**
 * The store-backed limiter as wired into the app (issue #1210): public
 * invoice reads are limited per client, a spoofed X-Forwarded-For does not
 * move a client to a fresh bucket, and health probes stay free.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from 'http';

delete process.env.TRUST_PROXY;
delete process.env.SELLER_RATE_LIMIT_ENABLED;
delete process.env.REDIS_URL;

const { default: app } = await import('../src/app');
const { clearRateLimitStore, getRateLimitStore, InMemoryRateLimitStore } = await import(
  '../src/middleware/rate-limit-stub'
);

let server: Server;
let baseUrl: string;

beforeEach(async () => {
  clearRateLimitStore();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function read(path: string, forwardedFor?: string) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {},
  });
  await response.arrayBuffer();
  return response;
}

describe('rate limits wired into the app', () => {
  it('opens no Redis connection without REDIS_URL', () => {
    expect(getRateLimitStore()).toBeInstanceOf(InMemoryRateLimitStore);
  });

  it.each([
    ['invoice read', '/api/invoices/11111111-1111-4111-8111-111111111111'],
    ['payment info', '/api/invoices/11111111-1111-4111-8111-111111111111/payment-info'],
  ])('limits the public %s per client and ignores a spoofed X-Forwarded-For', async (_name, path) => {
    for (let i = 0; i < 120; i += 1) {
      const response = await read(path, `198.51.100.${i % 250}`);
      expect(response.status).not.toBe(429);
      expect(response.headers.get('RateLimit-Limit')).toBe('120');
    }
    const limited = await read(path, '203.0.113.200');
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(limited.headers.get('RateLimit-Remaining')).toBe('0');
  });

  it('never charges health probes', async () => {
    for (let i = 0; i < 130; i += 1) {
      expect((await read('/api/health')).status).toBe(200);
    }
  });
});
