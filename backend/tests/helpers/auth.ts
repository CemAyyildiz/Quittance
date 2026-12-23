import { createSellerSessionToken } from '../../src/http/seller-session';

export const TEST_SESSION_SECRET = 'test-session-secret';

/** Build a signed seller session token for a test. */
export function sessionToken(sellerPublicKey: string, secret = TEST_SESSION_SECRET): string {
  process.env.SELLER_SESSION_SECRET ||= TEST_SESSION_SECRET;
  return createSellerSessionToken(sellerPublicKey, { secret });
}

/** Authorization header value for a seller session. */
export function bearer(sellerPublicKey: string, secret = TEST_SESSION_SECRET): string {
  return `Bearer ${sessionToken(sellerPublicKey, secret)}`;
}

/** Authorization header object for a seller session. */
export function authHeaders(
  sellerPublicKey: string,
  secret = TEST_SESSION_SECRET,
): Record<string, string> {
  return { authorization: bearer(sellerPublicKey, secret) };
}
