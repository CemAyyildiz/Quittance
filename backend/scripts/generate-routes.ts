/**
 * Generates frontend/lib/generated/routes.json from the backend policy table.
 * Run from backend/: npm run routes:generate
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROUTE_POLICIES } from '../src/http/route-policy';

const outPath = path.resolve(__dirname, '..', '..', 'frontend', 'lib', 'generated', 'routes.json');

const routes: Record<string, { method: string; path: string; policy: string }> = {};
for (const route of ROUTE_POLICIES) {
  routes[route.id] = { method: route.method, path: route.path, policy: route.policy };
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ routes }, null, 2) + '\n');
console.log(`Wrote ${Object.keys(routes).length} routes to ${outPath}`);
