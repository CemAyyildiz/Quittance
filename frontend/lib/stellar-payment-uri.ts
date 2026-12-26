/**
 * SEP-0007 payment and transaction URIs for wallet QR codes and clipboard
 * share (never base64).
 *
 * Parameter encoding comes from the generated shared implementation so the
 * frontend and backend builders always produce the same URI.
 */
import * as Stellar from '@stellar/stellar-sdk';
import { getPublicConfig } from './config';
import {
  buildSep7PayUri,
  buildSep7TxUri,
  encodeSep7Value,
  parseSep7Uri,
  SEP7_SCHEME,
  SEP7_SIGNATURE_PREFIX,
  SEP7_SOURCE_SEQUENCE_REPLACE,
  sep7CallbackUrl,
  sep7PayParamPairs,
} from './generated/sep7-params';

export {
  encodeSep7Value,
  parseSep7Uri,
  SEP7_SCHEME,
  SEP7_SIGNATURE_PREFIX,
  SEP7_SOURCE_SEQUENCE_REPLACE,
  sep7CallbackUrl,
  sep7PayParamPairs,
};

/** The 32-byte zero account replaced by the wallet (SEP-7 tx placeholder). */
export const SEP7_PLACEHOLDER_ACCOUNT = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

const PASSPHRASES: Record<string, string> = {
  TESTNET: Stellar.Networks.TESTNET,
  PUBLIC: Stellar.Networks.PUBLIC,
  LOCAL: Stellar.Networks.STANDALONE,
};

export function buildStellarPaymentUri(
  destination: string,
  amount: string,
  assetCode: string = 'XLM',
  memo?: string,
  assetIssuer?: string
): string {
  return buildSep7PayUri({ destination, amount, assetCode, memo, assetIssuer });
}

export interface StellarTxUriInput {
  invoiceId: string;
  destination: string;
  amount: string;
  assetCode?: string;
  assetIssuer?: string;
  memo: string;
  expiresAt: Date | string;
  /** Base API origin (without /api). Defaults from NEXT_PUBLIC_API_URL. */
  apiPublicUrl?: string;
  network?: string;
  networkPassphrase?: string;
}

/**
 * Fallback builder for the SEP-7 `tx` request the API normally returns as
 * `stellarTxUri`: prebuilt payment with memo and invoice expiry, source/seq
 * replacement placeholders and the callback URL. Unsigned (the backend holds
 * the signing key).
 */
export function buildStellarTxUri(input: StellarTxUriInput): string | undefined {
  try {
    const config = getPublicConfig();
    const network = input.network ?? config.network;
    const networkPassphrase =
      input.networkPassphrase ?? PASSPHRASES[network] ?? Stellar.Networks.TESTNET;
    const assetCode = input.assetCode ?? 'XLM';
    const asset =
      assetCode === 'XLM'
        ? Stellar.Asset.native()
        : new Stellar.Asset(assetCode, input.assetIssuer ?? '');
    const expiresMs =
      input.expiresAt instanceof Date
        ? input.expiresAt.getTime()
        : new Date(input.expiresAt).getTime();
    const maxTime = Number.isFinite(expiresMs) ? Math.floor(expiresMs / 1000) : 0;
    const account = new Stellar.Account(SEP7_PLACEHOLDER_ACCOUNT, '0');
    const xdr = new Stellar.TransactionBuilder(account, {
      fee: Stellar.BASE_FEE,
      networkPassphrase,
      timebounds: { minTime: 0, maxTime },
    })
      .addOperation(
        Stellar.Operation.payment({
          destination: input.destination,
          asset,
          amount: input.amount,
        }),
      )
      .addMemo(Stellar.Memo.text(input.memo))
      .build()
      .toXDR();
    const apiBase = (input.apiPublicUrl ?? config.apiUrl.replace(/\/api\/?$/, '')).replace(/\/+$/, '');
    const callback = `url:${sep7CallbackUrl(apiBase, input.invoiceId)}`;
    return buildSep7TxUri({
      xdr,
      replace: SEP7_SOURCE_SEQUENCE_REPLACE,
      callback,
      ...(network !== 'PUBLIC' ? { networkPassphrase } : {}),
    });
  } catch {
    // A malformed invoice still gets the pay URI; omit the tx request.
    return undefined;
  }
}
