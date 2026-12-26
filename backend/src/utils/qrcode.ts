import QRCode from 'qrcode';
import logger from './log';
import { getConfig } from '../config/env';
import {
  buildSep7PaymentTransactionXdr,
  buildSignedSep7PayUri,
  buildSignedSep7TxUri,
  normalizeOriginDomain,
  type Sep7SigningOptions,
} from './sep7';
import { SEP7_SOURCE_SEQUENCE_REPLACE, sep7CallbackUrl } from './sep7-params';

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
    logger.error('QR code generation error', { err: error });
    throw new Error('Failed to generate QR code');
  }
};

/**
 * Signing options from configuration. Signing is skipped cleanly when either
 * the URI request signing seed or the origin domain is missing.
 */
export function configuredSep7Signing(): Sep7SigningOptions {
  const config = getConfig();
  const explicit = normalizeOriginDomain(config.sep7OriginDomain);
  const derived = normalizeOriginDomain(config.frontendUrl);
  // A loopback host is not a valid SEP-7 origin_domain; an operator can set
  // SEP7_ORIGIN_DOMAIN explicitly for a local test wallet.
  const derivedUsable =
    derived && derived !== 'localhost' && !derived.startsWith('127.') && derived !== '::1'
      ? derived
      : undefined;
  return {
    signingSecret: config.sep7SigningSecret,
    originDomain: explicit ?? derivedUsable,
  };
}

/**
 * SEP-0007 payment URI encoded in wallet QR codes (not a base64 image).
 *
 * The URI carries origin_domain and a SEP-7 signature when the backend has a
 * URI request signing key and origin domain configured.
 */
export const buildStellarPaymentUri = (
  destination: string,
  amount: string,
  assetCode: string = 'XLM',
  memo?: string,
  assetIssuer?: string,
  options: Sep7SigningOptions = {}
): string => {
  const configured = configuredSep7Signing();
  return buildSignedSep7PayUri(
    { destination, amount, assetCode, memo, assetIssuer },
    {
      signingSecret: options.signingSecret ?? configured.signingSecret,
      originDomain: options.originDomain ?? configured.originDomain,
    },
  );
};

/**
 * SEP-0007 transaction request URI (`web+stellar:tx`) carrying a prebuilt
 * invoice payment and a callback URL. Signing follows the same rules as `pay`.
 */
export const buildStellarTxUri = (
  input: {
    invoiceId: string;
    destination: string;
    amount: string;
    assetCode?: string;
    assetIssuer?: string;
    memo: string;
    expiresAt: Date | string;
    apiPublicUrl: string;
    networkPassphrase: string;
    network?: string;
  },
  options: Sep7SigningOptions = {}
): string => {
  const configured = configuredSep7Signing();
  const expiresMs =
    input.expiresAt instanceof Date ? input.expiresAt.getTime() : new Date(input.expiresAt).getTime();
  const maxTime = Number.isFinite(expiresMs) ? Math.floor(expiresMs / 1000) : 0;
  const xdr = buildSep7PaymentTransactionXdr({
    destination: input.destination,
    amount: input.amount,
    assetCode: input.assetCode,
    assetIssuer: input.assetIssuer,
    memo: input.memo,
    maxTime,
    networkPassphrase: input.networkPassphrase,
  });
  const callback = `url:${sep7CallbackUrl(input.apiPublicUrl, input.invoiceId)}`;
  return buildSignedSep7TxUri(
    {
      xdr,
      replace: SEP7_SOURCE_SEQUENCE_REPLACE,
      callback,
      ...(input.network && input.network !== 'PUBLIC'
        ? { networkPassphrase: input.networkPassphrase }
        : {}),
    },
    {
      signingSecret: options.signingSecret ?? configured.signingSecret,
      originDomain: options.originDomain ?? configured.originDomain,
    },
  );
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
  options: Sep7SigningOptions = {}
): Promise<string> => {
  const stellarUri = buildStellarPaymentUri(
    destination,
    amount,
    assetCode,
    memo,
    assetIssuer,
    options,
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
  buildStellarTxUri,
  generateStellarPaymentQR,
};
