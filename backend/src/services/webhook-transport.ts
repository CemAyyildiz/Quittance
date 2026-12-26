// Low-level webhook HTTP transport (issue #1258).
//
// - Redirects are never followed: 3xx responses are treated as failures.
// - Every request has a hard wall-clock deadline (`timeoutMs`). The timer
//   destroys the request and response even when the peer keeps dripping bytes
//   or the socket stays busy, so a slow receiver cannot stall delivery.
// - Response bodies are read with a strict byte cap (`maxResponseBytes`);
//   exceeding it destroys the connection and fails with `response_too_large`.
// - When a pinned IP is supplied, the socket connects only to that IP while
//   the Host header and TLS servername keep the original hostname.
// - Tests may install a custom transport to reach a local receiver fixture.
import http from 'http';
import https from 'https';
import net from 'net';

export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;

export interface WebhookHttpRequest {
  url: string;
  pinnedIp?: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  /** Maximum response body bytes to read. Defaults to 64 KiB. */
  maxResponseBytes?: number;
}

export interface WebhookHttpResponse {
  ok: boolean;
  statusCode?: number;
  error?: string;
}

export type WebhookTransport = (
  request: WebhookHttpRequest,
) => Promise<WebhookHttpResponse>;

let customTransport: WebhookTransport | null = null;

/** Install a custom transport. Pass null to restore the real transport. */
export function setWebhookTransportForTests(
  transport: WebhookTransport | null,
): void {
  customTransport = transport;
}

function sendWithNode(request: WebhookHttpRequest): Promise<WebhookHttpResponse> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(request.url);
    } catch {
      resolve({ ok: false, error: 'invalid_url' });
      return;
    }

    const isHttps = target.protocol === 'https:';
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    const pin = request.pinnedIp;
    const family = pin ? net.isIP(pin) : 0;
    const connectHost = pin ?? hostname;

    const options: https.RequestOptions = {
      method: 'POST',
      host: connectHost,
      hostname: connectHost,
      port: target.port ? Number(target.port) : isHttps ? 443 : 80,
      path: `${target.pathname}${target.search}`,
      headers: {
        ...request.headers,
        Host: target.host,
        'content-length': String(Buffer.byteLength(request.body)),
      },
      timeout: request.timeoutMs,
      agent: false,
    };

    if (isHttps) {
      (options as https.RequestOptions).servername = hostname;
      options.rejectUnauthorized = true;
    }
    if (pin) {
      options.lookup = ((_hostname: string, lookupOptions: any, callback: any) => {
        if (typeof lookupOptions === 'function') {
          lookupOptions(null, pin, family || (pin.includes(':') ? 6 : 4));
        } else {
          callback(null, pin, family || (pin.includes(':') ? 6 : 4));
        }
      }) as any;
    }

    const client = isHttps ? https : http;
    const timeoutMs =
      Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
        ? request.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    const configuredCap = request.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const maxResponseBytes = Number.isFinite(configuredCap)
      ? Math.max(0, Math.floor(configuredCap))
      : DEFAULT_MAX_RESPONSE_BYTES;

    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let deadline: NodeJS.Timeout | null = null;

    const clearDeadline = () => {
      if (deadline) {
        clearTimeout(deadline);
        deadline = null;
      }
    };
    const finish = (result: WebhookHttpResponse) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(result);
    };

    const req = client.request(options, (res) => {
      activeRes = res;
      if (settled) {
        res.destroy();
        return;
      }
      const statusCode = res.statusCode ?? 0;
      if (statusCode >= 300 && statusCode < 400) {
        abort({ ok: false, statusCode, error: 'redirect_not_followed' });
        return;
      }

      let receivedBytes = 0;
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        receivedBytes +=
          typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
        if (receivedBytes > maxResponseBytes) {
          abort({ ok: false, statusCode, error: 'response_too_large' });
        }
      });
      res.on('end', () => {
        finish({ ok: statusCode >= 200 && statusCode < 300, statusCode });
      });
      res.on('aborted', () => {
        finish({ ok: false, statusCode, error: 'response_aborted' });
      });
      res.on('error', (error) => {
        finish({ ok: false, statusCode, error: error.message || 'response_failed' });
      });
    });

    function abort(result: WebhookHttpResponse): void {
      finish(result);
      req.destroy();
      activeRes?.destroy();
    }

    // Hard wall-clock deadline: aborts even if bytes keep flowing.
    deadline = setTimeout(() => {
      abort({ ok: false, error: 'timeout' });
    }, timeoutMs);

    req.on('timeout', () => {
      abort({ ok: false, error: 'timeout' });
    });
    req.on('error', (error) => {
      finish({ ok: false, error: error.message || 'request_failed' });
    });
    req.write(request.body);
    req.end();
  });
}

/** Send one webhook POST. Never follows redirects. */
export async function sendWebhookRequest(
  request: WebhookHttpRequest,
): Promise<WebhookHttpResponse> {
  if (customTransport) {
    return customTransport(request);
  }
  return sendWithNode(request);
}
