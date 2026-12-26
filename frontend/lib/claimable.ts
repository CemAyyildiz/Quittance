import * as StellarSdk from '@stellar/stellar-sdk';

/**
 * Claimable-balance payments (#1244).
 *
 * When the seller cannot receive the asset yet (no trustline, or an unfunded
 * account), the payer funds a claimable balance instead of sending a direct
 * payment. The seller claims it later; if they never do, the payer can reclaim
 * it after the invoice expiry plus this grace period.
 *
 * The structures here are the client half of the rule set the backend checks in
 * `backend/src/utils/claimable-settlement.ts` and `docs/VERIFY.md`. Keep them
 * in step: a balance the backend would reject must never be built here.
 */

export const CLAIMABLE_RECLAIM_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

/** The moment the payer may reclaim the balance: invoice expiry plus 30 days. */
export function claimableReclaimAt(expiresAt: string | Date): Date {
  const expiry = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  return new Date(expiry.getTime() + CLAIMABLE_RECLAIM_GRACE_MS);
}

export interface ClaimableAssetInput {
  assetCode: string;
  assetIssuer?: string;
  amount: string;
}

export interface BuildClaimableBalanceInput extends ClaimableAssetInput {
  /** Loaded Horizon account of the payer; it pays the fee and the amount. */
  sourceAccount: StellarSdk.Account;
  payerPublicKey: string;
  sellerPublicKey: string;
  memo: string;
  expiresAt: string | Date;
  /** Invoice expiry in unix seconds; sent as the transaction max time. */
  maxTime?: number;
}

function assetFor({ assetCode, assetIssuer }: ClaimableAssetInput): StellarSdk.Asset {
  return assetCode === 'XLM'
    ? StellarSdk.Asset.native()
    : new StellarSdk.Asset(assetCode, assetIssuer);
}

/**
 * The exact claimant set the backend accepts: the seller unconditionally, and
 * the payer only after the reclaim date.
 */
export function buildClaimants(
  sellerPublicKey: string,
  payerPublicKey: string,
  reclaimAt: Date,
): StellarSdk.Claimant[] {
  return [
    new StellarSdk.Claimant(sellerPublicKey, StellarSdk.Claimant.predicateUnconditional()),
    new StellarSdk.Claimant(
      payerPublicKey,
      StellarSdk.Claimant.predicateNot(
        StellarSdk.Claimant.predicateBeforeAbsoluteTime(
          String(Math.floor(reclaimAt.getTime() / 1000)),
        ),
      ),
    ),
  ];
}

/** A `create_claimable_balance` transaction carrying the invoice memo. */
export function buildClaimableBalanceTransaction(
  input: BuildClaimableBalanceInput,
  passphrase: string,
): StellarSdk.Transaction {
  const reclaimAt = claimableReclaimAt(input.expiresAt);
  const builder = new StellarSdk.TransactionBuilder(input.sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: passphrase,
  })
    .addOperation(
      StellarSdk.Operation.createClaimableBalance({
        asset: assetFor(input),
        amount: input.amount,
        claimants: buildClaimants(input.sellerPublicKey, input.payerPublicKey, reclaimAt),
      }),
    )
    .addMemo(StellarSdk.Memo.text(input.memo));

  const expirySeconds = Math.floor(new Date(input.expiresAt).getTime() / 1000);
  if (input.maxTime ?? expirySeconds) {
    builder.setTimebounds(0, input.maxTime ?? expirySeconds);
  } else {
    builder.setTimeout(300);
  }
  return builder.build();
}

export interface BuildClaimInput extends ClaimableAssetInput {
  /** Loaded account of whoever claims (seller for a claim, payer to reclaim). */
  sourceAccount: StellarSdk.Account;
  balanceId: string;
  /** Add a `change_trust` operation first, for a seller with no trustline. */
  needsTrustline?: boolean;
}

/** A claim (or payer reclaim) of one claimable balance. */
export function buildClaimTransaction(
  input: BuildClaimInput,
  passphrase: string,
): StellarSdk.Transaction {
  const builder = new StellarSdk.TransactionBuilder(input.sourceAccount, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase: passphrase,
  }).setTimeout(300);

  if (input.needsTrustline && input.assetCode !== 'XLM') {
    builder.addOperation(
      StellarSdk.Operation.changeTrust({
        asset: assetFor(input),
        source: input.sourceAccount.accountId(),
      }),
    );
  }
  builder.addOperation(
    StellarSdk.Operation.claimClaimableBalance({
      balanceId: input.balanceId,
      source: input.sourceAccount.accountId(),
    }),
  );
  return builder.build();
}
