/**
 * Configuration is read through src/config/env.ts (#1318). This guard fails
 * when `process.env` appears in another backend/src file outside tests. The
 * allowlist holds modules that still read their own tuning variables; move a
 * module into the schema and drop it from the list, never add to it.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

const SRC = join(__dirname, '..', 'src');
const ALLOWED = new Set([
  'config/env.ts',
  'config/stellar.ts',
  'events/invoice-event-bus.ts',
  'events/invoice-event-stream.ts',
  'lifecycle/runtime.ts',
  'lifecycle/server-lifecycle.ts',
  'lifecycle/storage-check.ts',
  'pdf/proof-cache.ts',
  'pdf/proof-link.ts',
  'pdf/proof-pdf.service.ts',
  'pdf/proof-render-pool.ts',
  'pdf/proof-renderer.ts',
  'pdf/proof-routes.ts',
  'routes/define-route.ts',
  'server-mvp.ts',
  'utils/log.ts',
  'utils/metrics.ts',
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sourceFiles(full);
    return /\.(ts|js)$/.test(name) && !/\.(test|spec)\.(ts|js)$/.test(name) ? [full] : [];
  });
}

describe('process.env access in backend/src', () => {
  it('reads configuration through config/env.ts', () => {
    const offenders = sourceFiles(SRC)
      .map((file) => relative(SRC, file).split(sep).join('/'))
      .filter((rel) => !ALLOWED.has(rel))
      .filter((rel) => /\bprocess\.env\b/.test(readFileSync(join(SRC, rel), 'utf8')));
    expect(offenders).toEqual([]);
  });
});
