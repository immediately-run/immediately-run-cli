/*
 * What `dev` may show of a project folder (LOCAL_DEVELOPMENT_SPEC §6.3, D-LD-3,
 * D-LD-5). `/tree`, `/blob` and `/watch` all ask this module, so a file one of
 * them hides cannot be read through another.
 *
 * Hidden, by name:
 *   - any part of the path called `.git` or `node_modules`, at any depth and in
 *     any letter case (a Mac's disk usually ignores case);
 *   - anything git ignores, when the folder or one above it holds a `.git`.
 *
 * The name is not enough: git judges a symbolic link by the link's own name, so
 * a link to `.env` is "not ignored". A path that passes is therefore followed
 * to the real file, which must lie inside the project and pass the same test.
 *
 * When git cannot answer, the file is neither shown nor called hidden: the
 * verdict is `unknown`, and the server answers 503.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import * as path from 'node:path';

export type PathVerdict = 'visible' | 'hidden' | 'unknown';

export type Resolved =
  /** `file` is the real path on disk: open this one, not the path asked for. */
  | { kind: 'file'; file: string }
  /** Hidden, missing or outside the project. The caller must not say which. */
  | { kind: 'absent' }
  | { kind: 'unknown' };

export interface TreeFile {
  path: string; // relative to the served folder, leading slash, '/'-separated
  size: number;
  type: 'blob';
}

export interface TreeFilter {
  /** Whether the served folder is inside a git repository. */
  readonly inRepo: boolean;
  /** Follows `rel` to the file it names, judging every step. */
  resolve(rel: string): Resolved;
  /** The visible files, sorted. It stops one past `cap`, so the caller can tell an
   *  overflow from a full list (LD2-5). Null when git cannot list them. */
  list(cap: number): TreeFile[] | null;
  /** The subset of changed paths that may be announced. */
  announceable(rels: readonly string[]): string[];
}

const HIDDEN_NAMES: ReadonlySet<string> = new Set(['.git', 'node_modules']);

/** The half of the filter that needs no subprocess. */
export const isHiddenByName = (rel: string): boolean =>
  rel.split('/').some((part) => HIDDEN_NAMES.has(part.toLowerCase()));

/**
 * Whether `realRoot` or a folder above it holds a `.git`. `git rev-parse` is not
 * asked: it fails the same way without a repository and for one it refuses to
 * open, and the second must not switch the ignore rules off.
 */
const isInsideRepo = (realRoot: string): boolean => {
  for (let dir = realRoot; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return true;
    if (dir === path.dirname(dir)) return false;
  }
};

/** Inherited variables that would make git read another repository, or read a
 *  path as a pattern. Every other one stays: `GIT_CONFIG_GLOBAL`, for example, can
 *  name the excludes file that hides a `.env`. */
const REDIRECTING_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
];

const filterEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const name of REDIRECTING_ENV) delete env[name];
  return env;
};

/** Runs git in the served folder. */
const runGit = (realRoot: string, args: readonly string[], input?: string): string =>
  execFileSync('git', ['-C', realRoot, ...args], {
    encoding: 'utf8',
    env: filterEnv(),
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  });

/** A path as `check-ignore` must be given it: the leading `./` keeps a name such as
 *  `:(top)x` a name. (The command refuses `--literal-pathspecs`.) */
const asName = (rel: string): string => (rel === '' ? '' : `./${rel}`);

const LS_FILES = ['ls-files', '-co', '--exclude-standard', '-z'];

const exitStatus = (e: unknown): number | null =>
  (e as { status?: number | null } | null)?.status ?? null;

/** What a failed git run said, on one line, safe to print to a terminal. */
const failureText = (e: unknown): string => {
  const { stderr, message } = e as { stderr?: string | Buffer; message?: string };
  const said = String(stderr ?? '').trim() || String(message ?? e);
  // A path can hold control characters, and git repeats the path.
  return said.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 300);
};

/** Distinct errors kept, and so printed, per session. The previewed app picks
 *  the paths, and each path can make a distinct error. */
const MAX_LOGGED_ERRORS = 50;

const walk = (root: string, dir: string, out: string[]): string[] => {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (isHiddenByName(rel)) continue;
    if (entry.isDirectory()) walk(root, rel, out);
    else if (entry.isFile() || entry.isSymbolicLink()) out.push(rel);
  }
  return out;
};

const toRel = (realRoot: string, file: string): string =>
  path.relative(realRoot, file).split(path.sep).join('/');

