/**
 * request-logging.test.ts (#1278)
 *
 * The middleware on a tiny standalone app: one line per request with route
 * pattern, status, duration and size; streaming responses measured until they
 * end; client-aborted requests logged with `aborted: true`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { requestId } from '../src/middleware/request-id';
import { requestLogging } from '../src/middleware/request-logging';
import { metrics, resetMetrics } from '../src/utils/metrics';

let lines: Record<string, any>[] = [];

const app = express();
app.use(requestId);
app.use(requestLogging);
app.get('/items/:id', (req, res) => {
  res.locals.account = 'GACCOUNT';
  res.json({ id: req.params.id });
});
app.get('/sse', (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write('data: 1\n\n');
  setTimeout(() => res.end('data: 2\n\n'), 60);
});
app.get('/hang', () => {
  /* never responds */
});

const requestLines = () => lines.filter((l) => l.message === 'request completed');

beforeEach(() => {
  lines = [];
  resetMetrics();
  const capture = (chunk: unknown) => {
    for (const l of String(chunk).split('\n')) if (l.startsWith('{')) lines.push(JSON.parse(l));
    return true;
  };
  vi.spyOn(process.stdout, 'write').mockImplementation(capture as any);
  vi.spyOn(process.stderr, 'write').mockImplementation(capture as any);
});

afterEach(() => vi.restoreAllMocks());

describe('request logging middleware', () => {
  it('logs one structured line with route pattern, status, size and account', async () => {
    await request(app).get('/items/inv_123').set('x-request-id', 'rid-1');
    const [line] = requestLines();
    expect(requestLines()).toHaveLength(1);
    expect(line).toMatchObject({
      level: 'info',
      requestId: 'rid-1',
      method: 'GET',
      route: '/items/:id',
      status: 200,
      account: 'GACCOUNT',
    });
    expect(line.responseBytes).toBe(Buffer.byteLength(JSON.stringify({ id: 'inv_123' })));
    expect(typeof line.durationMs).toBe('number');
    expect(JSON.stringify(line)).not.toContain('inv_123');
  });

  it('groups unknown paths under "unmatched"', async () => {
    await request(app).get('/nope/42');
    expect(requestLines()[0]).toMatchObject({ route: 'unmatched', status: 404, level: 'warn' });
  });

  it('measures a streaming response until it ends, not when headers are sent', async () => {
    await request(app).get('/sse');
    const [line] = requestLines();
    expect(line.durationMs).toBeGreaterThanOrEqual(50);
    expect(line.responseBytes).toBe(Buffer.byteLength('data: 1\n\ndata: 2\n\n'));
  });

  it('logs client-aborted requests with aborted: true', async () => {
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => {
      const req = http.get({ port, path: '/hang' });
      req.on('error', () => resolve());
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 30);
    });
    await vi.waitFor(() => expect(requestLines()).toHaveLength(1));
    server.close();
    expect(requestLines()[0]).toMatchObject({ route: '/hang', aborted: true });
    expect(metrics.httpAborted.value({ method: 'GET', route: '/hang' })).toBe(1);
    expect(metrics.httpRequests.value({ method: 'GET', route: '/hang', status_class: '2xx' })).toBe(0);
  });
});
