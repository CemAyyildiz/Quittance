/**
 * Every route definition the API serves. The OpenAPI generator documents
 * exactly this list and tests/openapi-contract.test.ts fails when an Express
 * route exists without an entry here.
 */
import type { RouteDefinition } from '../define-route';
import * as assets from './assets';
import * as auth from './auth';
import * as invoices from './invoices';
import * as payer from './payer';
import * as recurring from './recurring';
import * as seller from './seller';
import * as delegation from './seller-delegation';
import * as unmatchedPayments from './unmatched-payments';
import * as system from './system';
import * as webhooks from './webhooks';

export { assets, auth, delegation, invoices, payer, recurring, seller, system, unmatchedPayments, webhooks };

function definitionsOf(module: Record<string, unknown>): RouteDefinition[] {
  return Object.values(module).filter(
    (value): value is RouteDefinition =>
      !!value && typeof value === 'object' && 'operationId' in value && 'responses' in value,
  );
}

export const allRouteDefinitions: readonly RouteDefinition[] = [
  ...definitionsOf(system),
  ...definitionsOf(auth),
  ...definitionsOf(invoices),
  ...definitionsOf(assets),
  ...definitionsOf(recurring),
  ...definitionsOf(seller),
  ...definitionsOf(payer),
  ...definitionsOf(unmatchedPayments),
  ...definitionsOf(webhooks),
  ...definitionsOf(delegation),
];
