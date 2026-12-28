/**
 * Seller delegation on the dashboard (issue #1209): the sellers the signed-in
 * wallet can act for, and which one it acts for now. The choice is sent as
 * X-Acting-For by `sellerApi` (lib/api.ts); the backend enforces the role.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { getSellerMemberships, type SellerMembership, type SellerRole } from './api';
import { getActingFor, setActingFor, subscribeSellerSession } from './seller-session';

const RANK: Record<SellerRole, number> = { viewer: 1, operator: 2, manager: 3, owner: 4 };

/** True when `role` covers `minimum` (viewer < operator < manager < owner). */
export function roleAllows(role: SellerRole, minimum: SellerRole): boolean {
  return RANK[role] >= RANK[minimum];
}

export interface SellerDelegationState {
  /** The account itself first, then the sellers that delegated to it. */
  memberships: SellerMembership[];
  /** The seller acted for, or null for the account itself. */
  actingFor: string | null;
  /** The role for the seller currently shown. */
  role: SellerRole;
  choose: (sellerAccount: string | null) => void;
}

export function useSellerDelegation(account: string | null | undefined, signedIn: boolean): SellerDelegationState {
  const [memberships, setMemberships] = useState<SellerMembership[]>([]);
  const stored = useSyncExternalStore(subscribeSellerSession, getActingFor, () => null);

  useEffect(() => {
    if (!account || !signedIn) {
      setMemberships([]);
      return;
    }
    let cancelled = false;
    getSellerMemberships().then(
      (rows) => {
        if (!cancelled) setMemberships(rows);
      },
      () => {
        if (!cancelled) setMemberships([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [account, signedIn]);

  const membership = stored ? memberships.find((row) => row.sellerAccount === stored) : undefined;
  // A stored seller that no longer delegates to this account is dropped.
  useEffect(() => {
    if (stored && memberships.length > 0 && !membership) setActingFor(null);
  }, [stored, memberships, membership]);

  const choose = useCallback(
    (sellerAccount: string | null) => setActingFor(sellerAccount && sellerAccount !== account ? sellerAccount : null),
    [account],
  );

  return {
    memberships,
    actingFor: membership ? membership.sellerAccount : null,
    role: membership ? membership.role : 'owner',
    choose,
  };
}
