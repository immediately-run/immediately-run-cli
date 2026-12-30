import { watch, lstatSync, readdirSync, realpathSync, type FSWatcher } from 'node:fs';
import * as path from 'node:path';
import { isHiddenByName } from './treeFilter.js';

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
        if (dirs.get(rel)?.watcher === watcher) forget(rel);
        onError(err);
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

  arm('', false);
  return { close: () => forget('') };
};
