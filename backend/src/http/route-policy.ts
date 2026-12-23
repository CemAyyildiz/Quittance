/**
 * One table of every API route and its access policy (issue #1313).
 *
 * `policy`:
 * - `public`       anyone, no session needed
 * - `payer`        payer-facing route, no seller session needed
 * - `seller-owner` seller session, and the session must own the `:id` invoice
 * - `seller-any`   any seller with a valid session
 * - `dev-only`     never registered in production
 */
export type RoutePolicy = 'public' | 'payer' | 'seller-owner' | 'seller-any' | 'dev-only';

export interface RouteDefinition {
  readonly id: string;
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly path: string;
  readonly policy: RoutePolicy;
  readonly budget: number;
}

export const ROUTE_POLICIES: readonly RouteDefinition[] = Object.freeze([
  { id: 'getRoot', method: 'GET', path: '/', policy: 'public', budget: 120 },
  { id: 'streamInvoiceEvents', method: 'GET', path: '/api/invoices/:id/events', policy: 'public', budget: 30 },
  { id: 'streamSellerEvents', method: 'GET', path: '/api/events', policy: 'seller-any', budget: 30 },
  { id: 'healthCheck', method: 'GET', path: '/api/health', policy: 'public', budget: 120 },
  { id: 'healthCheckDetail', method: 'GET', path: '/api/health/detail', policy: 'public', budget: 120 },
  { id: 'createInvoice', method: 'POST', path: '/api/invoices', policy: 'seller-any', budget: 60 },
  { id: 'importInvoices', method: 'POST', path: '/api/invoices/import', policy: 'seller-any', budget: 10 },
  { id: 'getInvoiceStats', method: 'GET', path: '/api/invoices/stats', policy: 'seller-any', budget: 60 },
  { id: 'exportInvoices', method: 'GET', path: '/api/invoices/export', policy: 'seller-any', budget: 10 },
  { id: 'exportInvoicesCsv', method: 'GET', path: '/api/invoices/export.csv', policy: 'seller-any', budget: 10 },
  { id: 'listInvoicesCsv', method: 'GET', path: '/api/invoices/csv', policy: 'seller-any', budget: 10 },
  { id: 'getInvoiceById', method: 'GET', path: '/api/invoices/:id', policy: 'public', budget: 120 },
  { id: 'listInvoices', method: 'GET', path: '/api/invoices', policy: 'seller-any', budget: 60 },
  { id: 'getInvoiceHistory', method: 'GET', path: '/api/invoices/:id/history', policy: 'seller-owner', budget: 60 },
  { id: 'recordPartialPayment', method: 'POST', path: '/api/invoices/:id/partial-payment', policy: 'seller-owner', budget: 60 },
  { id: 'getProofDigest', method: 'GET', path: '/api/invoices/:id/proof-digest', policy: 'seller-owner', budget: 60 },
  { id: 'prepareAnchorProof', method: 'POST', path: '/api/invoices/:id/anchor/prepare', policy: 'seller-owner', budget: 30 },
  { id: 'anchorProof', method: 'POST', path: '/api/invoices/:id/anchor', policy: 'seller-owner', budget: 30 },
  { id: 'getPaymentInfo', method: 'GET', path: '/api/invoices/:id/payment-info', policy: 'payer', budget: 120 },
  { id: 'duplicateInvoice', method: 'POST', path: '/api/invoices/:id/duplicate', policy: 'seller-owner', budget: 30 },
  { id: 'cancelInvoice', method: 'POST', path: '/api/invoices/:id/cancel', policy: 'seller-owner', budget: 30 },
  { id: 'markUncollectible', method: 'POST', path: '/api/invoices/:id/uncollectible', policy: 'seller-owner', budget: 30 },
  { id: 'sendInvoiceEmail', method: 'POST', path: '/api/invoices/:id/send', policy: 'seller-owner', budget: 20 },
  { id: 'unsubscribeEmailGet', method: 'GET', path: '/api/email/unsubscribe', policy: 'public', budget: 60 },
  { id: 'unsubscribeEmailPost', method: 'POST', path: '/api/email/unsubscribe', policy: 'public', budget: 60 },
  { id: 'getEmailPreferences', method: 'GET', path: '/api/email/preferences', policy: 'seller-any', budget: 60 },
  { id: 'updateEmailPreferences', method: 'PUT', path: '/api/email/preferences', policy: 'seller-any', budget: 60 },
  { id: 'extendInvoiceExpiry', method: 'POST', path: '/api/invoices/:id/extend-expiry', policy: 'seller-owner', budget: 30 },
  { id: 'verifyPayment', method: 'POST', path: '/api/invoices/:id/verify', policy: 'payer', budget: 60 },
  { id: 'refundInvoice', method: 'POST', path: '/api/invoices/:id/refund', policy: 'seller-owner', budget: 30 },
  { id: 'simulatePayment', method: 'POST', path: '/api/invoices/:id/simulate-payment', policy: 'dev-only', budget: 10 },
  { id: 'getStellarAccount', method: 'GET', path: '/api/stellar/account', policy: 'dev-only', budget: 10 },
]);

export function findRoutePolicy(id: string): RouteDefinition | undefined {
  return ROUTE_POLICIES.find((route) => route.id === id);
}

export function isDevOnlyPolicy(policy: RoutePolicy): boolean {
  return policy === 'dev-only';
}

/**
 * OpenAPI security requirement for a policy. Shared with the generated
 * document so the spec and the runtime cannot drift.
 */
export function openApiSecurityForPolicy(
  policy: RoutePolicy,
): Array<Record<string, string[]>> {
  if (policy === 'seller-owner' || policy === 'seller-any') {
    return [{ sellerSession: [] }];
  }
  return [];
}

export default { ROUTE_POLICIES, findRoutePolicy, openApiSecurityForPolicy };
