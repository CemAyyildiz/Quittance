/**
 * no-console.test.ts (#1278)
 *
 * All runtime logging goes through src/utils/log.ts so lines are structured
 * and redacted. This guard fails if `console.` appears in backend/src outside
 * test files (__tests__/ directories and *.test.ts / *.spec.ts) and the logger
 * implementation itself.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';

const SRC = join(__dirname, '..', 'src');
const EXCLUDED_FILES = new Set([join('utils', 'log.ts')]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === '__tests__' ? [] : sourceFiles(full);
    return /\.(ts|js)$/.test(name) && !/\.(test|spec)\.(ts|js)$/.test(name) ? [full] : [];
  });
}

describe('no console.* in backend/src', () => {
  it('uses the structured logger everywhere', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const rel = relative(SRC, file);
      if (EXCLUDED_FILES.has(rel)) continue;
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/\bconsole\./.test(line)) offenders.push(`${rel.split(sep).join('/')}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
