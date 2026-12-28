import { getPublicConfig } from '@/lib/config';
import { buildStellarToml } from '@/lib/stellarToml';

export const dynamic = 'force-dynamic';

/**
 * SEP-1/SEP-7 stellar.toml: network passphrase and URI_REQUEST_SIGNING_KEY,
 * generated from configuration. Wallets fetch this cross-origin to verify the
 * signature on web+stellar URIs, so CORS must allow any origin.
 */
export async function GET(): Promise<Response> {
  const config = getPublicConfig();
  return new Response(buildStellarToml(config), {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=300',
    },
  });
}
