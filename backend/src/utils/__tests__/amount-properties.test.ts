import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addDecimalAmounts,
  amountToStroops,
  compareDecimals,
  MAX_STROOPS,
  subtractDecimalAmounts,
} from "../amount-compare";

const STROOPS_PER_UNIT = 10_000_000n;

function toDecimal(stroops: bigint): string {
  const whole = stroops / STROOPS_PER_UNIT;
  const fraction = (stroops % STROOPS_PER_UNIT)
    .toString()
    .padStart(7, "0")
    .replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

describe("decimal amount properties", () => {
  it("round-trips every generated stroop amount exactly", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: MAX_STROOPS }), (stroops) => {
        expect(amountToStroops(toDecimal(stroops))).toBe(stroops);
      }),
    );
  });

  it("orders generated decimal amounts consistently with integer stroops", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: MAX_STROOPS }),
        fc.bigInt({ min: 0n, max: MAX_STROOPS }),
        (left, right) => {
          const expected = left < right ? -1 : left > right ? 1 : 0;
          expect(compareDecimals(toDecimal(left), toDecimal(right))).toBe(
            expected,
          );
        },
      ),
    );
  });

  it("preserves additivity and subtraction for representable amounts", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: MAX_STROOPS }),
        fc.bigInt({ min: 0n, max: MAX_STROOPS }),
        (left, right) => {
          fc.pre(left + right <= MAX_STROOPS);

          const sum = addDecimalAmounts(toDecimal(left), toDecimal(right));
          expect(amountToStroops(sum)).toBe(left + right);
          expect(
            amountToStroops(subtractDecimalAmounts(sum, toDecimal(right))),
          ).toBe(left);
        },
      ),
    );
  });
});
