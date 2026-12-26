/**
 * Seller delegation (issue #1209), on top of the seller session.
 *
 * Without `X-Acting-For` (or with the session's own account) the request is
 * the seller's own. With another seller in the header, that seller must have
 * granted the session account a role that covers the route
 * (auth/seller-roles.ts); `req.sellerAccount` then becomes that seller, so
 * the usual ownership checks (loadOwnedInvoice, ownedInvoice) apply to it.
 * `req.sellerActor` stays the session account and is recorded in history.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { StrKey } from '@stellar/stellar-sdk';
import { requiredRole, roleSatisfies, type SellerRole } from '../auth/seller-roles';
import { runWithSellerActor } from '../auth/seller-actor';
import { getSellerDelegateStore } from '../storage/seller-delegates';

declare global {
  namespace Express {
    interface Request {
      /** The signed-in wallet; differs from sellerAccount when acting for a seller. */
      sellerActor?: string;
      sellerRole?: SellerRole;
    }
  }
}

export const ACTING_FOR_HEADER = 'X-Acting-For';

function actingFor(req: Request): string | undefined {
  const value = req.get(ACTING_FOR_HEADER)?.trim();
  return value ? value : undefined;
}

type Denial = { status: number; code: string; error: string };

const NOT_DELEGATED: Denial = {
  status: 403, code: 'NOT_DELEGATED', error: 'This account has no delegation from that seller',
};
const OWNER_ONLY: Denial = {
  status: 403, code: 'DELEGATE_NOT_ALLOWED', error: 'Only the seller can use this route',
};
const ROLE_TOO_LOW: Denial = {
  status: 403, code: 'ROLE_FORBIDDEN', error: 'The delegated role does not allow this action',
};

/**
 * Runs `session` (requireSellerSession or optionalSellerSession), then
 * resolves X-Acting-For. With `optional`, a refused delegation falls back to
 * the anonymous view instead of a 403.
 */
export function withSellerDelegation(
  session: RequestHandler,
  options: { optional?: boolean } = {},
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    session(req, res, (error?: unknown) => {
      if (error) {
        next(error);
        return;
      }
      const actor = req.sellerAccount;
      if (!actor) {
        next();
        return;
      }
      const deny = (denial: Denial) => {
        if (options.optional) {
          req.sellerAccount = undefined;
          req.sellerTokenId = undefined;
          next();
          return;
        }
        res.status(denial.status).json({ success: false, code: denial.code, error: denial.error });
      };
      const proceed = (sellerAccount: string, role: SellerRole) => {
        req.sellerAccount = sellerAccount;
        req.sellerActor = actor;
        req.sellerRole = role;
        runWithSellerActor({ actor, sellerAccount }, () => next());
      };

      const seller = actingFor(req);
      if (!seller || seller === actor) {
        proceed(actor, 'owner');
        return;
      }
      if (!StrKey.isValidEd25519PublicKey(seller)) {
        deny(NOT_DELEGATED);
        return;
      }
      const minimum = requiredRole(req.method, req.route?.path ?? '');
      if (minimum === 'owner') {
        deny(OWNER_ONLY);
        return;
      }
      getSellerDelegateStore().get(seller, actor).then((delegation) => {
        if (!delegation) {
          deny(NOT_DELEGATED);
          return;
        }
        if (!roleSatisfies(delegation.role, minimum)) {
          deny(ROLE_TOO_LOW);
          return;
        }
        proceed(seller, delegation.role);
      }, next);
    });
  };
}
