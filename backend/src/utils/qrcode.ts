import QRCode from 'qrcode';

/**
 * Generate QR code for payment URL
 */
export const generatePaymentQR = async (paymentUrl: string): Promise<string> => {
  try {
    const qrDataUrl = await QRCode.toDataURL(paymentUrl, {
      errorCorrectionLevel: 'M',
      type: 'image/png',
      width: 300,
      margin: 2,
      color: {
        dark: '#000000',
        light: '#FFFFFF'
      }
    });
    return qrDataUrl;
  } catch (error) {
    console.error('QR code generation error:', error);
    throw new Error('Failed to generate QR code');
  }
};

/**
 * SEP-0007 payment URI encoded in wallet QR codes (not a base64 image).
 * Gains origin_domain and a signature when the signing key is configured.
 */
export const buildStellarPaymentUri = async (
  destination: string,
  amount: string,
  assetCode: string = 'XLM',
  memo?: string,
  assetIssuer?: string,
  originDomain?: string
): Promise<string> => {
  let stellarUri = `web+stellar:pay?destination=${destination}&amount=${amount}`;

  if (assetCode !== 'XLM' && assetIssuer) {
    stellarUri += `&asset_code=${assetCode}&asset_issuer=${assetIssuer}`;
  }

  if (memo) {
    stellarUri += `&memo=${encodeURIComponent(memo)}&memo_type=MEMO_TEXT`;
  }

  // Add origin_domain and signature when configured (SEP-7 signing)
  if (originDomain) {
    const signingKey = process.env.URI_REQUEST_SIGNING_KEY;
    let signature = '';
    if (signingKey) {
      // Compute signature over the SEP-7 payload format
      const payload = `web+stellar:pay?destination=${destination}&amount=${amount}`;
      const encoder = new TextEncoder();
      const data = encoder.encode(payload);
      const key = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(signingKey.split('').map((c) => c.charCodeAt(0))),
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
};

/**
 * Generate Stellar payment QR (SEP-0007 format) as a PNG data URL for legacy clients.
 */
export const generateStellarPaymentQR = async (
  destination: string,
  amount: string,
  assetCode: string = 'XLM',
  memo?: string,
  assetIssuer?: string,
  originDomain?: string
): Promise<string> => {
  const stellarUri = await buildStellarPaymentUri(
    destination,
    amount,
    assetCode,
    memo,
    assetIssuer,
    originDomain
  );

  return await QRCode.toDataURL(stellarUri, {
    errorCorrectionLevel: 'H',
    width: 400,
    margin: 1,
  });
};

export default {
  generatePaymentQR,
  buildStellarPaymentUri,
  generateStellarPaymentQR,
};

