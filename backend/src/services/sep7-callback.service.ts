/**
 * SEP-0007 wallet callback settlement (issue #1247).
 *
 * A wallet that signed a `web+stellar:tx` request posts the signed envelope
 * back to POST /api/sep7/callback/:invoiceId. This service accepts only an
 * envelope that is exactly the invoice payment (same rules as sponsored
 * envelopes), submits it through the Horizon client, and records the payment.
 */
import * as Stellar from '@stellar/stellar-sdk';
import { NETWORK_PASSPHRASE, server } from '../config/stellar';
import invoiceService from './invoice-memory.service';
import logger from '../utils/log';
import { amountToStroops, compareDecimals, normalizeStroops } from '../utils/amount-compare';
import { textMemoMatchesInvoice } from '../utils/memo-normalize';
import { assertInvoiceSettleable } from '../utils/invoice-expiry';
import { VerifyErrorCode, VerifyErrorMessages } from '../utils/verify-errors';
import { remainingInvoiceAmount } from '../utils/verify-invoice-payment';

export class Sep7CallbackError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'Sep7CallbackError';
  }
}

function fail(code: VerifyErrorCode, status = 400): Sep7CallbackError {
  return new Sep7CallbackError(status, code, VerifyErrorMessages[code]);
}

function memoText(memo: Stellar.Memo): string | undefined {
  if (memo.type !== 'text') return undefined;
  const value = memo.value as unknown;
  return Buffer.isBuffer(value) ? value.toString('utf8') : typeof value === 'string' ? value : undefined;
}

function sameInvoiceAsset(asset: Stellar.Asset, invoice: any): boolean {
  if (invoice.assetCode === 'XLM') return asset.isNative();
  return (
    !asset.isNative() &&
    asset.getCode() === invoice.assetCode &&
    Boolean(invoice.assetIssuer) &&
    asset.getIssuer() === invoice.assetIssuer
  );
}

/** Decode a wallet-signed SEP-7 envelope, rejecting fee bumps. */
export function decodeSep7CallbackEnvelope(xdr: string): Stellar.Transaction {
  let decoded: Stellar.Transaction | Stellar.FeeBumpTransaction;
  try {
    decoded = Stellar.TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
  } catch {
    throw fail(VerifyErrorCode.INVALID_ENVELOPE);
  }
  if (!(decoded instanceof Stellar.Transaction)) {
    throw fail(VerifyErrorCode.INVALID_FEE_BUMP);
  }
  return decoded;
}

export interface ValidatedSep7Payment {
  payer: string;
  amount: string;
}

/**
 * Validate the transaction with the sponsored-envelope rules: exact single
 * invoice payment, memo, asset, destination, time bounds bounded by the
 * invoice expiry, and a signature from the payer for this network.
 */
export function validateSep7PaymentTransaction(
  invoice: any,
  tx: Stellar.Transaction,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): ValidatedSep7Payment {
  if (!tx.source || !Stellar.StrKey.isValidEd25519PublicKey(tx.source)) {
    throw fail(VerifyErrorCode.INVALID_ENVELOPE);
  }
  const payer = tx.source;
  if (payer === invoice.sellerPublicKey) {
    throw fail(VerifyErrorCode.SELF_PAYMENT);
  }
  if (tx.operations.length !== 1) {
    throw fail(VerifyErrorCode.INVALID_ENVELOPE);
  }
  const [operation] = tx.operations;
  if (operation.source !== undefined && operation.source !== payer) {
    throw fail(VerifyErrorCode.INVALID_ENVELOPE);
  }
  if (operation.type !== 'payment') {
    throw fail(VerifyErrorCode.NO_PAYMENT_OPERATION);
  }

  const destination = invoice.sellerMuxedAddress || invoice.sellerPublicKey;
  if (operation.destination !== destination) {
    throw fail(VerifyErrorCode.DESTINATION_MISMATCH);
  }
  if (!sameInvoiceAsset(operation.asset as Stellar.Asset, invoice)) {
    throw fail(VerifyErrorCode.ASSET_MISMATCH);
  }

  const remaining = remainingInvoiceAmount(invoice.amount, invoice.receivedAmount ?? '0');
  if (compareDecimals(remaining, '0') <= 0 || compareDecimals(operation.amount, remaining) !== 0) {
    throw fail(VerifyErrorCode.AMOUNT_MISMATCH);
  }

  const text = memoText(tx.memo);
  if (text === undefined || !textMemoMatchesInvoice(text, 'text', invoice.memo)) {
    throw fail(VerifyErrorCode.MEMO_MISMATCH);
  }

  const minTime = Number(tx.timeBounds?.minTime ?? 0);
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  const expiry = Math.floor(new Date(invoice.expiresAt).getTime() / 1000);
  if (
    !Number.isSafeInteger(minTime) ||
    !Number.isSafeInteger(maxTime) ||
    maxTime <= nowSeconds ||
    minTime > nowSeconds ||
    maxTime < minTime ||
    (Number.isFinite(expiry) && maxTime > expiry)
  ) {
    throw fail(VerifyErrorCode.TX_TIME_BOUNDS_INVALID);
  }

  // A signature over our passphrase's transaction hash proves both the signer
  // and the network (a hash for another network never verifies here).
  const key = Stellar.Keypair.fromPublicKey(payer);
  const hint = key.signatureHint();
  const hash = tx.hash();
  const signedForNetwork = tx.signatures.some(
    (signature) => signature.hint().equals(hint) && key.verify(hash, signature.signature()),
  );
  if (!signedForNetwork) {
    throw fail(VerifyErrorCode.INVALID_SIGNATURE);
  }

  return { payer, amount: operation.amount };
}

