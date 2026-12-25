/**
 * SEP-0007 request signing and transaction request building.
 *
 * The backend holds the URI request signing seed; the matching public key is
 * published in the frontend's /.well-known/stellar.toml as
 * URI_REQUEST_SIGNING_KEY. When either the seed or the origin domain is not
 * configured, signing is skipped cleanly and the URI stays unsigned.
 */
import * as Stellar from '@stellar/stellar-sdk';
import {
  SEP7_SIGNATURE_PREFIX,
  SEP7_SOURCE_SEQUENCE_REPLACE,
  appendSignature,
  buildSep7PayUri,
  buildSep7TxUri,
  parseSep7Uri,
  sep7CallbackUrl,
  stripSep7Signature,
  type Sep7PayParams,
  type Sep7TxParams,
} from './sep7-params';

export {
  SEP7_SIGNATURE_PREFIX,
  SEP7_SOURCE_SEQUENCE_REPLACE,
  buildSep7PayUri,
  buildSep7TxUri,
  parseSep7Uri,
  sep7CallbackUrl,
  stripSep7Signature,
  type Sep7PayParams,
  type Sep7TxParams,
};

/** The 32-byte zero account used until a wallet replaces the source account. */
export const SEP7_PLACEHOLDER_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export interface Sep7SigningOptions {
  /** Stellar secret seed of the URI_REQUEST_SIGNING_KEY. */
  signingSecret?: string;
  /** FQDN or URL whose host is the request's origin_domain. */
  originDomain?: string;
}

/**
 * The exact bytes signed by SEP-7: 35 zero bytes, byte 36 = 4, then
 * `stellar.sep.7 - URI Scheme` + the URI without its signature parameter.
 */
export function sep7SigningPayload(uri: string): Buffer {
  const prefixBytes = Buffer.alloc(36);
  prefixBytes[35] = 4;
  return Buffer.concat([
    prefixBytes,
    Buffer.from(SEP7_SIGNATURE_PREFIX + stripSep7Signature(uri), 'utf8'),
  ]);
}

/** Normalize a configured domain or URL to a hostname, or undefined. */
export function normalizeOriginDomain(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    return host || undefined;
  } catch {
    // Not a URL; accept a plain hostname-like value (minus any port).
    const host = trimmed.replace(/\/.*$/, '').replace(/:\d+$/, '').toLowerCase();
    return /^[a-z0-9.-]+$/.test(host) && host.length > 0 ? host : undefined;
  }
}

/** Sign an unsigned SEP-7 URI and append the URL-encoded base64 signature. */
export function signSep7Uri(unsignedUri: string, signingSecret: string): string {
  const keypair = Stellar.Keypair.fromSecret(signingSecret);
  const signature = keypair.sign(sep7SigningPayload(unsignedUri)).toString('base64');
  return appendSignature(unsignedUri, signature);
}

/** Verify a signed SEP-7 URI against a Stellar public key. */
export function verifySep7UriSignature(uri: string, publicKey: string): boolean {
  const parsed = parseSep7Uri(uri);
  if (!parsed.signature) return false;
  try {
    // Strict base64: Buffer.from silently drops invalid trailing characters.
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(parsed.signature)) return false;
    const signature = Buffer.from(parsed.signature, 'base64');
    if (signature.length !== 64 || signature.toString('base64') !== parsed.signature) return false;
    return Stellar.Keypair.fromPublicKey(publicKey).verify(
      sep7SigningPayload(parsed.unsignedUri),
      signature,
    );
  } catch {
    return false;
  }
}

/**
 * Build and sign a `pay` URI when both the signing seed and an origin domain
 * are present; otherwise return the unsigned URI unchanged.
 */
export function buildSignedSep7PayUri(params: Sep7PayParams, options: Sep7SigningOptions = {}): string {
  const originDomain = normalizeOriginDomain(options.originDomain);
  if (!originDomain || !options.signingSecret) return buildSep7PayUri(params);
  const unsigned = buildSep7PayUri({ ...params, originDomain });
  try {
    return signSep7Uri(unsigned, options.signingSecret);
  } catch {
    // An unusable seed must not break invoice creation; leave the URI unsigned.
    return buildSep7PayUri(params);
  }
}

