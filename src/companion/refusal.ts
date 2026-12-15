/*
 * A typed refusal a companion handler throws to answer `{ ok: false, code, message }`.
 * The codes are the host's registered refusal vocabulary (LOCAL_COMPANION_SPEC §4.2,
 * CAPABILITY_REFERENCE); the host maps them and writes its own message for the user.
 */
export type CompanionRefusalCode =
  | 'forbidden'
  | 'invalid-params'
  | 'invalid'
  | 'no-target'
  | 'conflict'
  | 'timeout'
  | 'cancelled'
  | 'unsupported'
  | 'unknown';

const CODES: ReadonlySet<string> = new Set<CompanionRefusalCode>([
  'forbidden', 'invalid-params', 'invalid', 'no-target', 'conflict', 'timeout', 'cancelled', 'unsupported', 'unknown',
]);

// A module run by `immediately.run companion` may import this class from another
// installed copy of the package, so `instanceof` checks a registry-wide brand.
const BRAND = Symbol.for('immediately.run/companion-refusal');

export class CompanionRefusal extends Error {
  readonly code: CompanionRefusalCode;
  constructor(code: CompanionRefusalCode, message: string) {
    super(message);
    this.name = 'CompanionRefusal';
    this.code = code;
    Object.defineProperty(this, BRAND, { value: true });
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    return (
      value instanceof Error &&
      (value as unknown as Record<symbol, unknown>)[BRAND] === true &&
      CODES.has((value as { code?: unknown }).code as string)
    );
  }
}
