import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { amountToStroops, compareDecimals } from "../amount-compare";
import { computeCanonicalDigest } from "../canonical-proof";
import { validateMemoByteLength } from "../memo";

interface SharedVectors {
  amounts: Array<{
    amount: string;
    valid: boolean;
    stroops?: string;
  }>;
  memos: Array<{
    name: string;
    value: string;
    byteLength: number;
    validLength: boolean;
    printableAscii: boolean;
  }>;
  receipts: Array<{
    name: string;
    txHash: string;
    ledger: number;
    seller: string;
    payer: string;
    amount: string;
    assetCode: string;
    assetIssuer: string | null;
    memo: string | null;
    invoiceId: string | null;
    digest: string;
  }>;
}

const vectors = JSON.parse(
  readFileSync(
    resolve(process.cwd(), "../testdata/shared-vectors.json"),
    "utf8",
  ),
) as SharedVectors;

describe("shared Rust/TypeScript vectors", () => {
  it("converts amount boundaries to the same stroop values", () => {
    for (const vector of vectors.amounts) {
      if (!vector.valid) {
        expect(() => amountToStroops(vector.amount), vector.amount).toThrow();
        continue;
      }

      expect(amountToStroops(vector.amount).toString(), vector.amount).toBe(
        vector.stroops,
      );
    }
  });

  it("preserves decimal ordering and equality for the shared valid amounts", () => {
    const amounts = vectors.amounts.flatMap((vector) =>
      vector.valid && vector.stroops !== undefined
        ? [{ amount: vector.amount, stroops: BigInt(vector.stroops) }]
        : [],
    );

    for (let left = 0; left < amounts.length; left += 1) {
      for (let right = 0; right < amounts.length; right += 1) {
        const expected =
          amounts[left].stroops < amounts[right].stroops
            ? -1
            : amounts[left].stroops > amounts[right].stroops
              ? 1
              : 0;
        expect(
          compareDecimals(amounts[left].amount, amounts[right].amount),
        ).toBe(expected);
      }
    }
  });

  it("checks memo byte lengths independently from the printable-ASCII rule", () => {
    for (const vector of vectors.memos) {
      expect(Buffer.byteLength(vector.value, "utf8"), vector.name).toBe(
        vector.byteLength,
      );
      expect(validateMemoByteLength(vector.value).valid, vector.name).toBe(
        vector.validLength,
      );
    }
  });

  it("matches Rust receipt hashes for valid field sets and optional values", () => {
    for (const vector of vectors.receipts) {
      // The Rust encoding accepts ledger 0 as a u32 boundary, but the
      // published quittance-receipt-v1 digest (#1263) rejects it: 0 is
      // the missing-ledger sentinel, not a settling payment's ledger.
      if (vector.ledger < 1) {
        expect(
          () =>
            computeCanonicalDigest({
              id: vector.invoiceId ?? undefined,
              paymentTxHash: vector.txHash,
              paymentLedger: vector.ledger,
              sellerPublicKey: vector.seller,
              payerPublicKey: vector.payer,
              amount: vector.amount,
              assetCode: vector.assetCode,
              assetIssuer: vector.assetIssuer ?? undefined,
              memo: vector.memo ?? undefined,
            }),
          vector.name,
        ).toThrow("ledger sequence");
        continue;
      }
      expect(
        computeCanonicalDigest({
          id: vector.invoiceId ?? undefined,
          paymentTxHash: vector.txHash,
          paymentLedger: vector.ledger,
          sellerPublicKey: vector.seller,
          payerPublicKey: vector.payer,
          amount: vector.amount,
          assetCode: vector.assetCode,
          assetIssuer: vector.assetIssuer ?? undefined,
          memo: vector.memo ?? undefined,
        }),
        vector.name,
      ).toBe(vector.digest);
    }
  });
});