/** Build and sign a `tx` URI with the same clean skip rules as `pay`. */
export function buildSignedSep7TxUri(params: Sep7TxParams, options: Sep7SigningOptions = {}): string {
  const originDomain = normalizeOriginDomain(options.originDomain);
  if (!originDomain || !options.signingSecret) return buildSep7TxUri(params);
  const unsigned = buildSep7TxUri({ ...params, originDomain });
  try {
    return signSep7Uri(unsigned, options.signingSecret);
  } catch {
    return buildSep7TxUri(params);
  }
}

export interface Sep7PaymentTransactionInput {
  destination: string;
  amount: string;
  assetCode?: string;
  assetIssuer?: string;
  memo: string;
  /** Unix seconds; the payment is valid until the invoice expiry. */
  maxTime: number;
  minTime?: number;
  networkPassphrase: string;
  fee?: string;
}

/**
 * Build the unsigned invoice payment transaction requested by SEP-7 `tx`.
 *
 * The source account and sequence are placeholders that the wallet replaces
 * using the `replace` parameter (see SEP7_SOURCE_SEQUENCE_REPLACE).
 */
export function buildSep7PaymentTransactionXdr(input: Sep7PaymentTransactionInput): string {
  const assetCode = input.assetCode ?? 'XLM';
  const asset =
    assetCode === 'XLM'
      ? Stellar.Asset.native()
      : new Stellar.Asset(assetCode, input.assetIssuer ?? '');

  const account = new Stellar.Account(SEP7_PLACEHOLDER_ACCOUNT, '0');
  const builder = new Stellar.TransactionBuilder(account, {
    fee: input.fee ?? Stellar.BASE_FEE,
    networkPassphrase: input.networkPassphrase,
    timebounds: {
      minTime: input.minTime ?? 0,
      maxTime: input.maxTime,
    },
  })
    .addOperation(
      Stellar.Operation.payment({
        destination: input.destination,
        asset,
        amount: input.amount,
      }),
    )
    .addMemo(Stellar.Memo.text(input.memo));

  return builder.build().toXDR();
}

export interface Sep7InvoiceRequestInput {
  invoiceId: string;
  destination: string;
  amount: string;
  assetCode?: string;
  assetIssuer?: string;
  memo: string;
  expiresAt: Date | string;
  apiPublicUrl: string;
  networkPassphrase: string;
  /** Public network omits network_passphrase (SEP-7 default). */
  network?: string;
  signing?: Sep7SigningOptions;
}

/** Build the invoice's signed pay URI and signed callback tx URI. */
export function buildSep7InvoiceRequests(input: Sep7InvoiceRequestInput): {
  stellarPaymentUri: string;
  stellarTxUri?: string;
} {
  const paymentParams: Sep7PayParams = {
    destination: input.destination,
    amount: input.amount,
    assetCode: input.assetCode,
    assetIssuer: input.assetIssuer,
    memo: input.memo,
  };
  const stellarPaymentUri = buildSignedSep7PayUri(paymentParams, input.signing ?? {});

  try {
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
    const txParams: Sep7TxParams = {
      xdr,
      replace: SEP7_SOURCE_SEQUENCE_REPLACE,
      callback,
      ...(input.network && input.network !== 'PUBLIC'
        ? { networkPassphrase: input.networkPassphrase }
        : {}),
    };
    const stellarTxUri = buildSignedSep7TxUri(txParams, input.signing ?? {});
    return { stellarPaymentUri, stellarTxUri };
  } catch {
    // A malformed legacy row (e.g. a seeded test invoice with an invalid
    // issuer) still gets its pay request; the tx request is omitted.
    return { stellarPaymentUri };
  }
}

export default {
  sep7SigningPayload,
  signSep7Uri,
  verifySep7UriSignature,
  normalizeOriginDomain,
  buildSignedSep7PayUri,
  buildSignedSep7TxUri,
  buildSep7PaymentTransactionXdr,
  buildSep7InvoiceRequests,
};
