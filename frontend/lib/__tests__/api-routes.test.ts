import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import routesJson from '../generated/routes.json';

const apiSource = fs.readFileSync(path.resolve(__dirname, '..', 'api.ts'), 'utf8');
const routeIds = Object.keys(routesJson.routes) as Array<keyof typeof routesJson.routes>;

describe('frontend API routes match the generated table', () => {
  it('references only route ids present in routes.json', () => {
    const referenced = [...apiSource.matchAll(/routePath\('([A-Za-z0-9_]+)'/g)].map(
      (match) => match[1],
    );

    expect(referenced.length).toBeGreaterThan(0);
    for (const id of referenced) {
      expect(routeIds).toContain(id);
    }
  });

  it('does not call the removed legacy stellar routes', () => {
    expect(apiSource).not.toContain('/stellar/payments');
    expect(apiSource).not.toContain('/stellar/transaction');
    expect(apiSource).not.toContain('/stellar/verify-payment');
  });

  it('every generated route has a method, path and policy', () => {
    for (const id of routeIds) {
      const route = routesJson.routes[id];
      expect(['GET', 'POST', 'PUT']).toContain(route.method);
      expect(route.path.startsWith('/')).toBe(true);
      expect(['public', 'payer', 'seller-owner', 'seller-any', 'dev-only']).toContain(
        route.policy,
      );
    }
  });
});
