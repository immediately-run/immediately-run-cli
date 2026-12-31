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

import { execFileSync, spawnSync } from 'node:child_process';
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
  announceable(rels: readonly string[], recovering?: boolean): string[];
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

/** Inherited variables that would make git read another repository, read a path in
 *  another way, or refuse one. Every other one stays: `GIT_CONFIG_GLOBAL`, for example,
 *  can name the excludes file that hides a `.env`. */
const MISLEADING_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_PREFIX',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
  'GIT_LITERAL_PATHSPECS',
];

const filterEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const name of MISLEADING_ENV) delete env[name];
  // Diagnostics must not be mistaken for an unreadable ignore file.
  for (const name of Object.keys(env)) if (name.startsWith('GIT_TRACE')) delete env[name];
  // Trace2 can also be enabled in the user's Git config; unset is not enough.
  env.GIT_TRACE2 = env.GIT_TRACE2_PERF = env.GIT_TRACE2_EVENT = '0';
  return env;
};

const gitArgs = (realRoot: string, args: readonly string[]): string[] => [
  '-C', realRoot,
  // Neither ignore checks nor listings need a file monitor, whose hook can write to stderr.
  ...(['check-ignore', 'ls-files'].includes(args[0]) ? ['-c', 'core.fsmonitor=false'] : []),
  ...args,
];

const gitOptions = (input?: string) => ({
  encoding: 'utf8' as const,
  env: filterEnv(),
  input,
  stdio: 'pipe' as const,
  maxBuffer: 256 * 1024 * 1024,
});

const runGit = (realRoot: string, args: readonly string[], input?: string): string =>
  execFileSync('git', gitArgs(realRoot, args), gitOptions(input));

/** A path as `check-ignore` must be given it: the leading `./` keeps a name such as
 *  `:(top)x` a name. (The command refuses `--literal-pathspecs`.) */
const asName = (rel: string): string => (rel === '' ? '' : `./${rel}`);

const LS_FILES = ['ls-files', '-co', '--exclude-standard', '-z'];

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
  let entries;
  try {
    entries = readdirSync(path.join(root, dir), { withFileTypes: true });
  } catch (e) {
    // A folder this user may not read has nothing to serve, nor has one that just went away.
    if (dir !== '') return out;
    throw e;
  }
  for (const entry of entries) {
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

/** A key two spellings of one name share on a disk that takes them for the same. */
const foldName = (rel: string): string => rel.normalize('NFC').toLowerCase();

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
  // A `git init` during the session counts at once. A `.git` that goes away does not:
  // git then fails, and nothing is shown until `dev` is started again.
  let seenRepo = false;
  const inRepo = (): boolean => (seenRepo ||= isInsideRepo(realRoot));

  const logged = new Set<string>();
  const logOnce = (text: string): void => {
    if (logged.has(text) || logged.size >= MAX_LOGGED_ERRORS) return;
    logged.add(text);
    log(`Could not check .gitignore, so nothing was served for this request: ${text}`);
  };

  const checkIgnore = (rel: string, probe = false): PathVerdict => {
    const args = ['check-ignore', '-q', ...(probe ? ['--no-index'] : []), '--', asName(rel)];
    const { error, stderr, status, signal } = spawnSync('git', gitArgs(realRoot, args), gitOptions());
    // Exit 1 alone can mean git could not start, and even exit 0 can warn that
    // an ignore file could not be read. Inspect stderr on both paths.
    if (!error && !stderr.trim()) {
      if (status === 0) return 'hidden';
      if (status === 1) return 'visible';
    }
    logOnce(failureText({ stderr, message: error?.message ?? `git check-ignore exited with ${signal ?? status}` }));
    return 'unknown';
  };

  const judge = (rel: string): PathVerdict => {
    if (isHiddenByName(rel)) return 'hidden';
    return inRepo() ? checkIgnore(rel) : 'visible';
  };

  const filter: TreeFilter = {
    get inRepo() {
      return inRepo();
    },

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
      if (inRepo()) {
        // `ls-files` can succeed without reading a linked .gitignore. Probe a
        // root-level path first, even if tracked, without treating its being
        // ignored as an error. Unrelated listing warnings remain harmless.
        if (checkIgnore('.gitignore', true) === 'unknown') return null;
        // `-co` includes uncommitted work. Git can also succeed after skipping
        // an unreadable nested ignore file. Check its exclude-file diagnostic
        // in a fixed locale, not the unrelated "could not open directory"
        // warning for a directory whose contents Git didn't list at all.
        const options = gitOptions();
        options.env.LC_ALL = 'C';
        const { stdout, stderr, status, signal, error } = spawnSync('git', gitArgs(realRoot, LS_FILES), options);
        if (error || status !== 0 || /^warning: unable to access '/m.test(stderr)) {
          logOnce(failureText({ stderr, message: error?.message ?? `git ls-files exited with ${signal ?? status}` }));
          return null;
        }
        names = new Set(stdout.split('\0').filter(Boolean));
      } else {
        names = new Set(walk(realRoot, '', []));
      }
      const files: TreeFile[] = [];
      // Names are not compared as they are spelled: git can list `Src/a.ts` where the disk
      // says `src`, after a rename that changed only the case, and accents can differ too.
      const linked = new Map<string, boolean>();
      /** Whether `rel` is a link or lies behind one. */
      const usesLink = (rel: string): boolean => {
        if (rel === '.') return false;
        let uses = linked.get(rel);
        if (uses === undefined) {
          uses = usesLink(path.posix.dirname(rel)) || lstatSync(path.join(realRoot, rel)).isSymbolicLink();
          linked.set(rel, uses);
        }
        return uses;
      };
      let folded: Map<string, string> | undefined;
      /** Whether git lists the file at `rel`, which is spelled as the disk spells it. */
      const isListed = (rel: string): boolean => {
        if (names.has(rel)) return true;
        folded ??= new Map([...names].map((name) => [foldName(name), name]));
        const other = folded.get(foldName(rel));
        return (
          other !== undefined &&
          !usesLink(other) &&
          realPathOf(path.join(realRoot, other)) === path.join(realRoot, rel)
        );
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
            if (!isListed(targetRel) || isHiddenByName(targetRel)) continue;
            st = statSync(target);
          } else if (usesLink(path.posix.dirname(rel))) {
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

    announceable: (rels, recovering = false) => {
      const named = rels.filter((rel) => !isHiddenByName(rel));
      if (!inRepo() || named.length === 0) return named;
      if (recovering) {
        // A recovery scan can include paths inside a submodule. check-ignore
        // rejects the entire batch in that case. Use the same visible files
        // as /tree instead; on listing failure only the root resync is sent.
        const files = filter.list(Infinity);
        if (files === null) return [];
        const visible = new Set(files.map(({ path }) => path.slice(1)));
        return named.filter((rel) => visible.has(rel));
      }
      // One git run for the whole batch, however many events it holds (LD2-4).
      const { error, status, stdout } = spawnSync('git', gitArgs(realRoot, ['check-ignore', '-z', '--stdin']),
        gitOptions(named.map(asName).join('\0') + '\0'));
      // Exit 1 means no ignored paths. Ordinary live events still fail open.
      if (error || status !== 0) return named;
      const ignored = new Set(stdout.split('\0').filter(Boolean));
      return named.filter((rel) => !ignored.has(asName(rel)));
    },
  };
  return filter;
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