/** Whether `file` is `realRoot` or in it. Both are real paths. */
export const isInside = (realRoot: string, file: string): boolean => {
  const rel = path.relative(realRoot, file);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** The path with every link followed, spelled as the disk spells it; null when
 *  it names nothing. The plain `realpathSync` keeps the letter case it was given. */
const realPathOf = (file: string): string | null => {
  try {
    return realpathSync.native(file);
  } catch {
    return null;
  }
};

export const createTreeFilter = (
  root: string,
  log: (line: string) => void = (line) => console.error(line),
): TreeFilter => {
  // The served folder may itself be reached through a link.
  const realRoot = realpathSync.native(root);
  const inRepo = isInsideRepo(realRoot);

  const logged = new Set<string>();
  const logOnce = (text: string): void => {
    if (logged.has(text) || logged.size >= MAX_LOGGED_ERRORS) return;
    logged.add(text);
    log(`Could not check .gitignore, so nothing was served for this request: ${text}`);
  };

  const judge = (rel: string): PathVerdict => {
    if (isHiddenByName(rel)) return 'hidden';
    if (!inRepo) return 'visible';
    try {
      runGit(realRoot, ['check-ignore', '-q', '--', asName(rel)]);
      return 'hidden'; // exit 0
    } catch (e) {
      if (exitStatus(e) === 1) return 'visible';
      logOnce(failureText(e));
      return 'unknown';
    }
  };

  return {
    inRepo,

    resolve: (rel) => {
      const asked = judge(rel);
      if (asked !== 'visible') return { kind: asked === 'hidden' ? 'absent' : 'unknown' };
      const file = realPathOf(path.join(realRoot, rel));
      if (file === null || !isInside(realRoot, file)) return { kind: 'absent' };
      const realRel = toRel(realRoot, file);
      if (realRel !== rel) {
        const real = judge(realRel);
        if (real !== 'visible') return { kind: real === 'hidden' ? 'absent' : 'unknown' };
      }
      return { kind: 'file', file };
    },

    list: (cap) => {
      let names: Set<string>;
      if (inRepo) {
        // `git ls-files -co` lists tracked and untracked files, so uncommitted
        // work is in it, which is the whole point of `dev`.
        try {
          names = new Set(runGit(realRoot, LS_FILES).split('\0').filter(Boolean));
        } catch (e) {
          logOnce(failureText(e));
          return null;
        }
      } else {
        names = new Set(walk(realRoot, '', []));
      }
      const files: TreeFile[] = [];
      const realDirs = new Map<string, string | null>();
      const realDirOf = (dir: string): string | null => {
        let real = realDirs.get(dir);
        if (real === undefined) realDirs.set(dir, (real = realPathOf(dir)));
        return real;
      };
      for (const rel of names) {
        if (isHiddenByName(rel)) continue;
        const file = path.join(realRoot, rel);
        try {
          let st = lstatSync(file);
          if (st.isSymbolicLink()) {
            // A link is listed when the file it leads to is, so no second git
            // run is needed: `names` is exactly what git does not hide.
            const target = realPathOf(file);
            if (target === null || !isInside(realRoot, target)) continue;
            const targetRel = toRel(realRoot, target);
            if (!names.has(targetRel) || isHiddenByName(targetRel)) continue;
            st = statSync(target);
          } else if (realDirOf(path.dirname(file)) !== path.dirname(file)) {
            // A tracked file whose folder has since become a link.
            continue;
          }
          if (!st.isFile()) continue;
          files.push({ path: `/${rel}`, size: st.size, type: 'blob' });
          if (files.length > cap) break;
        } catch {
          /* deleted since it was listed */
        }
      }
      return files.sort((a, b) => (a.path < b.path ? -1 : 1));
    },

    announceable: (rels) => {
      const named = rels.filter((rel) => !isHiddenByName(rel));
      if (!inRepo || named.length === 0) return named;
      let ignored: Set<string>;
      try {
        // One git run for the whole batch, however many events it holds (LD2-4).
        const out = runGit(realRoot, ['check-ignore', '-z', '--stdin'], named.map(asName).join('\0') + '\0');
        ignored = new Set(out.split('\0').filter(Boolean));
      } catch {
        // Exit 1 is "none is ignored". On a real failure the names are still
        // announced: an event carries no content, and live reload must go on.
        return named;
      }
      return named.filter((rel) => !ignored.has(asName(rel)));
    },
  };
};

/**
 * Why `dev` cannot serve this folder, or null. Git ignoring the folder is not
 * enough: a `.gitignore` that lists what to keep does that before the first
 * commit. No visible file is not enough either: a new repository has none. Both
 * together mean every file in it is hidden.
 */
export const ignoredRootProblem = (root: string): string | null => {
  const realRoot = realpathSync.native(root);
  if (!isInsideRepo(realRoot)) return null;
  try {
    runGit(realRoot, ['check-ignore', '-q', '--', '.']);
    if (runGit(realRoot, LS_FILES) !== '') return null;
  } catch {
    return null; // not ignored, or git cannot say: each request then judges for itself
  }
  return (
    `git ignores ${root}, so every file in it is hidden and there is nothing to serve. ` +
    'Serve another folder, or change the .gitignore rule that covers this one.'
  );
};
