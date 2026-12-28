import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { isMockEnabled } from '../api-config';

const ORIGINAL_MOCK = process.env.NEXT_PUBLIC_USE_MOCK;
const ORIGINAL_NODE_ENV = process.env.NODE_ENV;

describe('isMockEnabled', () => {
  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_USE_MOCK;
    // Keep non-production for most tests
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    if (ORIGINAL_MOCK === undefined) {
      delete process.env.NEXT_PUBLIC_USE_MOCK;
    } else {
      process.env.NEXT_PUBLIC_USE_MOCK = ORIGINAL_MOCK;
    }
    process.env.NODE_ENV = ORIGINAL_NODE_ENV ?? 'test';
  });

  it('returns true when NEXT_PUBLIC_USE_MOCK is exactly "true" in non-production', () => {
    vi.stubEnv('NEXT_PUBLIC_USE_MOCK', 'true');
    expect(isMockEnabled()).toBe(true);
  });

  it('returns false when NEXT_PUBLIC_USE_MOCK is "false"', () => {
    vi.stubEnv('NEXT_PUBLIC_USE_MOCK', 'false');
    expect(isMockEnabled()).toBe(false);
  });

  it('returns false when NEXT_PUBLIC_USE_MOCK is unset', () => {
    expect(isMockEnabled()).toBe(false);
  });

  it('returns false when NEXT_PUBLIC_USE_MOCK is "TRUE" (case-sensitive)', () => {
    vi.stubEnv('NEXT_PUBLIC_USE_MOCK', 'TRUE');
    expect(isMockEnabled()).toBe(false);
  });

  it('returns false when NEXT_PUBLIC_USE_MOCK is "1"', () => {
    vi.stubEnv('NEXT_PUBLIC_USE_MOCK', '1');
    expect(isMockEnabled()).toBe(false);
  });

  it('returns false when NEXT_PUBLIC_USE_MOCK is empty string', () => {
    vi.stubEnv('NEXT_PUBLIC_USE_MOCK', '');
    expect(isMockEnabled()).toBe(false);
  });

  it('returns false when NEXT_PUBLIC_USE_MOCK is "true" with surrounding spaces', () => {
    // The check is an exact string comparison — padded values are not the
    // literal "true" and must not enable the mock.
    for (const value of [' true', 'true ', ' true ']) {
      vi.stubEnv('NEXT_PUBLIC_USE_MOCK', value);
      expect(isMockEnabled()).toBe(false);
    }
  });

  it('hard-blocks mock when NODE_ENV is production even if USE_MOCK=true', () => {
    process.env.NEXT_PUBLIC_USE_MOCK = 'true';
    process.env.NODE_ENV = 'production';
    expect(isMockEnabled()).toBe(false);
  });
});
