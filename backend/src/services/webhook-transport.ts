// Low-level webhook HTTP transport (issue #1258).
//
// - Redirects are never followed: 3xx responses are treated as failures.
// - When a pinned IP is supplied, the socket connects only to that IP while
//   the Host header and TLS servername keep the original hostname.
// - Tests may install a custom transport to reach a local receiver fixture.
import http from 'http';
import https from 'https';
import net from 'net';

export interface WebhookHttpRequest {
  url: string;
  pinnedIp?: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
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
    let settled = false;
    const finish = (result: WebhookHttpResponse) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = client.request(options, (res) => {
      const statusCode = res.statusCode ?? 0;
      res.resume();
      res.on('end', () => {
        if (statusCode >= 300 && statusCode < 400) {
          finish({ ok: false, statusCode, error: 'redirect_not_followed' });
          return;
        }
        finish({ ok: statusCode >= 200 && statusCode < 300, statusCode });
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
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
