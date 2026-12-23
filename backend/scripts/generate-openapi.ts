/**
 * Generates the committed API artefacts from src/routes/definitions:
 *   - backend/openapi.json                      (OpenAPI 3.1 document)
 *   - frontend/lib/generated/api-types.ts       (TypeScript types for the client)
 *
 *   npm run openapi:generate   # write both files
 *   npm run openapi:check      # exit 1 if either committed file is stale (CI)
 */
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { buildOpenApiDocument, serializeOpenApiDocument } from '../src/openapi/build-document';
import { emitTypescript } from '../src/openapi/emit-typescript';

const backendDir = path.resolve(__dirname, '..');
const document = buildOpenApiDocument();
const outputs: Array<[string, string]> = [
  [path.join(backendDir, 'openapi.json'), serializeOpenApiDocument(document)],
  [
    path.join(backendDir, '..', 'frontend', 'lib', 'generated', 'api-types.ts'),
    emitTypescript(document as unknown as Parameters<typeof emitTypescript>[0]),
  ],
];

const check = process.argv.includes('--check');
let stale = false;
for (const [file, content] of outputs) {
  const relative = path.relative(path.join(backendDir, '..'), file);
  if (check) {
    let current = '';
    try {
      current = readFileSync(file, 'utf8');
    } catch {
      // A missing file is stale too.
    }
    if (current !== content) {
      stale = true;
      console.error(`${relative} is out of date. Run: cd backend && npm run openapi:generate`);
    }
  } else {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    console.log(`wrote ${relative}`);
  }
}
if (stale) process.exit(1);
if (check) console.log('OpenAPI document and client types are up to date.');
