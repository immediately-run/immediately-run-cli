/*
 * A folder only the user can read, shared by a running server and the commands
 * that act on it from another process: `git-serve` keeps one in each root
 * (gitServe/state.ts), `dev` keeps one per project in the user's home
 * (devState.ts). Directory mode 0700, files 0600, one lock for every change.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

/** Creates the folder if absent and returns its path. The mode is re-asserted on
 *  every start, so a folder created by hand with a wider mode is narrowed. */
export const ensurePrivateDir = (dir: string): string => {
  if (existsSync(dir)) {
    const st = lstatSync(dir);
    if (!st.isDirectory()) {
      throw new Error(`${dir} exists and is not a directory; immediately.run keeps its state there.`);
    }
  } else {
    mkdirSync(dir, { mode: DIR_MODE, recursive: true });
  }
  chmodSync(dir, DIR_MODE);
  return dir;
};

/** Replaces a file of a private folder in one step, so a reader sees the old file
 *  or the new one and never a half-written one. */
export const writePrivateFile = (dir: string, name: string, content: string): void => {
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, content, { mode: FILE_MODE, flag: 'wx' });
  renameSync(tmp, join(dir, name));
};

const LOCK_FILE = '.lock';
const LOCK_WAIT_MS = 5000;
/** A lock in the old format (no holder pid) is stale after this long. */
const LOCK_STALE_MS = 30_000;
/** A live holder never holds the lock this long; past it, a reused pid is assumed. */
const LOCK_ABANDONED_MS = 10 * 60_000;

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** A lock file's content, or null when it is gone or unreadable. */
const readLock = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Whether a lock was left by a holder that can no longer release it. A lock
 * holds `<pid> <nonce>`; it is stale when that process is gone (the state
 * directory is local, so the pid is this machine's). Age alone never makes a
 * live holder's lock stale: a slow holder could release it and another take it
 * between the judgement and the removal (cli#63 review, round 2).
 */
const isStale = (content: string, mtimeMs: number): boolean => {
  const age = Date.now() - mtimeMs;
  const m = /^(\d+) [0-9a-f]+$/.exec(content);
  if (m === null) return age > LOCK_STALE_MS; // the old format, or a half-written lock
  return !processAlive(Number(m[1])) || age > LOCK_ABANDONED_MS;
};

/** Creates `path` exclusively with this holder's line; the line, or null if taken. */
const createLock = (path: string): string | null => {
  const line = `${process.pid} ${randomBytes(16).toString('hex')}`;
  let fd: number;
  try {
    fd = openSync(path, 'wx', FILE_MODE);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  }
  try {
    writeSync(fd, line);
  } finally {
    closeSync(fd);
  }
  return line;
};

/** Releases a lock only if it still holds this holder's line. */
const unlock = (path: string, held: string): void => {
  if (readLock(path) === held) rmSync(path, { force: true });
};

/** Whether `path` exists and is stale. */
const staleAt = (path: string): boolean => {
  const content = readLock(path);
  if (content === null) return false;
  try {
    return isStale(content, statSync(path).mtimeMs);
  } catch {
    return false;
  }
};

/** Pin the candidate inode while checking staleness so a competing takeover
 * cannot remove a replacement lock on the strength of the old lock's age. */
const takeOver = (lock: string): boolean => {
  const guard = `${lock}.takeover`;
  try {
    linkSync(lock, guard);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return true;
    if (code !== 'EEXIST') throw e;
    try {
      if (Date.now() - statSync(guard).ctimeMs > LOCK_STALE_MS) rmSync(guard);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    return false;
  }
  try {
    const pinned = statSync(guard, { bigint: true });
    const content = readLock(guard);
    if (content === null || !isStale(content, Number(pinned.mtimeMs))) return false;
    if (statSync(lock, { bigint: true }).ino === pinned.ino) rmSync(lock);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return true;
  } finally {
    rmSync(guard, { force: true });
  }
};

/** One attempt at the lock: the holder's line when taken, else whether to wait. */
const tryLock = (lock: string): { held: string } | 'retry' | 'wait' => {
  const held = createLock(lock);
  if (held !== null) return { held };
  if (!staleAt(lock)) return 'wait';
  return takeOver(lock) ? 'retry' : 'wait';
};

const busy = (lock: string): Error =>
  new Error(`${lock} is held by another immediately.run process; try again.`);

/**
 * Runs `fn` holding the folder's lock. A server and the commands beside it are
 * separate processes that each read a file here, change it and write it back;
 * without a lock the last writer wins, and a pairing racing a revocation could
 * write the revoked connection back.
 * Not re-entrant: a function that holds the lock calls the unlocked forms.
 */
export const withDirLock = <T>(dir: string, fn: () => T): T => {
  const lock = join(dir, LOCK_FILE);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const got = tryLock(lock);
    if (typeof got === 'object') {
      try {
        return fn();
      } finally {
        unlock(lock, got.held);
      }
    }
    if (got === 'wait') {
      if (Date.now() > deadline) throw busy(lock);
      sleepSync(10);
    }
  }
};

/** `withDirLock` for a server: it waits without blocking the event loop. */
export const withDirLockAsync = async <T>(dir: string, fn: () => T): Promise<T> => {
  const lock = join(dir, LOCK_FILE);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const got = tryLock(lock);
    if (typeof got === 'object') {
      try {
        return fn();
      } finally {
        unlock(lock, got.held);
      }
    }
    if (got === 'wait') {
      if (Date.now() > deadline) throw busy(lock);
      await new Promise((r) => setTimeout(r, 10));
    }
  }
};
