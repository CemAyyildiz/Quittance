import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { amountToStroops, formatStroops } from '../formatStroops';
import { memoValidate } from '../memoValidate';
import { parseAmount } from '../amountParse';

interface SharedVectors {
  amounts: Array<{
    amount: string;
    valid: boolean;
    frontendConversionValid: boolean;
    parsingValid: boolean;
    stroops?: string;
    formatted?: string;
  }>;
  memos: Array<{
    name: string;
    value: string;
    byteLength: number;
    validLength: boolean;
    printableAscii: boolean;
  }>;
}

const vectors = JSON.parse(
  readFileSync(resolve(process.cwd(), '../testdata/shared-vectors.json'), 'utf8'),
) as SharedVectors;

describe('shared Rust/TypeScript vectors', () => {
  it('parses exact amount boundaries and formats their integer stroops', () => {
    for (const vector of vectors.amounts) {
      const stroops = amountToStroops(vector.amount);
      expect(stroops !== undefined, vector.amount).toBe(vector.frontendConversionValid);
      expect(parseAmount(vector.amount) !== undefined, vector.amount).toBe(vector.parsingValid);
      if (vector.stroops !== undefined) {
        expect(formatStroops(vector.stroops)).toBe(vector.formatted);
      }
    }
  });

  it('validates UTF-8 memo byte boundaries without confusing bytes and characters', () => {
    for (const vector of vectors.memos) {
      expect(new TextEncoder().encode(vector.value).length, vector.name).toBe(vector.byteLength);
      expect(memoValidate(vector.value).valid, vector.name).toBe(vector.validLength);
    }
  });
});
