import type { NextFunction, Request, Response } from 'express';
import { extractBaseAddress, StrKey } from '@stellar/stellar-sdk';
import {
  isPublicInvoiceLookup,
  matchSellerRoute,
  roleSatisfies,
  type SellerRole,
} from '../auth/seller-roles';
import { runWithSellerActor } from '../auth/seller-actor';
import {
  readBearerToken,
  SellerSessionError,
  verifySellerSession,
} from '../auth/seller-session';
import { NETWORK_PASSPHRASE } from '../config/stellar';
import {
  loadAuthConfig,
  verifyWalletToken,
  WalletSessionError,
} from '../services/wallet-session';
import { getSellerDelegateStore } from '../storage/seller-delegates';

export interface SellerAccess {
  sessionAccount: string;
  sellerAccount: string;
  role: SellerRole;
}

declare global {
  namespace Express {
    interface Request {
      sellerAccess?: SellerAccess;
    }
  }
}

function actingForHeader(req: Request): string | undefined {
  const value = req.get('X-Acting-For');
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stampSellerOnRequest(req: Request, sellerAccount: string): void {
  if (req.query && typeof req.query === 'object') {
    (req.query as Record<string, unknown>).sellerPublicKey = sellerAccount;
  }
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    const requested = req.body.sellerPublicKey;
    if (
      typeof requested === 'string' &&
      StrKey.isValidMed25519PublicKey(requested) &&
      extractBaseAddress(requested) === sellerAccount
    ) {
      return;
    }
    req.body.sellerPublicKey = sellerAccount;
  }
}

/** Accept a wallet-signed session, and the test HMAC session used by unit tests. */
function verifySessionAccount(token: string): string {
  if (token.split('.').length === 3) {
    const config = loadAuthConfig(process.env, NETWORK_PASSPHRASE);
    if (!config) throw new SellerSessionError('INVALID_SESSION');
    try {
      return verifyWalletToken(config, token);
    } catch (error) {
      const code = error instanceof WalletSessionError ? error.code : 'INVALID_SESSION';
      throw new SellerSessionError(code === 'EXPIRED_SESSION' ? 'EXPIRED_SESSION' : 'INVALID_SESSION');
    }
  }
  return verifySellerSession(token);
}

async function resolveRole(
  sessionAccount: string,
  actingFor: string,
): Promise<SellerRole | undefined> {
  if (sessionAccount === actingFor) return 'owner';
  const row = await getSellerDelegateStore().get(actingFor, sessionAccount);
  return row?.role;
}

/**
 * Resolve `(session account, acting-for)` to a role for seller routes.
 * Unknown pairs are rejected with 403. Requests with no session keep the
 * legacy sellerPublicKey path so existing callers continue to work until
 * wallet-signed sessions replace it.
 */
export async function sellerAccessMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const rule = matchSellerRoute(req.method, req.path);
  if (!rule) {
    next();
    return;
  }

  const token = readBearerToken(req.get('Authorization') ?? undefined);
  const actingFor = actingForHeader(req);
  const sessionRequired = !rule.allowLegacy || Boolean(actingFor);

  if (!token) {
    if (sessionRequired && !(isPublicInvoiceLookup(req.method, req.path) && !actingFor)) {
      res.status(401).json({ success: false, code: 'SESSION_REQUIRED', error: 'Seller session is required' });
      return;
    }
    next();
    return;
  }

  let sessionAccount: string;
  try {
    sessionAccount = verifySessionAccount(token);
  } catch (error) {
    const code = error instanceof SellerSessionError ? error.code : 'INVALID_SESSION';
    res.status(401).json({ success: false, code, error: 'Seller session is invalid' });
    return;
  }

  const sellerAccount = actingFor ?? sessionAccount;
  if (!StrKey.isValidEd25519PublicKey(sellerAccount)) {
    res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Unknown seller delegation' });
    return;
  }

  const role = await resolveRole(sessionAccount, sellerAccount);
  if (!role) {
    res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Unknown seller delegation' });
    return;
  }

  // Delegate management is owner-only and always uses the session account.
  if (rule.role === 'owner' && (role !== 'owner' || sellerAccount !== sessionAccount)) {
    res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Only the seller owner can manage delegates' });
    return;
  }

  if (!roleSatisfies(role, rule.role)) {
    res.status(403).json({ success: false, code: 'FORBIDDEN', error: 'Role cannot perform this action' });
    return;
  }

  req.sellerAccess = { sessionAccount, sellerAccount, role };
  stampSellerOnRequest(req, sellerAccount);
  runWithSellerActor({ actor: sessionAccount, sellerAccount }, () => next());
}
