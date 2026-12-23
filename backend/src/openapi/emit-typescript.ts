/**
 * Minimal JSON Schema (draft 2020-12, as zod emits it) -> TypeScript emitter
 * for the frontend client types (issue #1280). Zero dependencies on purpose:
 * it only needs to understand the subset `z.toJSONSchema` produces.
 *
 * Output is types only, so it adds nothing to the frontend bundle.
 */

type Schema = { [key: string]: any };
type Document = { paths: Record<string, Record<string, any>>; components: { schemas: Record<string, Schema> } };

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propertyName(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name);
}

function docComment(text: string | undefined, indent: string): string {
  if (!text) return '';
  const lines = text.split('\n').map((line) => line.replace(/\*\//g, '*\\/'));
  return lines.length === 1
    ? `${indent}/** ${lines[0]} */\n`
    : `${indent}/**\n${lines.map((l) => `${indent} * ${l}`).join('\n')}\n${indent} */\n`;
}

export function schemaToTs(schema: Schema | boolean | undefined, indent = ''): string {
  if (schema === undefined || schema === true) return 'unknown';
  if (schema === false) return 'never';
  if (schema.$ref) return String(schema.$ref).split('/').pop()!;
  if ('const' in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((v: unknown) => JSON.stringify(v)).join(' | ');
  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) {
    const members: string[] = (schema.anyOf ?? schema.oneOf).map((s: Schema) => schemaToTs(s, indent));
    return [...new Set(members)].map((m) => (m.includes(' & ') ? `(${m})` : m)).join(' | ');
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.map((s: Schema) => `(${schemaToTs(s, indent)})`).join(' & ');
  }
  if (Array.isArray(schema.type)) {
    return schema.type.map((t: string) => schemaToTs({ ...schema, type: t }, indent)).join(' | ');
  }
  switch (schema.type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      const item = schemaToTs(schema.items, indent);
      return /^[A-Za-z0-9_]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
    }
    case 'object':
      return objectToTs(schema, indent);
    default:
      return 'unknown';
  }
}

function objectToTs(schema: Schema, indent: string): string {
  const properties: Record<string, Schema> = schema.properties ?? {};
  const required = new Set<string>(schema.required ?? []);
  const extra = schema.additionalProperties;
  const names = Object.keys(properties);
  if (names.length === 0) {
    if (extra && typeof extra === 'object' && Object.keys(extra).length > 0) {
      return `Record<string, ${schemaToTs(extra, indent)}>`;
    }
    return extra === false ? 'Record<string, never>' : 'Record<string, unknown>';
  }
  const inner = `${indent}  `;
  const lines = names.map((name) => {
    const prop = properties[name];
    const optional = required.has(name) ? '' : '?';
    return `${docComment(prop.description, inner)}${inner}${propertyName(name)}${optional}: ${schemaToTs(prop, inner)};`;
  });
  // `.loose()` objects (additionalProperties: {}) accept extra fields.
  if (extra !== undefined && extra !== false) lines.push(`${inner}[key: string]: unknown;`);
  return `{\n${lines.join('\n')}\n${indent}}`;
}

function pascal(operationId: string): string {
  return operationId.charAt(0).toUpperCase() + operationId.slice(1);
}

function parametersType(parameters: Schema[], location: 'path' | 'query'): string | undefined {
  const own = parameters.filter((p) => p.in === location);
  if (own.length === 0) return undefined;
  return schemaToTs({
    type: 'object',
    properties: Object.fromEntries(own.map((p) => [p.name, { ...p.schema, description: p.description }])),
    required: own.filter((p) => p.required).map((p) => p.name),
  });
}

/** Emits frontend/lib/generated/api-types.ts from the OpenAPI document. */
export function emitTypescript(document: Document): string {
  const out: string[] = [
    '/* eslint-disable */',
    '// GENERATED FILE - do not edit. Source: backend/openapi.json',
    '// Regenerate with `cd backend && npm run openapi:generate`.',
    '',
    '// ---- Components ----',
    '',
  ];
  for (const name of Object.keys(document.components.schemas).sort()) {
    const schema = document.components.schemas[name];
    out.push(`${docComment(schema.description, '')}export type ${name} = ${schemaToTs(schema)};`, '');
  }

  out.push('// ---- Operations ----', '');
  const index: string[] = [];
  for (const path of Object.keys(document.paths).sort()) {
    for (const method of Object.keys(document.paths[path]).sort()) {
      const op = document.paths[path][method];
      const name = pascal(op.operationId);
      const parameters: Schema[] = op.parameters ?? [];
      const members: string[] = [`  method: ${JSON.stringify(method)};`, `  path: ${JSON.stringify(path)};`];

      const pathParams = parametersType(parameters, 'path');
      if (pathParams) {
        out.push(`export type ${name}Params = ${pathParams};`);
        members.push(`  params: ${name}Params;`);
      }
      const query = parametersType(parameters, 'query');
      if (query) {
        out.push(`export type ${name}Query = ${query};`);
        members.push(`  query: ${name}Query;`);
      }
      const body = op.requestBody?.content?.['application/json']?.schema;
      if (body) {
        out.push(`export type ${name}Body = ${schemaToTs(body)};`);
        members.push(`  body: ${name}Body;`);
      }
      const responseLines: string[] = [];
      const successTypes: string[] = [];
      for (const status of Object.keys(op.responses).sort()) {
        const content = op.responses[status].content ?? {};
        const mediaType = Object.keys(content)[0];
        const schema = mediaType ? content[mediaType].schema : undefined;
        responseLines.push(`    ${status}: ${schema ? schemaToTs(schema, '    ') : 'void'};`);
        if (status.startsWith('2')) successTypes.push(schema ? schemaToTs(schema) : 'void');
      }
      out.push(`/** ${method.toUpperCase()} ${path}: ${op.summary} */`);
      out.push(`export type ${name}Response = ${successTypes.join(' | ') || 'void'};`);
      members.push(`  responses: {\n${responseLines.join('\n')}\n  };`);
      out.push(`export interface ${name}Operation {\n${members.join('\n')}\n}`, '');
      index.push(`  ${op.operationId}: ${name}Operation;`);
    }
  }
  out.push('/** Every operation by operationId. */', `export interface Operations {\n${index.join('\n')}\n}`, '');
  return out.join('\n');
}
