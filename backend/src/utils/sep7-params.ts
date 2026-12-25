/**
 * SEP-0007 URI parameter encoding shared by the backend and frontend builders.
 *
 * Keep this module free of Node-only imports: the frontend receives a generated
 * copy (see `scripts/generate-runtime-files.mjs`) so both sides encode, order
 * and parse parameters with exactly the same implementation.
 */

export const SEP7_SCHEME = 'web+stellar:';
export const SEP7_SIGNATURE_PREFIX = 'stellar.sep.7 - URI Scheme';

/** SEP-7 tx placeholder replacement: source account and sequence number. */
export const SEP7_SOURCE_SEQUENCE_REPLACE =
  'sourceAccount:SRC,seqNum:SEQ;SRC:account that signs and pays,SEQ:account sequence number';

export type Sep7Operation = 'pay' | 'tx';

export interface Sep7PayParams {
  destination: string;
  amount: string;
  assetCode?: string;
  assetIssuer?: string;
  memo?: string;
  callback?: string;
  msg?: string;
  networkPassphrase?: string;
  originDomain?: string;
}

export interface Sep7TxParams {
  xdr: string;
  replace?: string;
  callback?: string;
  pubkey?: string;
  msg?: string;
  networkPassphrase?: string;
  originDomain?: string;
}

export type Sep7ParamPair = [name: string, value: string | undefined | null];

/** Percent-encode one SEP-7 query value (spaces become %20, never +). */
export function encodeSep7Value(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Build the query string from ordered parameter pairs. Empty, null and
 * undefined values are omitted; every remaining value is percent-encoded once.
 */
export function buildSep7Query(pairs: Sep7ParamPair[]): string {
  const parts: string[] = [];
  for (const [name, value] of pairs) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(name)}=${encodeSep7Value(value)}`);
  }
  return parts.join('&');
}

/** Ordered `pay` parameters. Order is part of the signed payload. */
export function sep7PayParamPairs(params: Sep7PayParams): Sep7ParamPair[] {
  const assetCode = params.assetCode ?? 'XLM';
  const pairs: Sep7ParamPair[] = [
    ['destination', params.destination],
    ['amount', params.amount],
  ];

  // Existing Quittance rule: a credit asset is named with both code and issuer.
  // Native XLM never carries asset parameters (even with a stray issuer).
  if (assetCode !== 'XLM' && params.assetIssuer) {
    pairs.push(['asset_code', assetCode], ['asset_issuer', params.assetIssuer]);
  }

  if (params.memo) {
    // The encoded memo is what gets signed, so encode it before building the
    // payload (never sign the decoded text).
    pairs.push(['memo', params.memo], ['memo_type', 'MEMO_TEXT']);
  }
  if (params.callback) pairs.push(['callback', params.callback]);
  if (params.msg) pairs.push(['msg', params.msg]);
  if (params.networkPassphrase) pairs.push(['network_passphrase', params.networkPassphrase]);
  if (params.originDomain) pairs.push(['origin_domain', params.originDomain]);
  return pairs;
}

/** Ordered `tx` parameters. Order is part of the signed payload. */
export function sep7TxParamPairs(params: Sep7TxParams): Sep7ParamPair[] {
  const pairs: Sep7ParamPair[] = [['xdr', params.xdr]];
  if (params.replace) pairs.push(['replace', params.replace]);
  if (params.callback) pairs.push(['callback', params.callback]);
  if (params.pubkey) pairs.push(['pubkey', params.pubkey]);
  if (params.msg) pairs.push(['msg', params.msg]);
  if (params.networkPassphrase) pairs.push(['network_passphrase', params.networkPassphrase]);
  if (params.originDomain) pairs.push(['origin_domain', params.originDomain]);
  return pairs;
}

/** Unsigned `web+stellar:pay?…` URI. */
export function buildSep7PayUri(params: Sep7PayParams, signature?: string): string {
  const query = buildSep7Query(sep7PayParamPairs(params));
  return appendSignature(`${SEP7_SCHEME}pay?${query}`, signature);
}

/** Unsigned `web+stellar:tx?…` URI. */
export function buildSep7TxUri(params: Sep7TxParams, signature?: string): string {
  const query = buildSep7Query(sep7TxParamPairs(params));
  return appendSignature(`${SEP7_SCHEME}tx?${query}`, signature);
}

/** Append a URL-encoded base64 signature as the last parameter. */
export function appendSignature(uri: string, signature?: string): string {
  if (!signature) return uri;
  return `${uri}&signature=${encodeSep7Value(signature)}`;
}

/** Remove the trailing `signature` parameter (if any) to get the signed payload URI. */
export function stripSep7Signature(uri: string): string {
  const marker = '&signature=';
  const index = uri.indexOf(marker);
  if (index !== -1) return uri.slice(0, index);
  const queryMarker = '?signature=';
  const queryIndex = uri.indexOf(queryMarker);
  if (queryIndex !== -1) {
    const rest = uri.slice(queryIndex + queryMarker.length);
    const next = rest.indexOf('&');
    return next === -1
      ? uri.slice(0, queryIndex)
      : `${uri.slice(0, queryIndex)}?${rest.slice(next + 1)}`;
  }
  return uri;
}

export interface ParsedSep7Uri {
  operation: string;
  params: Record<string, string>;
  /** The URI without the signature parameter, byte-for-byte as signed. */
  unsignedUri: string;
  signature?: string;
}

/** Parse a `web+stellar:` URI and decode its parameters. */
export function parseSep7Uri(uri: string): ParsedSep7Uri {
  if (!uri.startsWith(SEP7_SCHEME)) {
    throw new Error('Not a web+stellar URI');
  }
  const withoutScheme = uri.slice(SEP7_SCHEME.length);
  const queryIndex = withoutScheme.indexOf('?');
  const operation = queryIndex === -1 ? withoutScheme : withoutScheme.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : withoutScheme.slice(queryIndex + 1);

  const params: Record<string, string> = {};
  if (query) {
    for (const part of query.split('&')) {
      if (!part) continue;
      const equals = part.indexOf('=');
      const rawKey = equals === -1 ? part : part.slice(0, equals);
      const rawValue = equals === -1 ? '' : part.slice(equals + 1);
      const key = decodeURIComponent(rawKey.replace(/\+/g, '%20'));
      const value = decodeURIComponent(rawValue.replace(/\+/g, '%20'));
      params[key] = value;
    }
  }

  return {
    operation,
    params,
    unsignedUri: stripSep7Signature(uri),
    ...(params.signature ? { signature: params.signature } : {}),
  };
}

/** `/pay/:id` URL under the configured frontend origin. */
export function sep7CallbackUrl(apiPublicUrl: string, invoiceId: string): string {
  return `${apiPublicUrl.replace(/\/+$/, '')}/api/sep7/callback/${encodeURIComponent(invoiceId)}`;
}
