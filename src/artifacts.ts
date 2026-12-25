/*
 * Pre-transpiled artifact emission for `cache-zip`
 * (PRETRANSPILED_ARTIFACTS_SPEC §4.1–§4.2, §7 step 1).
 *
 * After the archive + sidecar, transpile every covered tracked source through
 * @immediately-run/transpiler — the SAME code the sandbox babel-worker runs live
 * — and embed the outputs under `.immediately.run/artifacts/` with an index. A clean
 * cached boot can then seed `/transpiled` from these instead of running babel
 * (§5.1). Byte-identity with the live transpile is what makes that safe (§4.4);
 * it holds because this is literally the same package, exercised over the same
 * source bytes the zip carries.
 *
 * This step fails per-file softly: a file that won't transpile is omitted with a
 * warning (it would fail identically at runtime — the repo's own CI owns
 * correctness, §7). The whole step is opt-out via `--no-artifacts`.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';

import {
  isJsonSerializable,
  isUnderSidecar,
  validateMdxMetadataSidecar,
  type Frontmatter,
  type MdxMetadataFileEntry,
  type MdxMetadataSidecar,
} from '@immediately-run/platform-constants';
import { rejectedRow } from '@immediately-run/mdx-plugins/frontmatter';
import {
  computeToolchainHash,
  FrontmatterParseError,
  isTransformable,
  parseFrontmatter,
  PRESET_NAME,
  selectReactChain,
  transformFile,
  TRANSPILER_VERSION,
} from '@immediately-run/transpiler';

import { isFrontmatterSource } from './frontmatterSource.js';
import type { ManifestEntry } from './manifest.js';

const TRANSPILER_PKG = '@immediately-run/transpiler';

// The bundler keys app modules under APP_ROOT (`sandbox/src/fsLayout.ts`), so a
// repo file `src/App.tsx` is the module `/app/src/App.tsx` at runtime. Transpile
// AS that path so chain selection (and any path-dependent output) matches the
// live transpile exactly. The artifact index keys, by contrast, are
// repo-relative (`/src/App.tsx`) — what the runtime consults `/transpiled` by.
const APP_ROOT = '/app';

export interface ArtifactIndexFileEntry {
  /** git blob SHA — must equal the manifest entry's `sha` (§4.2). */
  srcSha: string;
  /** Output path relative to `.immediately.run/artifacts/` (`transpiled/<path>.js`). */
  out: string;
  /** Raw dependency specifiers, as the chain reports them. */
  deps: string[];
  /**
   * The optional library-mount variant (R3-1345, D-PTA-6): the same source compiled
   * for consumption at a `/node_modules/<name>` mount — the compile the module gets
   * live at its mounted path (plain chain, compact). Emitted only when the repo opts
   * in via `package.json` `immediately.run`.`libraryArtifacts: true`. A library root
   * serves THIS variant, never the base `out` (R3-1343: two path axes — chain and
   * compaction — make every `/app` compile byte-differ from a mounted-path compile).
   */
  library?: { out: string; deps: string[] };
}

export interface ArtifactIndex {
  schemaVersion: 1;
  toolchain: {
    transpiler: string;
    version: string;
    toolchainHash: string;
    preset: string;
  };
  files: Record<string, ArtifactIndexFileEntry>;
}

export interface ArtifactEmission {
  index: ArtifactIndex;
  /** Output files keyed by path relative to `.immediately.run/artifacts/`. */
  files: Map<string, string>;
  transpiledCount: number;
  /** `files[].library` variants emitted (R3-1345) — 0 unless the repo opted in. */
  libraryVariantCount: number;
  /** Variants skipped alone (transform error / unresolvable dep) while the base
   *  artifact beside them still emitted — counted apart from `skipped`, which stays
   *  whole-file: a variant skip never means the file lost its artifact. */
  libraryVariantSkipped: number;
  skipped: { path: string; reason: string }[];
  sourceBytes: number;
  artifactBytes: number;
}

/** Options for {@link emitArtifacts} (R3-1345). */
export interface ArtifactEmissionOptions {
  /**
   * Emit the opt-in `library` variant of every covered file (D-PTA-6): the compile at
   * `/node_modules/<rootName>/<rel>`, byte-identical at any mount name the consuming
   * app uses (the plain chain's output names only the basename in its source map).
   * `rootName` is the publisher repo's own HEAD `package.json` `name`.
   */
  libraryArtifacts?: { rootName: string } | null;
}

