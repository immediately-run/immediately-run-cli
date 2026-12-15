/*
 * Strict JSON for the companion wire (LOCAL_COMPANION_SPEC §4.2): well-formed UTF-8,
 * no duplicate keys, nesting at most 24, at most 65,536 values, finite numbers. Every
 * check runs before any parsed value is used.
 */
import jsonc from 'jsonc-parser';
import { JSON_DEPTH_LIMIT, JSON_VALUE_LIMIT } from './constants.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const parseBoundedJSON = (bytes: Uint8Array): unknown => {
  const text = decoder.decode(bytes);
  const containers: (Set<string> | null)[] = [];
  let values = 0;
  const invalid = (): never => {
    throw new Error('Invalid wire JSON');
  };
  const count = () => {
    if (++values > JSON_VALUE_LIMIT) invalid();
  };
  const begin = (container: Set<string> | null) => {
    count();
    containers.push(container);
    if (containers.length > JSON_DEPTH_LIMIT) invalid();
  };
  jsonc.visit(
    text,
    {
      onObjectBegin: () => begin(new Set()),
      onArrayBegin: () => begin(null),
      onObjectEnd: () => void containers.pop(),
      onArrayEnd: () => void containers.pop(),
      onObjectProperty(key) {
        const keys = containers.at(-1);
        if (!keys || keys.has(key)) invalid();
        keys!.add(key);
      },
      onLiteralValue(value) {
        count();
        if (typeof value === 'number' && !Number.isFinite(value)) invalid();
      },
      onError: invalid,
    },
    { disallowComments: true },
  );
  return JSON.parse(text);
};
