/**
 * unsubscribe.ts
 *
 * Signed unsubscribe links (issue #1261). A link names one (seller, address)
 * pair and is signed with HMAC-SHA256, so following it needs no session and
 * cannot be forged for another address or another seller.
 *
 * The key comes from EMAIL_LINK_SECRET. Without it a random per-process key is
 * used and a warning is logged: links then stop working after a restart, which
 * is acceptable for a demo and wrong for production.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { getConfig } from '../config/env';
import logger, { errorFields } from '../utils/log';

let fallbackSecret: string | null = null;

function secret(): string {
  const configured = getConfig().emailLinkSecret;
  if (configured) return configured;
  if (!fallbackSecret) {
    fallbackSecret = randomBytes(32).toString('hex');
    logger.warn('EMAIL_LINK_SECRET is not set: unsubscribe links will stop working after a restart');
  }
  return fallbackSecret;
}

export interface UnsubscribeClaim {
  sellerPublicKey: string;
  email: string;
}

function sign(payload: string): string {
  return createHmac('sha256', secret()).update(`unsubscribe:${payload}`).digest('base64url');
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function createUnsubscribeToken(claim: UnsubscribeClaim): string {
  const payload = Buffer.from(
    JSON.stringify({ s: claim.sellerPublicKey, e: normalizeEmail(claim.email) }),
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifyUnsubscribeToken(token: unknown): UnsubscribeClaim | null {
  if (typeof token !== 'string' || token.length > 2048) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof value?.s === 'string' && typeof value?.e === 'string' && value.s && value.e) {
      return { sellerPublicKey: value.s, email: value.e };
    }
  } catch {
    // fall through
  }
  return null;
}

export function buildUnsubscribeUrl(apiBaseUrl: string, claim: UnsubscribeClaim): string {
  const base = apiBaseUrl.replace(/\/+$/, '');
  return `${base}/api/email/unsubscribe?token=${encodeURIComponent(createUnsubscribeToken(claim))}`;
}

/** Reset the fallback key (tests only). */
export function resetUnsubscribeSecretForTests(): void {
  fallbackSecret = null;
}
