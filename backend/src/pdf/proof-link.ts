/**
 * Signed, expiring proof links for the payer (issue #1262).
 *
 * token = base64url(JSON {i: invoiceId, x: expiry in epoch seconds}) "." base64url(HMAC-SHA256)
 * The MAC covers a scheme prefix and the payload, so a token minted for one
 * invoice cannot open another, and changing the expiry breaks it.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import logger, { errorFields } from '../utils/log';

const SCHEME = 'quittance-proof-link-v1.';

let processSecret: Buffer | undefined;

function secret(): Buffer {
  const configured = process.env.PROOF_LINK_SECRET;
  if (configured && configured.trim()) return Buffer.from(configured.trim(), 'utf8');
  if (!processSecret) {
    processSecret = randomBytes(32);
    if (process.env.NODE_ENV !== 'test') {
      logger.warn('PROOF_LINK_SECRET is not set: proof links are signed with a per-process key and stop working on restart.');
    }
  }
  return processSecret;
}

function mac(payload: string): Buffer {
  return createHmac('sha256', secret()).update(SCHEME).update(payload).digest();
}

export function createProofToken(invoiceId: string, expiresAt: Date): string {
  const payload = Buffer.from(JSON.stringify({ i: invoiceId, x: Math.floor(expiresAt.getTime() / 1000) })).toString('base64url');
  return `${payload}.${mac(payload).toString('base64url')}`;
}

export type ProofTokenCheck = { ok: true; expiresAt: Date } | { ok: false; reason: 'invalid' | 'expired' };

export function verifyProofToken(token: unknown, invoiceId: string, now = new Date()): ProofTokenCheck {
  if (typeof token !== 'string' || token.length > 512) return { ok: false, reason: 'invalid' };
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra !== undefined) return { ok: false, reason: 'invalid' };

  const expected = mac(payload);
  const given = Buffer.from(signature, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' };

  let claim: { i?: unknown; x?: unknown };
  try {
    claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (claim.i !== invoiceId || typeof claim.x !== 'number' || !Number.isFinite(claim.x)) {
    return { ok: false, reason: 'invalid' };
  }
  const expiresAt = new Date(claim.x * 1000);
  if (expiresAt.getTime() <= now.getTime()) return { ok: false, reason: 'expired' };
  return { ok: true, expiresAt };
}

/** For tests: forget the per-process key. */
export function resetProofLinkSecretForTests(): void {
  processSecret = undefined;
}
