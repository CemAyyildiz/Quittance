/**
 * Builds the OpenAPI 3.1 document from the route definitions (issue #1280).
 *
 * zod v4's built-in `z.toJSONSchema` (draft 2020-12, the dialect OpenAPI 3.1
 * uses) converts every schema. Schemas tagged with `meta({ id })` come back in
 * `$defs`; they are hoisted into `components.schemas` and their `$ref`s
 * rewritten, so the document (and the generated frontend types) share one
 * named definition per model.
 *
 * Determinism: maps that zod does not order for us (paths, methods, status
 * codes, components) are emitted in sorted order; schema-internal order is
 * the declaration order, which is stable by construction. No timestamps.
 */
import { z } from 'zod';
import { allRouteDefinitions } from '../routes/definitions';
import { toOpenApiPath, type RouteDefinition } from '../routes/define-route';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
type IoMode = 'input' | 'output';

export const OPENAPI_INFO = {
  title: 'Quittance API (MVP)',
  version: '1.0.0',
  description:
    'Generated from backend/src/routes/definitions by `npm run openapi:generate`. Do not edit by hand.\n\n' +
    'Every error response uses the envelope `{ success: false, code, error, requestId, ...optional fields }`.',
};

class ComponentCollector {
  readonly schemas: Record<string, JsonObject> = {};

  convert(schema: z.ZodType, io: IoMode): JsonObject {
    // A named schema used as the root (e.g. the error envelope) still becomes
    // a component plus a $ref, exactly like a named schema nested deeper.
    const id = z.globalRegistry.get(schema)?.id;
    if (id) {
      const ref = `#/components/schemas/${id}`;
      const inlined = this.inline(schema, io);
      // Newer zod releases hoist a named root schema into $defs themselves and
      // return a bare $ref; the component was already added by inline().
      const alreadyHoisted = Object.keys(inlined).length === 1 && inlined.$ref === ref;
      if (!alreadyHoisted) this.add(id, inlined);
      return { $ref: ref };
    }
    return this.inline(schema, io);
  }

  private add(id: string, normalised: JsonObject): void {
    const existing = this.schemas[id];
    if (existing && JSON.stringify(existing) !== JSON.stringify(normalised)) {
      throw new Error(`Component ${id} has two different shapes (is it used as both input and output?)`);
    }
    this.schemas[id] = normalised;
  }

  private inline(schema: z.ZodType, io: IoMode): JsonObject {
    const raw = z.toJSONSchema(schema, {
      target: 'draft-2020-12',
      io,
      // Transforms and refinements have no JSON Schema form; document the
      // shape they accept and leave the refinement to the server.
      unrepresentable: 'any',
    }) as JsonObject;
    const defs = (raw.$defs ?? {}) as Record<string, JsonObject>;
    delete raw.$defs;
    delete raw.$schema;
    delete raw.id;
    for (const [id, def] of Object.entries(defs)) this.add(id, rewriteRefs(def) as JsonObject);
    return rewriteRefs(raw) as JsonObject;
  }
}

function rewriteRefs(value: Json): Json {
  if (Array.isArray(value)) return value.map(rewriteRefs);
  if (value && typeof value === 'object') {
    const out: JsonObject = {};
    for (const [key, child] of Object.entries(value)) {
      // zod emits a long validation regex next to format: date / date-time;
      // the format already says it, and the regex would bloat every field.
      if (key === 'pattern' && (value.format === 'date-time' || value.format === 'date')) continue;
      out[key] =
        key === '$ref' && typeof child === 'string'
          ? child.replace(/^#\/\$defs\//, '#/components/schemas/')
          : rewriteRefs(child);
    }
    return out;
  }
  return value;
}

function sortedRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) out[key] = record[key];
  return out;
}

function isOptional(schema: z.ZodType): boolean {
  return schema.safeParse(undefined).success;
}

function parametersFor(def: RouteDefinition, components: ComponentCollector): JsonObject[] {
  const parameters: JsonObject[] = [];
  const add = (location: 'path' | 'query', shape: Record<string, z.ZodType>) => {
    for (const [name, field] of Object.entries(shape)) {
      const schema = components.convert(field, 'input');
      const { description, example, ...rest } = schema;
      parameters.push({
        name,
        in: location,
        required: location === 'path' ? true : !isOptional(field),
        ...(description !== undefined ? { description } : {}),
        ...(example !== undefined ? { example } : {}),
        schema: rest,
      });
    }
  };
  if (def.params) add('path', def.params.shape as Record<string, z.ZodType>);
  if (def.query) add('query', def.query.shape as Record<string, z.ZodType>);
  for (const [name, header] of Object.entries(def.headers ?? {})) {
    parameters.push({
      name,
      in: 'header',
      required: header.required ?? false,
      description: header.description,
      schema: components.convert(header.schema ?? z.string(), 'input'),
    });
  }
  return parameters;
}

function operationFor(def: RouteDefinition, components: ComponentCollector): JsonObject {
  const operation: JsonObject = {
    operationId: def.operationId,
    summary: def.summary,
    ...(def.description ? { description: def.description } : {}),
    tags: def.tags,
  };
  const parameters = parametersFor(def, components);
  if (parameters.length) operation.parameters = parameters;
  if (def.body) {
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: components.convert(def.body, 'input'),
          ...(def.bodyExample !== undefined ? { example: def.bodyExample as Json } : {}),
        },
      },
    };
  }
  const responses: JsonObject = {};
  for (const status of Object.keys(def.responses).sort()) {
    const response = def.responses[Number(status)];
    const entry: JsonObject = { description: response.description };
    if (response.headers) {
      const headers: JsonObject = {};
      for (const [name, description] of Object.entries(response.headers)) {
        headers[name] = { description, schema: { type: 'string' } };
      }
      entry.headers = headers;
    }
    if (response.schema) {
      entry.content = {
        [response.contentType ?? 'application/json']: {
          schema: components.convert(response.schema, 'output'),
          ...(response.example !== undefined ? { example: response.example as Json } : {}),
        },
      };
    }
    responses[status] = entry;
  }
  operation.responses = responses;
  return operation;
}

/** The complete document. Pure and deterministic: same definitions, same JSON. */
export function buildOpenApiDocument(
  definitions: readonly RouteDefinition[] = allRouteDefinitions,
): JsonObject {
  const components = new ComponentCollector();
  const paths: Record<string, Record<string, JsonObject>> = {};
  const seen = new Set<string>();
  for (const def of definitions) {
    if (seen.has(def.operationId)) throw new Error(`Duplicate operationId ${def.operationId}`);
    seen.add(def.operationId);
    const path = toOpenApiPath(def.path);
    paths[path] ??= {};
    if (paths[path][def.method]) throw new Error(`Duplicate definition for ${def.method} ${def.path}`);
    paths[path][def.method] = operationFor(def, components);
  }
  const sortedPaths: JsonObject = {};
  for (const path of Object.keys(paths).sort()) sortedPaths[path] = sortedRecord(paths[path]);

  return {
    openapi: '3.1.0',
    info: OPENAPI_INFO,
    servers: [{ url: 'http://localhost:3001', description: 'Local MVP server' }],
    paths: sortedPaths,
    components: { schemas: sortedRecord(components.schemas) },
  };
}

/** Serialised form written to backend/openapi.json (trailing newline for clean diffs). */
export function serializeOpenApiDocument(document: JsonObject = buildOpenApiDocument()): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
