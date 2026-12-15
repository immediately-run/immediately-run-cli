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

export class CompanionRefusal extends Error {
  readonly code: CompanionRefusalCode;
  constructor(code: CompanionRefusalCode, message: string) {
    super(message);
    this.name = 'CompanionRefusal';
    this.code = code;
  }
}