// `node_modules/` is never covered (the runtime transpiles it live & compact),
// and the platform sidecar dir is our own infrastructure — exclude both, mirroring §7.
const isExcluded = (relPath: string): boolean =>
  isUnderSidecar(relPath) ||
  relPath.split('/').includes('node_modules');

// Files no runtime path imports, so their artifacts are bytes every viewer download
// pays for and nothing reads: test files, test-only directories, and the repo's
// top-level build scripts. They stay in the zip as tracked files (verifyZipBlobs
// needs every blob); only the transpiled copy is dropped, and a repo that does import
// one at runtime still works — the runtime live-transpiles a missing artifact
// (PRETRANSPILED_ARTIFACTS_SPEC §5.5). `.md`/`.mdx` are never excluded: a viewer repo is also opened as content.
export const ARTIFACT_EXCLUDED_PATTERN =
  /(^|\/)(__tests__|__fixtures__)\/|\.(test|spec)\.[cm]?[jt]sx?$|^scripts\//;

export const isArtifactExcluded = (relPath: string): boolean =>
  isExcluded(relPath) ||
  (!/\.mdx?$/i.test(relPath) && ARTIFACT_EXCLUDED_PATTERN.test(relPath));

// Exact blob bytes (NOT the trimmed `git()` helper): the runtime transpiles the
// verbatim file the zip carries (a stripped trailing newline would change the
// emitted bytes and break byte-identity).
const readBlob = (repo: string, sha: string): string =>
  execFileSync('git', ['-C', repo, 'cat-file', 'blob', sha], {
    maxBuffer: 512 * 1024 * 1024,
  }).toString('utf8');

// Walk the INSTALLED @immediately-run/transpiler directory — which is exactly the
// extracted published npm tarball — and hash it by the §4.4 canonical-bytes
// recipe. Computing over the installed artifact (not a local rebuild) is what the
// spec requires of both producers; the deploy-time parity assertion (G2-8) checks
// the sandbox's embedded hash against this same published artifact.
const collectPackageFiles = (dir: string, base = dir): Map<string, Uint8Array> => {
  const out = new Map<string, Uint8Array>();
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue; // not in our tarball; defensive
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      for (const [k, v] of collectPackageFiles(full, base)) out.set(k, v);
    } else {
      out.set(relative(base, full).split(sep).join('/'), readFileSync(full));
    }
  }
  return out;
};

const resolveToolchainHash = async (): Promise<string> => {
  const require = createRequire(import.meta.url);
  const pkgDir = dirname(require.resolve(`${TRANSPILER_PKG}/package.json`));
  return computeToolchainHash(collectPackageFiles(pkgDir));
};

/**
 * Transpile every covered tracked source into pre-transpiled artifacts + an
 * index. `entries` is the manifest's `entries[]` (sorted by path); iterating it
 * makes both the index key order and the file set deterministic.
 */
