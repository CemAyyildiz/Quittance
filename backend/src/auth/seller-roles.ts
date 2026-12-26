/**
 * Seller roles for delegated invoice management (issue #1209).
 *
 * viewer   — read lists, history, stats and exports
 * operator — viewer plus create, edit, duplicate, extend, void and send
 * manager  — operator plus partial payments, refunds, anchoring, import and
 *            marking uncollectible
 * owner    — the seller account itself; every seller action
 *
 * A delegate acts for a seller by sending `X-Acting-For: <seller G...>` with
 * its own session. Routes that are not listed here are owner-only.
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

/** Minimum role per `METHOD /express/route/path`. */
const ROUTE_ROLES: Record<string, DelegateRole> = {
  'GET /api/invoices': 'viewer',
  'GET /api/invoices/stats': 'viewer',
  'GET /api/invoices/export': 'viewer',
  'GET /api/invoices/export.csv': 'viewer',
  'GET /api/invoices/csv': 'viewer',
  'POST /api/invoices/lookup': 'viewer',
  'GET /api/invoices/:id': 'viewer',
  'GET /api/invoices/:id/history': 'viewer',
  'GET /api/invoices/:id/proof-digest': 'viewer',
  'GET /api/invoices/:id/proof.pdf': 'viewer',
  'GET /api/recurring/subscriptions': 'viewer',
  // Settings: delegates read them (invoice defaults); only the owner saves.
  'GET /api/seller/profile': 'viewer',
  'POST /api/invoices': 'operator',
  'PATCH /api/invoices/:id': 'operator',
  'POST /api/invoices/:id/duplicate': 'operator',
  'POST /api/invoices/:id/extend-expiry': 'operator',
  'POST /api/invoices/:id/cancel': 'operator',
  'POST /api/invoices/:id/send': 'operator',
  'POST /api/invoices/:id/proof-link': 'operator',
  'POST /api/invoices/:id/partial-payment': 'manager',
  'POST /api/invoices/:id/refund': 'manager',
  'POST /api/invoices/:id/anchor/prepare': 'manager',
  'POST /api/invoices/:id/anchor': 'manager',
  'POST /api/invoices/import': 'manager',
  'POST /api/invoices/:id/uncollectible': 'manager',
};

/** The role a delegate needs for a route, or `owner` when delegates may not use it. */
export function requiredRole(method: string, routePath: string): SellerRole {
  return ROUTE_ROLES[`${method.toUpperCase()} ${routePath}`] ?? 'owner';
}
