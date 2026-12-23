/**
 * error-envelope.test.ts (issue #1312)
 *
 * Every API route must return one stable error envelope
 * `{ success: false, code, error, requestId, details? }` and must never echo
 * internal dependency error text to the client.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'http';
import { API_ERROR_REGISTRY } from '../src/utils/api-errors';
import { createSellerSessionToken } from '../src/http/seller-session';

const { default: app } = await import('../src/server-mvp');
const { default: invoiceService } = await import('../src/services/invoice-memory.service');
const { default: memoryStorage } = await import('../src/storage/memory-storage');

const SELLER = 'GC4VWBK5QSJCBSRWIZJYWCF2SJAPCKU3OFHH4XK7ZBTZ5HCK7VYLU6FL';
const SESSION_SECRET = 'envelope-test-secret';
const AUTH_HEADER = { authorization: `Bearer ${createSellerSessionToken(SELLER, { secret: SESSION_SECRET })}` };

let server: Server;
let baseUrl: string;

async function call(
  method: 'GET' | 'POST',
  urlPath: string,
  options: { body?: unknown; rawBody?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    headers['content-type'] = headers['content-type'] ?? 'application/json';
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${baseUrl}${urlPath}`, { method, headers, body });
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

beforeEach(async () => {
  process.env.SELLER_SESSION_SECRET = SESSION_SECRET;
  memoryStorage.clear();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('API error envelope', () => {
  it('hides internal error text and echoes the requestId', async () => {
    vi.spyOn(invoiceService, 'createInvoice').mockRejectedValue(
      new Error(
        'connect failed for postgres://admin:supersecret@db.internal:5432/quittance for payer@example.com',
      ),
    );

    const { status, body, headers } = await call('POST', '/api/invoices', {
      headers: { ...AUTH_HEADER, 'x-request-id': 'req-1312-test' },
      body: { amount: 10, sellerPublicKey: SELLER },
    });

    expect(status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(body.error).toBe('Internal server error');
    expect(body.requestId).toBe('req-1312-test');
    expect(headers.get('x-request-id')).toBe('req-1312-test');

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('supersecret');
    expect(serialized).not.toContain('db.internal');
    expect(serialized).not.toContain('postgres://');
    expect(serialized).not.toContain('payer@example.com');
  });

  it('handles a thrown value that is not an Error', async () => {
    vi.spyOn(invoiceService, 'createInvoice').mockRejectedValue('raw secret text');

    const { status, body } = await call('POST', '/api/invoices', {
      headers: AUTH_HEADER,
      body: { amount: 10, sellerPublicKey: SELLER },
    });

    expect(status).toBe(500);
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(body.requestId).toEqual(expect.any(String));
    expect(JSON.stringify(body)).not.toContain('raw secret text');
  });

  it('keeps Zod field paths under details', async () => {
    const { status, body, headers } = await call('POST', '/api/invoices', {
      headers: AUTH_HEADER,
      body: { amount: -5, sellerPublicKey: 'bad' },
    });

    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(body.requestId).toBe(headers.get('x-request-id'));
    expect(Array.isArray(body.details.amount)).toBe(true);
    expect(Array.isArray(body.details.sellerPublicKey)).toBe(true);
  });

  it('returns a coded 400 for a malformed JSON body', async () => {
    const { status, body } = await call('POST', '/api/invoices', {
      rawBody: '{"amount": ',
    });

    expect(status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.code).toBe('MALFORMED_JSON');
    expect(body.requestId).toEqual(expect.any(String));
  });

  it('returns a coded 404 with requestId for an unknown route', async () => {
    const { status, body } = await call('GET', '/api/does-not-exist');

    expect(status).toBe(404);
    expect(body.code).toBe('ENDPOINT_NOT_FOUND');
    expect(body.requestId).toEqual(expect.any(String));
  });

  it('keeps the existing INVOICE_NOT_FOUND code', async () => {
    const { status, body } = await call('GET', '/api/invoices/does-not-exist');

    expect(status).toBe(404);
    expect(body.code).toBe('INVOICE_NOT_FOUND');
    expect(body.requestId).toEqual(expect.any(String));
  });
});

describe('error registry vs OpenAPI', () => {
  it('lists every registry code in openapi-mvp.yaml', () => {
    const yamlPath = path.resolve(__dirname, '..', 'openapi-mvp.yaml');
    const yaml = fs.readFileSync(yamlPath, 'utf8');

    for (const code of Object.keys(API_ERROR_REGISTRY)) {
      expect(yaml, `missing code ${code} in openapi-mvp.yaml`).toContain(code);
    }
  });
});