export const emitArtifacts = async (
  repo: string,
  entries: ManifestEntry[],
  opts: ArtifactEmissionOptions = {},
): Promise<ArtifactEmission> => {
  const files = new Map<string, string>();
  const indexFiles: Record<string, ArtifactIndexFileEntry> = {};
  const skipped: { path: string; reason: string }[] = [];
  let sourceBytes = 0;
  let artifactBytes = 0;
  let libraryVariantCount = 0;
  let libraryVariantSkipped = 0;

  for (const entry of entries) {
    if (entry.type !== 'blob') continue;
    const rel = entry.path;
    if (isArtifactExcluded(rel)) continue;

    const runtimePath = `${APP_ROOT}/${rel}`;
    if (!isTransformable(runtimePath)) continue;

    const code = readBlob(repo, entry.sha);
    const result = await transformFile({ path: runtimePath, code });
    if ('error' in result) {
      console.warn(`Warning: artifact omitted for ${rel} (${result.error.message})`);
      skipped.push({ path: rel, reason: result.error.message });
      continue;
    }

    // R3-843: the dep collector reports a DYNAMIC import with a non-literal
    // specifier (`import(someVar)`) as a non-string (`undefined` in memory,
    // serialized as `null` in the index) entry in `deps`. Written into the
    // index verbatim, that one entry fails the runtime's structural validation
    // (§4.2's isStringArray) and — because the index is validated whole — poisons
    // EVERY artifact in the zip: the consume side parses, rejects, and seeds 0,
    // silently. A file with an unresolvable dep cannot be a faithful artifact
    // anyway (the runtime would wire a null into the module graph), so it is
    // skipped like any other emission failure: live-transpiled, never cached.
    if (!result.deps.every((d): d is string => typeof d === 'string')) {
      console.warn(
        `Warning: artifact omitted for ${rel} (the dep collector returned a non-string specifier — a dynamic import it could not resolve)`,
      );
      skipped.push({ path: rel, reason: 'unresolvable-deps' });
      continue;
    }

    const out = `transpiled/${rel}.js`;
    files.set(out, result.code);
    const indexEntry: ArtifactIndexFileEntry = { srcSha: entry.sha, out, deps: result.deps };
    indexFiles[`/${rel}`] = indexEntry;
    sourceBytes += Buffer.byteLength(code, 'utf8');
    artifactBytes += Buffer.byteLength(result.code, 'utf8');

    // R3-1345 (D-PTA-6): the library variant — the compile at the mounted-path
    // shape `/node_modules/<rootName>/<rel>`, what a git-library root serves
    // (R3-1343). The rule is the transpiler's own chain selection, NEVER a
    // hand-copied extension list: `selectReactChain` at the mounted path owns
    // which files get a variant. That is where `.mdx`/`.md` fall out — no chain
    // owns them under `/node_modules` — and where `.ts`/`.tsx`/`.js`/`.jsx` get
    // the plain (compact) compile. A variant rides a VALIDATED entry: it exists
    // only beside a base artifact that passed every check above.
    if (opts.libraryArtifacts) {
      const libPath = `/node_modules/${opts.libraryArtifacts.rootName}/${rel}`;
      if (selectReactChain(libPath) !== null) {
        const libResult = await transformFile({ path: libPath, code });
        // A variant failure — a transform error, or the same R3-843 non-string
        // dep specifier — skips the VARIANT alone, with a warning: never the
        // base artifact beside it, never the whole index. The module stays
        // cached for the `/app` shape and live-transpiles at library mounts.
        // The skip counts as a variant skip, not a file skip: the base entry is
        // already emitted and `skipped` stays whole-file.
        if ('error' in libResult) {
          console.warn(
            `Warning: library variant omitted for ${rel} (${libResult.error.message})`,
          );
          libraryVariantSkipped++;
        } else if (!libResult.deps.every((d): d is string => typeof d === 'string')) {
          console.warn(
            `Warning: library variant omitted for ${rel} (the dep collector returned a non-string specifier — a dynamic import it could not resolve)`,
          );
          libraryVariantSkipped++;
        } else {
          const libOut = `transpiled-lib/${rel}.js`;
          files.set(libOut, libResult.code);
          indexEntry.library = { out: libOut, deps: libResult.deps };
          artifactBytes += Buffer.byteLength(libResult.code, 'utf8');
          libraryVariantCount++;
        }
      }
    }
  }

  const index: ArtifactIndex = {
    schemaVersion: 1,
    toolchain: {
      transpiler: TRANSPILER_PKG,
      version: TRANSPILER_VERSION,
      toolchainHash: await resolveToolchainHash(),
      preset: PRESET_NAME,
    },
    files: indexFiles,
  };

  return {
    index,
    files,
    transpiledCount: Object.keys(indexFiles).length,
    libraryVariantCount,
    libraryVariantSkipped,
    skipped,
    sourceBytes,
    artifactBytes,
  };
};

