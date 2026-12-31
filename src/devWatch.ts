import { watch, lstatSync, readdirSync, realpathSync, type FSWatcher } from 'node:fs';
import * as path from 'node:path';
import { isHiddenByName } from './treeFilter.js';

const ROOT_WATCH_RETRY_MS = 1000;

/** Linux's recursive fs.watch creates child watches in its own event handler.
 *  A synchronous throw there (e.g. EACCES from inotify) escapes the outer
 *  watcher's error listener. Own that traversal so a failure is local to one
 *  subtree. Other platforms keep Node's existing backend. */
export const watchProject = (
  root: string,
  onChange: (eventType: string, rel: string) => void,
  onError: (err: unknown) => void,
): { close(): void } => {
  if (process.platform !== 'linux') {
    const watcher = watch(root, { recursive: true }, (eventType, filename) => {
      if (filename) onChange(eventType, filename.split(path.sep).join('/'));
    });
    watcher.on('error', onError);
    return watcher;
  }

  const realRoot = realpathSync.native(root);
  const dirs = new Map<string, { watcher: FSWatcher; dev: number; ino: number }>();
  let rootRetry: ReturnType<typeof setTimeout> | undefined;

  const forget = (rel: string) => {
    if (!dirs.has(rel)) return;
    for (const [dir, { watcher }] of dirs) {
      if (dir === rel || rel === '' || dir.startsWith(`${rel}/`)) {
        dirs.delete(dir);
        watcher.close();
      }
    }
  };

  const arm = (rel: string, announceEntries: boolean) => {
    try {
      const dir = path.join(realRoot, rel);
      const st = lstatSync(dir, { throwIfNoEntry: false });
      const current = dirs.get(rel);
      const sameDir = st?.isDirectory() && current?.dev === st.dev && current.ino === st.ino;
      if (rel !== '' && !sameDir) forget(rel);
      if (!st?.isDirectory() || sameDir) return;

      const watcher = watch(dir, (eventType, name) => {
        if (dirs.get(rel)?.watcher !== watcher) return;
        // Linux reports a move of the watched inode as a rename, often with
        // the root's basename rather than an empty filename.
        if (rel === '' && (eventType === 'rename' || !name)) {
          let sameRoot = false;
          try {
            const now = lstatSync(dir, { throwIfNoEntry: false });
            sameRoot = now?.isDirectory() === true && now.dev === st.dev && now.ino === st.ino;
          } catch (err) {
            onError(err);
          }
          if (!sameRoot) {
            rearmRoot();
            return;
          }
        }
        if (!name) {
          scan(rel, true);
          return;
        }
        const child = rel ? `${rel}/${name}` : name;
        if (isHiddenByName(child)) return;
        onChange(eventType, child);
        if (eventType === 'rename') arm(child, true);
      });
      dirs.set(rel, { watcher, dev: st.dev, ino: st.ino });
      watcher.on('error', (err) => {
        onError(err);
        if (dirs.get(rel)?.watcher !== watcher) return;
        if (rel === '') rearmRoot();
        else forget(rel);
      });
      scan(rel, announceEntries);
    } catch (err) {
      onError(err);
    }
  };

  const scan = (rel: string, announceEntries: boolean) => {
    try {
      for (const entry of readdirSync(path.join(realRoot, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (isHiddenByName(child)) continue;
        // A directory may already contain files by the time its watch is armed.
        if (announceEntries) onChange('rename', child);
        if (entry.isDirectory()) arm(child, announceEntries);
      }
    } catch (err) {
      onError(err);
    }
  };

  // Unlike a child, the root has no parent watch to rediscover it. If it
  // cannot be rearmed immediately, retry without closing the SSE connection.
  const recoverRoot = (announceEntries: boolean) => {
    rootRetry = undefined;
    arm('', announceEntries);
    if (!dirs.has('')) {
      rootRetry = setTimeout(() => recoverRoot(true), ROOT_WATCH_RETRY_MS);
    } else if (announceEntries) {
      // The scan replays current paths (including possible same-size edits).
      // A root rename also triggers a tree diff when only deletions occurred.
      onChange('rename', '');
    }
  };
  const rearmRoot = () => {
    forget('');
    recoverRoot(true);
  };

  recoverRoot(false);
  return { close: () => {
    clearTimeout(rootRetry);
    forget('');
  } };
};
