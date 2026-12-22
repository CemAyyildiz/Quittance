/**
 * Seller route roles for delegated invoice management.
 *
 * viewer   — read lists, history, exports
 * operator — viewer plus create, duplicate, extend, void, send
 * manager  — operator plus refund, anchor, import, mark uncollectible
 * owner    — the seller account itself; every seller action
 */

export type SellerRole = 'viewer' | 'operator' | 'manager' | 'owner';

export const ROLE_RANK: Record<SellerRole, number> = {
  viewer: 1,
  operator: 2,
  manager: 3,
  owner: 4,
};

export const DELEGATE_ROLES = ['viewer', 'operator', 'manager'] as const;
export type DelegateRole = (typeof DELEGATE_ROLES)[number];

export function isDelegateRole(value: unknown): value is DelegateRole {
  return typeof value === 'string' && (DELEGATE_ROLES as readonly string[]).includes(value);
}

export function roleSatisfies(actual: SellerRole, minimum: SellerRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[minimum];
}

export interface SellerRouteRule {
  method: string;
  pattern: RegExp;
  role: SellerRole;
  /** When true, a request with no session keeps the legacy sellerPublicKey path. */
  allowLegacy: boolean;
}

/**
 * One table of every seller route and the minimum role it needs.
 * Patterns match Express `req.path`.
 */
export const SELLER_ROUTE_ROLES: SellerRouteRule[] = [
  { method: 'GET', pattern: /^\/api\/invoices\/?$/, role: 'viewer', allowLegacy: true },
  { method: 'GET', pattern: /^\/api\/invoices\/stats\/?$/, role: 'viewer', allowLegacy: true },
  { method: 'GET', pattern: /^\/api\/invoices\/export\/?$/, role: 'viewer', allowLegacy: true },
  { method: 'GET', pattern: /^\/api\/invoices\/export\.csv\/?$/, role: 'viewer', allowLegacy: true },
  { method: 'GET', pattern: /^\/api\/invoices\/csv\/?$/, role: 'viewer', allowLegacy: true },
  { method: 'GET', pattern: /^\/api\/invoices\/[^/]+\/history\/?$/, role: 'viewer', allowLegacy: true },
  { method: 'GET', pattern: /^\/api\/invoices\/[^/]+\/proof-digest\/?$/, role: 'viewer', allowLegacy: true },
  { method: 'GET', pattern: /^\/api\/invoices\/[^/]+\/?$/, role: 'viewer', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/?$/, role: 'operator', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/duplicate\/?$/, role: 'operator', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/extend-expiry\/?$/, role: 'operator', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/cancel\/?$/, role: 'operator', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/send\/?$/, role: 'operator', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/partial-payment\/?$/, role: 'manager', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/refund\/?$/, role: 'manager', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/anchor\/prepare\/?$/, role: 'manager', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/anchor\/?$/, role: 'manager', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/import\/?$/, role: 'manager', allowLegacy: true },
  { method: 'POST', pattern: /^\/api\/invoices\/[^/]+\/uncollectible\/?$/, role: 'manager', allowLegacy: true },
  { method: 'GET', pattern: /^\/api\/seller\/memberships\/?$/, role: 'viewer', allowLegacy: false },
  { method: 'GET', pattern: /^\/api\/seller\/delegates\/?$/, role: 'owner', allowLegacy: false },
  { method: 'POST', pattern: /^\/api\/seller\/delegates\/?$/, role: 'owner', allowLegacy: false },
  { method: 'DELETE', pattern: /^\/api\/seller\/delegates\/[^/]+\/?$/, role: 'owner', allowLegacy: false },
];

const PUBLIC_INVOICE_GET = /^\/api\/invoices\/[^/]+\/?$/;

export function matchSellerRoute(method: string, path: string): SellerRouteRule | undefined {
  const upper = method.toUpperCase();
  return SELLER_ROUTE_ROLES.find((rule) => rule.method === upper && rule.pattern.test(path));
}

/** Pay-page reads stay public when the caller has no session. */
export function isPublicInvoiceLookup(method: string, path: string): boolean {
  return method.toUpperCase() === 'GET' && PUBLIC_INVOICE_GET.test(path);
}