/**
 * Every specifier the app's own sources import, for the bundled-package pruner
 * (`prunePackages.ts`) — or the reason they cannot be listed.
 *
 * The artifact index already holds the answer for every covered file: `deps` is the
 * transpiler's own collected list, the same one the runtime wires the module graph from.
 * Two gaps are closed here rather than left to the pruner:
 *
 *   · a covered file whose artifact was SKIPPED (a transform error, or a dynamic import
 *     with a specifier the collector could not read) has imports nobody knows. One such
 *     file makes the whole list incomplete, so the answer is a reason, not a short list;
 *   · a file `isArtifactExcluded` drops (tests, `scripts/`) ships no artifact but is still
 *     in the zip, and "a repo that does import one at runtime still works". Its imports are
 *     therefore collected too, by the same transform. Over-inclusion is the cheap direction:
 *     a test file's `react-dom/test-utils` keeps one extra file inlined. A failure here is
 *     ignored, because a file that does not transpile at build cannot be a runtime import
 *     that works either.
 */
export const collectAppSpecifiers = async (
  repo: string,
  entries: ManifestEntry[],
  emission: ArtifactEmission,
): Promise<{ specifiers: string[] } | { reason: string }> => {
  if (emission.skipped.length) {
    return {
      reason: `${emission.skipped.length} source file(s) produced no artifact, so their imports are unknown`,
    };
  }
  const specifiers = new Set<string>();
  for (const entry of Object.values(emission.index.files)) {
    for (const dep of entry.deps) specifiers.add(dep);
    for (const dep of entry.library?.deps ?? []) specifiers.add(dep);
  }
  for (const entry of entries) {
    if (entry.type !== 'blob') continue;
    const rel = entry.path;
    if (isExcluded(rel) || !isArtifactExcluded(rel)) continue;
    const runtimePath = `${APP_ROOT}/${rel}`;
    if (!isTransformable(runtimePath)) continue;
    const result = await transformFile({ path: runtimePath, code: readBlob(repo, entry.sha) });
    if ('error' in result) continue;
    for (const dep of result.deps) if (typeof dep === 'string') specifiers.add(dep);
  }
  return { specifiers: [...specifiers].sort() };
};

// The sidecar's SCHEMA is owned by `@immediately-run/platform-constants` (R3-275):
// this writer and the sandbox's reader used to describe the format independently,
// which is how a reader can tighten a check the writer never learns about — and every
// entry it then drops looks exactly like "this repo has no frontmatter". Re-exported
// under the names this package already published so consumers are unaffected.
//
// `srcSha` is the git blob SHA and must equal the manifest entry's `sha`: the runtime
// confines a sidecar entry to a manifest member whose sha matches before seeding.
// Keys are repo-relative with a leading slash (`/content/post.mdx`), the
// manifest/`index.json` key space; the runtime translates them to the absolute
// `/app/...` metadata-store key at seed time.
export type { MdxMetadataFileEntry, MdxMetadataSidecar };

export interface MdxMetadataEmission {
  sidecar: MdxMetadataSidecar;
  count: number;
  /** Pages with an entry that says their frontmatter was rejected; `count` includes them. */
  rejected: { path: string; reason: string }[];
  /** Pages with no entry. */
  skipped: { path: string; reason: string }[];
}

/**
 * The frontmatter content-collection sidecar (MDX_CONTENT_COLLECTIONS_SPEC §1.3):
 * a blob-SHA-keyed map from every tracked `.mdx` and `.md` under the app root to its parsed
 * frontmatter, so a clean cached boot can seed the metadata store from JSON instead
 * of a recursive directory walk + per-file read across the COW port.
 *
 * Byte-identical to the live scan by construction:
 *  - The same set of files: `isFrontmatterSource` is the sandbox's rule (R3-1368). A cached
 *    page is pre-transpiled, so reading it never re-parses its frontmatter: a page this
 *    leaves out has no metadata for the whole session (R3-1386).
 *  - Uses the SAME `parseFrontmatter` the runtime's `extractMetadata` uses.
 *  - Replicates the empty-frontmatter DROP (`extractMetadata` stores nothing when the
 *    parsed frontmatter has zero keys): no entry for absent/empty (`---\n---`) frontmatter.
 *  - A page whose frontmatter the parser rejects gets the row the runtime's
 *    `deriveFrontmatter` gives it: one that says so (IR-158). Left out, it would read as a
 *    page with no frontmatter, and Grove would run a `render: safe` wiki's pages as code.
 *    The sandbox compares the two rows as JSON and distrusts the whole cache if they differ,
 *    so build this one the same way: `rejectedRow` of the transpiler's own error.
 *  - A page's frontmatter never fails the build — this is a third independently-failing
 *    cache-zip step, opt-out via `--no-mdx-metadata`.
 */
