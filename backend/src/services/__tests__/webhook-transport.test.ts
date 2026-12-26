// Regression tests for the hard deadline and response-byte cap in the webhook
// transport (issue #1258). Uses real local HTTP servers, including a server
// that sends headers and then drips bytes slowly.
import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import type { AddressInfo, Socket } from 'net';
import { sendWebhookRequest } from '../webhook-transport';

interface Fixture {
  url: string;
  sockets: Set<Socket>;
  close(): Promise<void>;
}

const fixtures: Fixture[] = [];

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<Fixture> {
  const sockets = new Set<Socket>();
  const server: Server = createServer(handler);
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const fixture: Fixture = {
    url: `http://127.0.0.1:${port}/hook`,
    sockets,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  fixtures.push(fixture);
  return fixture;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.close();
  }
});

describe('webhook transport deadlines and response caps', () => {
  it('aborts a dripping response at the hard deadline and cancels the socket', async () => {
    let started = false;
    let closed = false;
    let bytesWritten = 0;
    const fixture = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        started = true;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('.');
        bytesWritten += 1;
        const drip = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(drip);
            return;
          }
          res.write('.');
          bytesWritten += 1;
        }, 15);
        res.on('close', () => {
          clearInterval(drip);
          closed = true;
        });
      });
    });

    const startedAt = Date.now();
    const response = await sendWebhookRequest({
      url: fixture.url,
      headers: { 'content-type': 'application/json' },
      body: '{}',
      timeoutMs: 200,
      maxResponseBytes: 64 * 1024,
    });
    const elapsed = Date.now() - startedAt;

    expect(started).toBe(true);
    expect(response.ok).toBe(false);
    expect(response.error).toBe('timeout');
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(1000);
    // The server was still dripping when the client hung up.
    expect(bytesWritten).toBeGreaterThan(1);
    await waitFor(() => closed);
    expect(closed).toBe(true);
  });

  it('destroys a dripping response once the response-byte cap is exceeded', async () => {
    let closed = false;
    let bytesWritten = 0;
    const fixture = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        const chunk = Buffer.alloc(64, 'a');
        res.write(chunk);
        bytesWritten += chunk.length;
        const drip = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(drip);
            return;
          }
          res.write(chunk);
          bytesWritten += chunk.length;
        }, 10);
        res.on('close', () => {
          clearInterval(drip);
          closed = true;
        });
      });
    });

    const startedAt = Date.now();
    const response = await sendWebhookRequest({
      url: fixture.url,
      headers: { 'content-type': 'application/json' },
      body: '{}',
      timeoutMs: 5_000,
      maxResponseBytes: 256,
    });
    const elapsed = Date.now() - startedAt;

    expect(response.ok).toBe(false);
    expect(response.statusCode).toBe(200);
    expect(response.error).toBe('response_too_large');
    // Fails on the byte cap, well before the 5s deadline.
    expect(elapsed).toBeLessThan(1000);
    await waitFor(() => closed);
    expect(closed).toBe(true);
  });

  it('returns ok for a small response within the byte cap', async () => {
    const fixture = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
      });
    });

    const response = await sendWebhookRequest({
      url: fixture.url,
      headers: { 'content-type': 'application/json' },
      body: '{}',
      timeoutMs: 1_000,
      maxResponseBytes: 1024,
    });
    expect(response).toEqual({ ok: true, statusCode: 200 });
  });
});
