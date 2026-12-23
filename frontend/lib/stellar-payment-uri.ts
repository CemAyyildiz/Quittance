/**
 * SEP-0007 payment URI for wallet QR codes and clipboard share (never base64).
 * Gains origin_domain and a signature when the signing key is configured.
 */
export async function buildStellarPaymentUri(
  destination: string,
  amount: string,
  assetCode: string = 'XLM',
  memo?: string,
  assetIssuer?: string,
  originDomain?: string
): Promise<string> {
  let stellarUri = `web+stellar:pay?destination=${destination}&amount=${amount}`;

  if (assetCode !== 'XLM' && assetIssuer) {
    stellarUri += `&asset_code=${assetCode}&asset_issuer=${assetIssuer}`;
  }

  if (memo) {
    stellarUri += `&memo=${encodeURIComponent(memo)}&memo_type=MEMO_TEXT`;
  }

  // Add origin_domain and signature when configured (SEP-7 signing)
  if (originDomain) {
    const signingKey = typeof window !== 'undefined'
      ? (window as any).URI_REQUEST_SIGNING_KEY
      : undefined;
    let signature = '';
    if (signingKey) {
      // Compute signature over the SEP-7 payload format
      const payload = `web+stellar:pay?destination=${destination}&amount=${amount}`;
      const encoder = new TextEncoder();
      const data = encoder.encode(payload);
      const key = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(signingKey.split('').map((c: string) => c.charCodeAt(0))),
        'RAW',
        false,
        ['sign']
      );
      const sig = await crypto.subtle.sign('NONE', key, data);
      signature = btoa(String.fromCharCode(...new Uint8Array(sig)))
        .replace(/=/, '')
        .replace(/\+/, '-')
        .replace(/\//, '_');
      stellarUri += `&origin_domain=${originDomain}&signature=${signature}`;
    } else {
      stellarUri += `&origin_domain=${originDomain}`;
    }
  }

  return stellarUri;
}
