/*
 * The folder `dev --bind tailscale` keeps its own files in
 * (LOCAL_DEVELOPMENT_SPEC §9.1): `~/.immediately-run/dev/`, mode 0700.
 *
 *   <host>.crt, <host>.key     the TLS certificate `dev` makes
 *   <project>/pairing.json     the project's one live pairing code, hashed
 *
 * It is in the user's home and not in the project, because `dev` could serve
 * anything in the project. That is also why both functions here refuse a folder
 * that turns out to be inside it.
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { ensurePrivateDir } from './privateDir.js';
import { createTreeFilter, isInside, type TreeFile } from './treeFilter.js';

/** The real path of something that may not exist yet: its nearest existing
 *  ancestor is resolved, and the rest is appended. */
const realPathOfPlanned = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPathOfPlanned(parent), basename(path));
  }
};

/** Throws when `path` lies inside the project, whatever links lead there. */
export const refuseInsideProject = (what: string, path: string, root: string): void => {
  if (!isInside(realpathSync.native(root), realPathOfPlanned(path))) return;
  throw new Error(
    `${what} (${path}) is inside ${root}, which this command serves. ` +
      'Serve a folder that does not contain it.',
  );
};

/** The folder itself, created on first use. */
export const ensureDevDir = (root: string): string => {
  const home = homedir();
  if (!isAbsolute(home)) throw new Error('This user has no home directory to keep the pairing code in.');
  const dir = join(home, '.immediately-run', 'dev');
  refuseInsideProject("immediately.run's own folder", dir, root);
  return ensurePrivateDir(dir);
};

/** The project's own part of it: the same one however the project is named, so
 *  `dev` and `dev pair` meet there. */
export const ensureProjectDir = (root: string): string => {
  const id = createHash('sha256').update(realpathSync.native(root)).digest('hex').slice(0, 32);
  return ensurePrivateDir(join(ensureDevDir(root), id));
};

/** TLS keys an earlier version of `dev` left where this one would serve them, relative
 *  to the root. At any depth: `dev packages/app` made its key in that folder.
 *  Null means the search failed, not that there are no keys. */
export const leftoverTlsKeys = (root: string): string[] | null => {
  let served: TreeFile[] | null;
  try {
    served = createTreeFilter(root, () => {}).list(Infinity);
  } catch {
    return null; // a search that fails must not stop `dev`
  }
  return served?.map((file) => file.path.slice(1)).filter((path) => path.toLowerCase().endsWith('.ts.net.key')) ?? null;
};
