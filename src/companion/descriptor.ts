/*
 * The method description a companion publishes (LOCAL_COMPANION_SPEC §2), checked
 * here against the same rules the host applies to the `describe` reply
 * (site-main `companionSession.ts`), so a bad descriptor fails when the companion
 * starts instead of as a refused offer in the browser.
 */
import {
  DESCRIPTION_LENGTH,
  METHOD_ID_LENGTH,
  METHOD_ID_PATTERN,
  METHOD_LIMIT,
  REPLY_LIMITS,
  TITLE_LENGTH,
} from './constants.js';

export type JsonSchema = Record<string, unknown>;

export interface CompanionMethodDescription {
  /** Lowercase dot-separated identifier, e.g. `inventory.check`; at most 64 characters. */
  method: string;
  /** Plain text, at most 80 characters, shown to the user in the consent dialog. */
  title: string;
  /** Plain text, at most 320 characters, shown to the user in the consent dialog. */
  description: string;
  /** Draft-07 schema for the method's one JSON-object argument. Local `$ref`s only. */
  paramsSchema: JsonSchema;
  /** Draft-07 schema for the successful result. Local `$ref`s only. */
  resultSchema: JsonSchema;
}

export interface CompanionDescriptor {
  schemaVersion: 1;
  methods: readonly CompanionMethodDescription[];
}

const CONTROL = /[\p{Cc}\p{Bidi_Control}]/u;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** The schema's first non-local reference or `$id`, if any: each schema is its own root. */
const nonLocalReference = (schema: JsonSchema): string | undefined => {
  const pending: unknown[] = [schema];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node)) pending.push(...node);
    else if (isRecord(node))
      for (const [key, child] of Object.entries(node)) {
        if (key === '$id') return '$id';
        if (key === '$ref' && (typeof child !== 'string' || (child !== '#' && !child.startsWith('#/'))))
          return `$ref ${JSON.stringify(child)}`;
        pending.push(child);
      }
  }
  return undefined;
};

const label = (value: unknown, limit: number) =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !CONTROL.test(value);

/** Throws an Error naming the first rule the descriptor breaks; returns it unchanged otherwise. */
export const validateCompanionDescriptor = (value: unknown): CompanionDescriptor => {
  const fail = (message: string): never => {
    throw new Error(`Invalid companion descriptor: ${message}`);
  };
  if (!isRecord(value) || !exactKeys(value, ['schemaVersion', 'methods']) || value.schemaVersion !== 1)
    fail('expected exactly { schemaVersion: 1, methods }');
  const methods = (value as Record<string, unknown>).methods;
  if (!Array.isArray(methods) || methods.length === 0 || methods.length > METHOD_LIMIT)
    fail(`methods must list 1 to ${METHOD_LIMIT} methods`);
  const seen = new Set<string>();
  for (const [index, entry] of (methods as unknown[]).entries()) {
    const where = isRecord(entry) && typeof entry.method === 'string' ? entry.method : `methods[${index}]`;
    if (!isRecord(entry) || !exactKeys(entry, ['method', 'title', 'description', 'paramsSchema', 'resultSchema']))
      fail(`${where} must have exactly method, title, description, paramsSchema and resultSchema`);
    const method = entry as Record<string, unknown>;
    if (typeof method.method !== 'string' || method.method.length > METHOD_ID_LENGTH || !METHOD_ID_PATTERN.test(method.method))
      fail(`${where}: the identifier must be lowercase dot-separated segments, at most ${METHOD_ID_LENGTH} characters`);
    if (seen.has(method.method as string)) fail(`${where} is listed twice`);
    seen.add(method.method as string);
    if (!label(method.title, TITLE_LENGTH))
      fail(`${where}: title must be 1 to ${TITLE_LENGTH} characters of plain text`);
    if (!label(method.description, DESCRIPTION_LENGTH))
      fail(`${where}: description must be 1 to ${DESCRIPTION_LENGTH} characters of plain text`);
    for (const key of ['paramsSchema', 'resultSchema'] as const) {
      const schema = method[key];
      if (!isRecord(schema)) fail(`${where}: ${key} must be a JSON Schema object`);
      const reference = nonLocalReference(schema as JsonSchema);
      if (reference) fail(`${where}: ${key} uses ${reference}; only references within the schema are allowed`);
    }
  }
  // The describe reply carries the descriptor plus a small envelope; leave it room.
  if (Buffer.byteLength(JSON.stringify(value)) > REPLY_LIMITS.describe - 1024)
    fail(`the descriptor is larger than the ${REPLY_LIMITS.describe / 1024} KiB describe reply allows`);
  return value as unknown as CompanionDescriptor;
};