export const emitMdxMetadata = (repo: string, entries: ManifestEntry[]): MdxMetadataEmission => {
  const files: Record<string, MdxMetadataFileEntry> = {};
  const rejected: { path: string; reason: string }[] = [];
  const skipped: { path: string; reason: string }[] = [];

  for (const entry of entries) {
    if (entry.type !== 'blob') continue;
    const rel = entry.path;
    if (isExcluded(rel)) continue;
    if (!isFrontmatterSource(rel)) continue;

    const code = readBlob(repo, entry.sha);
    let frontmatter: Record<string, unknown>;
    try {
      frontmatter = parseFrontmatter(code).data;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!(err instanceof FrontmatterParseError)) {
        console.warn(`Warning: mdx-metadata omitted for ${rel} (frontmatter parse failed: ${reason})`);
        skipped.push({ path: rel, reason });
        continue;
      }
      console.warn(`Warning: mdx-metadata marks ${rel} as rejected (frontmatter parse failed: ${reason})`);
      rejected.push({ path: rel, reason });
      frontmatter = rejectedRow(err);
    }
    // Empty-frontmatter drop — replicate extractMetadata exactly.
    if (Object.keys(frontmatter).length === 0) continue;

    // The envelope contract (R3-275): values must survive JSON unchanged. A value
    // that does not — a `Date`, a non-finite number — would be written as something
    // ELSE (a string, `null`) and the cached boot would then see a different value
    // than the live scan, silently. Omit-with-warning instead, so the sidecar is never
    // a lie about what it carries.
    //
    // Unreachable with today's parser: since transpiler 0.10.0 (R3-1348/R3-1349)
    // `parseFrontmatter` delegates to `@immediately-run/mdx-plugins/frontmatter`, which
    // already rejects (kind `not-json`, marked by the catch above) every value JSON
    // cannot carry: a timestamp, a Set, a binary, a non-finite number. This guard is the
    // second line, for the canon dropping or weakening that check of its own.
    if (!isJsonSerializable(frontmatter)) {
      const reason = 'frontmatter contains a value JSON cannot carry unchanged';
      console.warn(`Warning: mdx-metadata omitted for ${rel} (${reason})`);
      skipped.push({ path: rel, reason });
      continue;
    }

    files[`/${rel}`] = { srcSha: entry.sha, frontmatter: frontmatter as Frontmatter };
  }

  const sidecar: MdxMetadataSidecar = { schemaVersion: 1, files };
  assertEmittedSidecar(sidecar);
  return { sidecar, count: Object.keys(files).length, rejected, skipped };
};

/**
 * Run the READER's validator over our own output before it is written (R3-275b).
 *
 * The point is not to catch a corrupted disk — nothing has touched the object yet.
 * It is to catch THIS emitter drifting from the schema the sandbox enforces, here,
 * in the build that produced the zip, instead of downstream as "the cache seeded
 * nothing" on someone else's boot, which is indistinguishable from "this repo has no
 * frontmatter". Since the two sides ran independent readings of the format until
 * R3-275, that drift is the historically likely failure, not a hypothetical one.
 *
 * Throws rather than warning: a cache zip carrying a sidecar the runtime will
 * discard is strictly worse than one carrying no sidecar at all — the runtime treats
 * a present-but-unusable sidecar as "seeded, nothing to do" and does not live-scan.
 */
export const assertEmittedSidecar = (sidecar: MdxMetadataSidecar): void => {
  const validation = validateMdxMetadataSidecar(sidecar);
  if (!validation.ok) {
    throw new Error(
      `mdx-metadata sidecar failed its own schema validation (${validation.reason}) — ` +
        'this is a bug in emitMdxMetadata, not in the repo being packaged.',
    );
  }
  if (validation.rejected.length) {
    const detail = validation.rejected.map((r) => `${r.path} (${r.reason})`).join(', ');
    throw new Error(
      `mdx-metadata sidecar built ${validation.rejected.length} entry/entries the runtime ` +
        `would discard: ${detail} — this emitter and the shared schema have drifted.`,
    );
  }
};
