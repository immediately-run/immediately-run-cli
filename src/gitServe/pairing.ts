/*
 * What a pairing code buys from `git-serve` (GIT_SERVE_SPEC §10.2, R-GS-24): a
 * connection of its own, with a token of its own. The rules for the code itself
 * are in ../pairingCode.ts.
 */

import {
  addConnectionLocked,
  withStateLock,
  withStateLockAsync,
  type ConnectionRecord,
} from './connections.js';
import { mintPairingCode, spendPairingCodeLocked, type ConnectionScope } from '../pairingCode.js';
import { ensureStateDir } from './state.js';

/** Mints the root's one live code, replacing any earlier one. */
export const createPairingCode = (
  root: string,
  scope: ConnectionScope,
  now: number = Date.now(),
): { code: string; expiresAt: number } => mintPairingCode(ensureStateDir(root), scope, now);

export type PairingResult =
  | { ok: true; record: ConnectionRecord; token: string }
  | { ok: false };

/** Exchanges a presented code for a connection, holding the state lock from the
 *  first read to the last write. */
export const exchangePairingCode = (
  root: string,
  presented: string,
  now: number = Date.now(),
): PairingResult => withStateLock(root, () => exchangeLocked(root, presented, now));

/** The same exchange for the server, waiting for the lock without blocking. */
export const exchangePairingCodeAsync = (
  root: string,
  presented: string,
  now: number = Date.now(),
): Promise<PairingResult> => withStateLockAsync(root, () => exchangeLocked(root, presented, now));

const exchangeLocked = (root: string, presented: string, now: number): PairingResult => {
  const spent = spendPairingCodeLocked(ensureStateDir(root), presented, now);
  if (!spent.ok) return { ok: false };
  const made = addConnectionLocked(root, spent.scope, new Date(now));
  return { ok: true, record: made.record, token: made.token };
};