export interface Sep7CallbackResult {
  invoice: any;
  txHash: string;
  replayed: boolean;
  message: string;
}

const inFlight = new Map<string, Promise<Sep7CallbackResult>>();

/**
 * Submit the signed callback envelope once per transaction hash and settle the
 * invoice. Repeating the same hash returns the settled invoice without a
 * second Horizon submission.
 */
export async function processSep7Callback(
  invoiceId: string,
  xdr: string,
  deps: { now?: () => number } = {},
): Promise<Sep7CallbackResult> {
  const nowMs = deps.now ? deps.now() : Date.now();
  const tx = decodeSep7CallbackEnvelope(xdr);
  const txHash = tx.hash().toString('hex');

  const invoice = await invoiceService.getInvoiceById(invoiceId);
  if (!invoice) {
    throw new Sep7CallbackError(404, VerifyErrorCode.INVOICE_NOT_FOUND, VerifyErrorMessages[VerifyErrorCode.INVOICE_NOT_FOUND]);
  }

  // Idempotent per transaction hash: a replay of the recorded payment answers
  // with the current invoice; the same hash on another invoice is refused.
  const existingHashInvoice = await invoiceService.getInvoiceByTxHash(txHash);
  if (existingHashInvoice) {
    if (existingHashInvoice.id !== invoice.id) {
      throw fail(VerifyErrorCode.TX_HASH_ALREADY_USED);
    }
    return {
      invoice: existingHashInvoice,
      txHash,
      replayed: true,
      message: 'Payment already recorded on Stellar',
    };
  }

  if (invoice.status === 'PAID') {
    throw fail(VerifyErrorCode.INVOICE_ALREADY_PAID);
  }
  const settleable = assertInvoiceSettleable(invoice, nowMs);
  if (!settleable.ok) {
    throw fail(settleable.code);
  }

  const validated = validateSep7PaymentTransaction(invoice, tx, Math.floor(nowMs / 1000));

  const running = inFlight.get(txHash);
  if (running) {
    const result = await running;
    return { ...result, replayed: true };
  }

  const promise = (async (): Promise<Sep7CallbackResult> => {
    let submitted: any;
    try {
      submitted = await server.submitTransaction(tx);
    } catch (error: any) {
      logger.warn('SEP-7 callback submission failed', { invoiceId, txHash });
      const httpStatus = error?.response?.status ?? error?.status;
      if (httpStatus === 400) {
        throw new Sep7CallbackError(400, VerifyErrorCode.TX_FAILED, VerifyErrorMessages[VerifyErrorCode.TX_FAILED]);
      }
      throw fail(VerifyErrorCode.TX_SUBMIT_FAILED, 502);
    }

    const ledger = Number(submitted?.ledger ?? submitted?.ledger_attr);
    const receivedAmount = normalizeStroops(invoice.receivedAmount ?? 0n);
    const paidStroops = amountToStroops(validated.amount);
    const nextReceivedAmount = receivedAmount + paidStroops;
    const isPaid = nextReceivedAmount >= normalizeStroops(invoice.amount);
    const updated = await invoiceService.recordPayment(
      invoice.id,
      {
        txHash,
        amount: paidStroops,
        payerPublicKey: validated.payer,
        ledger: Number.isFinite(ledger) && ledger > 0 ? ledger : 0,
        paidAt: new Date(nowMs),
      },
      nextReceivedAmount,
      isPaid,
    );
    return {
      invoice: updated,
      txHash,
      replayed: false,
      message: isPaid ? 'Payment settled on Stellar' : 'Partial payment recorded on Stellar',
    };
  })();

  inFlight.set(txHash, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(txHash);
  }
}

export default { processSep7Callback, validateSep7PaymentTransaction, decodeSep7CallbackEnvelope };
