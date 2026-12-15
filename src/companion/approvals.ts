/*
 * Plan, then apply (LOCAL_COMPANION_SPEC §4.2): a companion whose effect needs a
 * human decision returns a preview with a one-time approval token, and applies only
 * when the same token comes back, unexpired, for the same operation. Approving the
 * connection never satisfies this; a token is single-use, and a new preview
 * replaces the pending one.
 */
import { randomBytes } from 'node:crypto';
import { CompanionRefusal } from './refusal.js';

export interface ApprovalStore<T> {
  /** Record `value` as the pending plan for `operation`; returns its approval token. */
  propose(operation: string, value: T): string;
  /** Take the pending plan if `token` matches it; refuses `forbidden` otherwise. Single use. */
  consume(operation: string, token: unknown): T;
  /** Drop any pending plan (on disconnect, or when the state it described changed). */
  clear(): void;
}

export const createApprovalStore = <T>({
  ttlMs = 5 * 60_000,
  now = () => performance.now(),
}: { ttlMs?: number; now?: () => number } = {}): ApprovalStore<T> => {
  let pending: { operation: string; token: string; until: number; value: T } | undefined;
  return {
    propose(operation, value) {
      const token = randomBytes(24).toString('base64url');
      pending = { operation, token, until: now() + ttlMs, value };
      return token;
    },
    consume(operation, token) {
      const selected = pending;
      if (!selected || selected.operation !== operation || selected.token !== token || selected.until < now())
        throw new CompanionRefusal('forbidden', 'The preview is missing or expired; review the plan again');
      pending = undefined;
      return selected.value;
    },
    clear() {
      pending = undefined;
    },
  };
};
