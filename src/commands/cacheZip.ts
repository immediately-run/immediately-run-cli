/*
 * `immediately.run cache-zip` — build a cached repository ZIP (with a contribute
 * manifest sidecar) from a local git checkout, mirroring what the immediately.run
 * client would otherwise fetch from the GitHub API.
 *
 * The ZIP contains the tracked files at HEAD (via `git archive`, so its contents
 * match the git tree exactly) plus a manifest sidecar at
 * `.immediately.run/contribute-manifest.json`. The client reads that sidecar so
 * contributions work offline without a lazy REST fetch.
 *
 * Designed to run both locally (git inference) and in CI (explicit flags from
 * the GitHub Actions `github` context).
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import {
  ARTIFACTS_DIR,
  MDX_METADATA_SIDECAR_PATH,
  PACKAGES_DIR,
  SELFHOST_INDEX_PATH,
} from '@immediately-run/platform-constants';
import {
  browserExcludedPackages,
  pinPlatformPackages,
  rootRuntimeDependencies,
  type RootPackageShape,
} from '@immediately-run/transpiler';

import {
  MANIFEST_SCHEMA_VERSION,
  MANIFEST_SIDECAR_ENTRY,
  type RepoManifest,
} from '../manifest.js';
import { closureFailureMessage, closureFindings } from '../closureConsistency.js';
import {
  cdnFailureReason,
  DEFAULT_CDN_ROOT,
  fetchBundledPackages,
  LOCKSET_CDN_VERSION,
  encodePackageKey,
  computeInputDepMap,
  filterBuildDeps,
  assertDependenciesResolved,
  fetchDepTreeGuarded,
  type ResolvedDependency,
  bundledPackageFilename,
  type DepMap,
  type BundledPackage,
} from '../lockset.js';
import {
  CDN_INJECTED_HELPERS,
  closeOverHelpers,
  ownPackageDir,
  ownPeerNames,
  platformProvidedNames,
  resolvePlatformProvided,
} from '../platformProvided.js';
import {
  buildLocalPackage,
  mergeResolved,
  encodeLocalPackage,
  resolveFromInstalledTree,
  resolvePackageDir,
} from '../localPackageSource.js';
import { bootPackages, platformCopies, type PlatformCopy } from '../platformPackages.js';
import { pruneBundledPackages } from '../prunePackages.js';
import { buildSelfHost, SELF_HOSTED_SDK, type FetchLike, type SelfHostEmission } from '../selfhost.js';
import { scanCjsModule } from '../vendor/cjsScan/scan.js';
import { transformFile } from '@immediately-run/transpiler';
import {
  collectAppSpecifiers,
  emitArtifacts,
  emitMdxMetadata,
  type ArtifactEmission,
  type MdxMetadataEmission,
} from '../artifacts.js';
import {
  COMMIT_HASH_RE,
  currentBranch,
  defaultBranchOf,
  git,
  headCommitSha,
  headTreeSha,
  isGitRepo,
  parseOwnerRepo,
  treeEntries,
} from '../git.js';
import { flagValue, type ParsedArgs } from '../args.js';

export const CACHE_ZIP_USAGE = `Usage: immediately.run cache-zip [repo-path] [options]

Build a cached repository zip with a contribute-manifest sidecar from a local
git checkout. Defaults derive everything from the repo's git metadata; pass the
flags below to override (e.g. in CI where the checkout is shallow).

Arguments:
  repo-path                 Path to the local git checkout (default: cwd)

Options:
  --owner <name>            Repository owner / namespace
  --repo <name>             Repository name
  --ref <name>              Ref to cache (default: current branch); also the
                            default output filename
  --default-branch <name>   Repository default branch
  --out <path>              Output zip path
                            (default: <repo>/public/cached_repositories/<owner>/<repo>/<ref>.zip)
  --no-artifacts            Skip emitting pre-transpiled artifacts (source-only zip)
  --no-mdx-metadata         Skip emitting the frontmatter sidecar (.mdx and .md)
  --no-lockset              Skip embedding the resolved-dependency lockset
  --bundle-packages         Bundle resolved dependency CONTENT into the zip
                            (R3-49a; opt-in, requires the lockset)
  --no-prune-packages       With --bundle-packages: ship every bundled package
                            whole. By default a package file no import from the
                            app reaches is listed by size instead of inlined,
                            and the runtime fetches it only if it is required
  --cdn-root <url>          Module CDN root for lockset resolution
                            (default: ${DEFAULT_CDN_ROOT})
  -h, --help                Show this help`;

export interface CacheZipOptions {
  repoPath: string;
  owner?: string;
  repository?: string;
  ref?: string;
  defaultBranch?: string;
  out?: string;
  // Pre-transpiled artifact emission (PRETRANSPILED_ARTIFACTS_SPEC §7 step 1). On
  // by default; per-file transform failures are non-fatal (omit + warn), and the
  // runtime falls back to live transpile for anything absent.
  artifacts?: boolean;
  // Frontmatter content-collection sidecar (MDX_CONTENT_COLLECTIONS_SPEC §1.3, a
  // third independently-failing step). On by default; opt out with --no-mdx-metadata.
  // Only emitted when at least one tracked `.mdx` or `.md` has non-empty frontmatter, valid
  // or not; the runtime falls back to the live scan when it is absent.
  mdxMetadata?: boolean;
  // Lockset embedding (PRETRANSPILED_ARTIFACTS_SPEC §7 step 2). On by default;
  // any failure to produce one is non-fatal — the zip ships without it and the
  // runtime resolves dependencies live, exactly as before.
  lockset?: boolean;
  cdnRoot?: string;
  // Bundle the resolved dependency CONTENT into the zip (R3-49a, the boot lever:
  // `loadNodeModules` is ~99% of cold boot). OPT-IN (--bundle-packages) and
  // requires the lockset: a default-on bundle could bloat the zip past the host
  // size cap, and the content is inert until the sandbox consume-side + ZenFS
  // batch hydration (R3-49b) read it. See plans/dependency-loading-optimization.md.
  bundlePackages?: boolean;
  // Demote bundled package files the app cannot reach to size-only entries (see
  // `src/prunePackages.ts`). On by default wherever packages are bundled; opt out with
  // --no-prune-packages. It needs the artifact emission (the app's import list), so
  // --no-artifacts turns it off too, and it stands down by itself for an app whose
  // imports this build cannot see whole.
  prunePackages?: boolean;
  // How the zip-carried SDK copy is fetched (PRETRANSPILED_ARTIFACTS_SPEC §4.5, R3-1439).
  // Tests inject a stub; the CLI uses the global `fetch`. The copy rides the artifact
  // emission, so --no-artifacts omits it too.
  selfHostFetch?: FetchLike;
  // npm's own bytes of the platform's packages (`src/platformPackages.ts`, IR-150). Tests
  // inject a stub; the CLI downloads them.
  platformCopies?: typeof platformCopies;
}

export interface CacheZipResult {
  outputPath: string;
  owner: string;
  repository: string;
  ref: string;
  refKind: RepoManifest['refKind'];
  commitSha: string;
  entryCount: number;
  // Human-readable artifact outcome for the summary line — bracketed segments are
  // optional, parentheses are literal: "<n> files[ + <v> library variant(s)[
  // (<s> variant skip(s))]][ (<k> skipped)], <bytes>" or "omitted (--no-artifacts)".
  artifactsSummary: string;
  // Human-readable MDX-metadata outcome: "<n> entries[ (<r> rejected)][ (<k> skipped)]",
  // "no frontmatter[ (<k> skipped)]", or "omitted (--no-mdx-metadata)".
  mdxMetadataSummary: string;
  // Human-readable lockset outcome for the summary line: "<n> packages" or
  // "omitted (<reason>)".
  locksetSummary: string;
  // Human-readable bundled-package outcome: "<n> packages, <bytes>", "omitted
  // (not requested)", or "omitted (<reason>)".
  bundledPackagesSummary: string;
  // Human-readable zip-carried SDK outcome (§4.5): "<name>@<v> — <n> files, <m> compiled
  // [(<k> skipped)]" or "none (<reason>)".
  selfHostSummary: string;
  // The same two outcomes as data, for a caller that must decide on them rather than
  // print them: how many dependencies the committed package.json declares, and how
  // many packages were bundled (null if the bundle was omitted, even if some
  // independent npm copies could still be written).
  declaredDependencyCount: number;
  bundledPackageCount: number | null;
}

// Modules the app resolves from a self-hosted/registry source at its pinned
// version (package.json `immediately.run`.`resolveFromRegistry`). They are
// excluded from the CDN `/dep_tree/` lockset resolution — see
// `computeInputDepMap` — so the lockset survives npm→CDN replication lag for
// them (notably a freshly published `@immediately-run/sdk`).
const headRegistryResolved = (parsed: unknown): string[] => {
  const cfg = (parsed as Record<string, unknown> | null)?.['immediately.run'];
  const list = (cfg as { resolveFromRegistry?: unknown } | undefined)?.resolveFromRegistry;
  return Array.isArray(list) ? list.filter((m): m is string => typeof m === 'string') : [];
};

// R3-1345: the opt-in library-variant flag (package.json
// `immediately.run`.`libraryArtifacts === true`). When set, `emitArtifacts` also
// transpiles every covered file at `/node_modules/<name>/<rel>` — `<name>` is
// this repo's own HEAD package.json `name` — and records
// `files['/<rel>'].library = { out, deps }` (PRETRANSPILED_ARTIFACTS_SPEC §7).
// The publisher's own name is correct because the mounted-path compile is
// path-independent across mount names (its source map names only the basename):
// the sandbox consumes the variant under whatever name the app mounted it by
// (R3-1343). Returns `{ rootName: null }` when the flag is set but the package
// `name` is missing/empty — the caller warns and emits no variants (nothing to
// mount the compile at).
const headLibraryArtifacts = (parsed: unknown): { rootName: string | null } | null => {
  const cfg = (parsed as Record<string, unknown> | null)?.['immediately.run'];
  if ((cfg as { libraryArtifacts?: unknown } | undefined)?.libraryArtifacts !== true) return null;
  const name = (parsed as { name?: unknown } | null)?.name;
  return { rootName: typeof name === 'string' && name.length > 0 ? name : null };
};

/** The root package.json as committed at HEAD, or `null` when HEAD has none. The one read
 *  of it: the lockset and the self-host copy must describe the tree the zip carries. */
const headPackageJsonRaw = (repo: string): string | null => {
  try {
    return git(repo, ['show', 'HEAD:package.json']);
  } catch {
    return null;
  }
};

// Dependencies as committed at HEAD — the lockset must correspond to the tree
// the zip carries (git archive HEAD), not the working directory.
const headDependencies = (
  repo: string,
): {
  deps: DepMap;
  registryResolved: string[];
  libraryArtifacts: { rootName: string | null } | null;
  browserExcluded: ReadonlySet<string>;
  reason?: string;
} => {
  const raw = headPackageJsonRaw(repo);
  if (raw === null) {
    return { deps: {}, registryResolved: [], libraryArtifacts: null, browserExcluded: new Set(), reason: 'no package.json at HEAD' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { deps: {}, registryResolved: [], libraryArtifacts: null, browserExcluded: new Set(), reason: 'package.json at HEAD is not valid JSON' };
  }
  const registryResolved = headRegistryResolved(parsed);
  const libraryArtifacts = headLibraryArtifacts(parsed);
  const browserExcluded = browserExcludedPackages(parsed as RootPackageShape);
  // R3-289: the lockset echo must be the SAME input DepMap the runtime computes
  // — including the root package's non-optional `peerDependencies` (the root of
  // a run has no consumer, so a peer is a runtime need there). The merge is the
  // transpiler's shared `rootRuntimeDependencies`, the single source, so the
  // runtime's echo-match against this lockset holds.
  const deps = rootRuntimeDependencies(parsed as RootPackageShape);
  if (Object.keys(deps).length === 0) {
    return { deps: {}, registryResolved, libraryArtifacts, browserExcluded, reason: 'package.json has no dependencies' };
  }
  for (const [name, range] of Object.entries(deps)) {
    if (typeof range !== 'string') {
      return { deps: {}, registryResolved, libraryArtifacts, browserExcluded, reason: `dependency ${name} has a non-string version` };
    }
  }
  return { deps, registryResolved, libraryArtifacts, browserExcluded };
};

/**
 * The platform-injected dependencies, resolved from THIS package's own tree.
 *
 * Narrow on purpose, and at depth 0 only: just the names the augmented map ADDED that the
 * app's manifest never mentioned, so an app's own `react` can never be answered by ours, and
 * a platform package's own dependencies never enter an app's lockset from here.
 * `check-platform-provided` keeps the set we carry in step with the set the transpiler
 * injects. See `src/platformProvided.ts` for why this must not be a directory walk.
 */
const platformProvided = (rootDeps: DepMap, augmented: DepMap): ResolvedDependency[] =>
  resolvePlatformProvided(platformProvidedNames(rootDeps, augmented), augmented);

/**
 * The lockset, with any package the dependency CDN cannot resolve FILLED IN from the
 * runner's own installed tree (R3-567).
 *
 * WHY GAP-FILLING RATHER THAN LOCAL-FIRST. The first cut preferred the installed tree
 * wholesale and always lost, for a reason worth recording: `computeInputDepMap` includes
 * the AUGMENTED build dependencies the sandbox runtime needs (`react-refresh`, `core-js`,
 * `react-error-boundary`) and which npm never installs, so the local tree can never be
 * complete. But
 * the two sources fail in exactly opposite places — the CDN drops a version its npm mirror
 * has not ingested (always a FRESH publish), and the local tree lacks only the augmented
 * build deps (always STABLE, always resolvable). Taking the union covers both.
 *
 * That is also precisely the outage this exists for: `omnibox@0.3.0` was dropped by the
 * CDN one hour after publish, and was sitting in `node_modules` the whole time.
 *
 * The CDN being unreachable ENTIRELY is not a failure either — the local tree stands alone
 * and the completeness guard decides whether what it produced is usable.
 */
const resolveLockset = async (
  repo: string,
  opts: CacheZipOptions,
): Promise<{ lockset?: RepoManifest['lockset']; summary: string }> => {
  if (opts.lockset === false) {
    return { summary: 'omitted (--no-lockset)' };
  }
  const { deps, registryResolved, reason } = headDependencies(repo);
  if (reason) {
    return { summary: `omitted (${reason})` };
  }
  const dependencies = computeInputDepMap(deps, registryResolved);

  let fromCdn: ResolvedDependency[] = [];
  let cdnError = '';
  try {
    fromCdn = await fetchDepTreeGuarded(dependencies, opts.cdnRoot);
  } catch (err) {
    cdnError = cdnFailureReason(err);
  }

  const local = resolveFromInstalledTree(repo, dependencies);
  // The app's tree cannot hold what the app never declared, so the platform-injected names
  // are resolved from OUR tree — narrowly, by name, never as a general second root. See
  // `src/platformProvided.ts`; this is what makes exit criterion 1 reachable at all.
  const platform = platformProvided(deps, dependencies);
  // STRICT PRECEDENCE, not concatenation: CDN, then the app's tree, then ours. Found on the
  // live acceptance — `react-error-boundary` is injected by the platform AND hoisted into
  // landing-page's tree, so a plain union emitted it twice, at two different versions
  // (6.1.3 and 6.1.5), and `assertDependenciesResolved` was happy with both. The runtime
  // takes one of them; nothing says which. A name is resolved once, by the nearest source.
  // A package asked for at the platform's version is that version, as at boot (IR-150).
  const merged = mergeResolved(fromCdn, local, platform);
  const resolved = pinPlatformPackages(dependencies, merged);

  try {
    // The SAME completeness guard the runtime applies. A gap neither source could fill
    // must fail here rather than bake a hole into the zip: the runtime would skip the
    // package and its first import resolves `undefined`.
    assertDependenciesResolved(dependencies, resolved);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // `cdnError` belongs in the DURABLE record, not only on the console. Without it, an
    // HTTP 500 on every request reads in the manifest as "may not exist on the CDN's npm
    // mirror yet — try a lower version range in package.json", which advises lowering a
    // range on the exactly-pinned platform `core-js` and sends the next reader after the
    // wrong thing.
    // The CDN's OWN failure leads when there is one: the completeness guard's message
    // ends in "try a lower version range in package.json", which is advice for mirror lag
    // and actively misleading when every request 500'd — it sends the next reader to lower
    // a range on a pinned core-js.
    const full = cdnError ? `the package CDN failed: ${cdnError} (so nothing could be resolved from it; ${message})` : message;
    console.warn(`Warning: lockset omitted (${full})`);
    return { summary: `omitted (${full})` };
  }

  // NAME THE THIRD SOURCE. "from node_modules" was reported for packages that came from
  // THIS CLI's tree, including on a repo with no node_modules at all — an artifact that
  // cannot say where its content came from is how a silent regression to the CDN, or away
  // from it, would go unnoticed. The three sources are distinguished everywhere they are
  // counted.
  // By the RECORD, not by the name. `react-error-boundary` is platform-injected AND hoisted
  // into landing-page's tree, so a name-membership test labelled the app's own 6.1.3 as
  // "platform-provided by this CLI" — the same mislabel one level down, and exactly what
  // this reporting exists to prevent. `mergeResolved` keeps the winning record's identity,
  // so identity is what answers "which source won".
  // A record of no source is a pin, which overruled an answer or filled a gap (IR-150).
  const from = (source: readonly ResolvedDependency[]): ResolvedDependency[] => {
    const records = new Set(source);
    return resolved.filter((r) => records.has(r));
  };
  const fromLocal = from(local);
  const fromPlatform = from(platform);
  const pinned = resolved.length - from(merged).length;
  const contributions: [number, string, string][] = [
    [from(fromCdn).length, 'CDN', 'from the CDN'],
    [fromLocal.length, 'node_modules', 'from node_modules'],
    [fromPlatform.length, 'platform-provided by this CLI', 'platform-provided by this CLI'],
    [pinned, "at the platform's version", "at the platform's version"],
  ];
  const used = contributions.filter(([n]) => n > 0);
  // One source names itself; several are counted. `(CDN)` stays exactly as it read before
  // this change, so a repo with no installed tree produces the same line it always did.
  const source =
    used.length === 1 ? used[0][1] : used.map(([n, , label]) => `${n} ${label}`).join(', ');
  // These notes go to stderr, as this command's other notes and warnings do: stdout carries the
  // result. (On stdout they also broke node's test runner, which reads its own messages there
  // and mistakes a line starting `  ·` for one; R3-1401.)
  if (fromLocal.length) {
    console.warn(`  · lockset gaps filled from node_modules: ${fromLocal.map((r) => `${r.n}@${r.v}`).join(', ')}`);
  }
  if (fromPlatform.length) {
    console.warn(`  · platform-provided by this CLI: ${fromPlatform.map((r) => `${r.n}@${r.v}`).join(', ')}`);
  }
  return {
    lockset: { cdnVersion: LOCKSET_CDN_VERSION, dependencies, resolved },
    summary: `${resolved.length} packages (${source})`,
  };
};

// Fetch the resolved dependency CONTENT for bundling (R3-49a). Opt-in, and gated on
// a lockset (the resolved list is the input). All-or-nothing + non-fatal: any failure
// omits the whole section and the runtime falls back to live `/package/` fetches.
const resolveBundledPackages = async (
  opts: CacheZipOptions,
  lockset: RepoManifest['lockset'] | undefined,
  repo: string,
  platformNames: ReadonlySet<string> = new Set(),
  copies: readonly PlatformCopy[] = [],
): Promise<{ packages?: BundledPackage[]; summary: string; closedOver?: number }> => {
  if (!opts.bundlePackages) {
    return { summary: 'omitted (not requested)' };
  }
  if (!lockset) {
    return { summary: 'omitted (no lockset)' };
  }

  // R3-567: PER PACKAGE, local when the tree has it, CDN otherwise — the same
  // gap-filling as the lockset and for the same reason. All-or-nothing per source would
  // always lose to the augmented build deps npm never installs.
  const localBuilt: BundledPackage[] = [];
  const platformBuilt = new Set<string>();
  const peersOf = new Map<string, Set<string>>();
  const needCdn: typeof lockset.resolved = [];
  const localRefusals: string[] = [];
  const copied = new Set(copies.map(({ name, version }) => encodePackageKey(name, version)));
  for (const entry of lockset.resolved) {
    const { n: name, v: version } = entry;
    if (copied.has(encodePackageKey(name, version))) continue;
    // Same two roots as the lockset, and in the same order: the app's tree answers for
    // what the app declared, ours only for what the platform injected. A package resolved
    // from one and versioned from the other would be a silent substitution, so the root
    // that supplies the directory is the root the version is read from.
    // CANDIDATES, not a single choice. The app's tree is asked first, ours only for a
    // platform-injected name — but a directory that holds the WRONG version must not end the
    // search, or a stale same-name copy in the app's tree shadows the platform copy and the
    // package falls to the CDN. That is not a per-package cost: the CDN fetch is
    // all-or-nothing, so ONE shadowed package omits EVERY bundled package. Reproduced with
    // an undeclared `react-error-boundary@5.0.0` in the app tree, which turned a working
    // `4 packages, 974.5 KB` into `bundled pkgs: omitted (fetch failed)`.
    const candidates = [resolvePackageDir(name, repo, repo)];
    if (platformNames.has(name)) candidates.push(ownPackageDir(name));

    const versionAt = (d: string | null): string | null => {
      try {
        return d ? ((JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')).version as string) ?? null) : null;
      } catch {
        return null;
      }
    };
    // Only a directory holding the EXACT version the lockset resolved. A different version
    // on disk is a different package, and shipping it under this key would be a silent
    // substitution — the worst failure this whole feature could have.
    const dir = candidates.find((d) => d !== null && versionAt(d) === version) ?? null;
    const repoDir = dir === candidates[0] ? dir : null;
    if (dir) {
      try {
        if (!repoDir) platformBuilt.add(name);
        localBuilt.push({
          key: encodePackageKey(name, version),
          name,
          version,
          bytes: encodeLocalPackage(await buildLocalPackage(dir, scanCjsModule, transformFile)),
        });
        // R3-1204: a locally-built package's PEER dependencies resolve against
        // its consumer's environment (the app's own react for the injected
        // react-error-boundary), never from this lockset — npm semantics. The
        // source package.json is in hand here, so the peer names are read from
        // the producer, not guessed from content — and keyed PER PACKAGE, so
        // one package's peer can never mask a miss inside another.
        try {
          const peers = (
            JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
              peerDependencies?: Record<string, string>;
            }
          ).peerDependencies;
          if (peers) peersOf.set(name, new Set(Object.keys(peers)));
        } catch {
          // an unreadable package.json already failed the local build above
        }
        continue;
      } catch (err) {
        // A package that cannot be built LOCALLY falls back to the CDN whole — never
        // half-built. `buildLocalPackage` throws rather than shipping a hole, and the
        // refusal is surfaced: a silent fallback here is how a package would quietly go on
        // depending on the CDN forever.
        localRefusals.push(`${name}@${version}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    needCdn.push(entry);
  }

  // R3-1337: a PLATFORM-injected package's peers are recorded whichever source won its
  // version. The loop above records peers only for a locally-built package, so when the CDN's
  // mirror and npm disagree on the platform package's latest (react-error-boundary 6.1.5 on the
  // CDN, 6.1.6 beside the CLI) the CDN's bytes carried no peer record, and a repo that declares
  // no `react` failed on react-error-boundary's import of it. The peer list is the name's, read
  // from our own copy; an APP-declared package fetched from the CDN still records none, since an
  // app package importing a name the app lacks is a genuine miss.
  for (const name of platformNames) {
    const own = ownPeerNames(name);
    if (!own.size) continue;
    const merged = peersOf.get(name) ?? new Set<string>();
    for (const peer of own) merged.add(peer);
    peersOf.set(name, merged);
  }

  let outcome: { packages: BundledPackage[]; summary: string; closedOver?: number };
  try {
    const fetched = needCdn.length ? await fetchBundledPackages(needCdn, opts.cdnRoot) : [];
    const packages = [...localBuilt, ...fetched];
    const bytes = packages.reduce((sum, p) => sum + p.bytes.byteLength, 0);
    if (localRefusals.length) {
      console.warn(`  · ${localRefusals.length} package(s) fell back to the CDN: ${localRefusals.slice(0, 3).join('; ')}`);
    }
    const built = localBuilt.filter((p) => !platformBuilt.has(p.name)).length;
    const plat = localBuilt.length - built;
    const source =
      [
        fetched.length ? `${fetched.length} from the CDN` : '',
        built ? `${built} from node_modules` : '',
        plat ? `${plat} platform-provided by this CLI` : '',
      ]
        .filter(Boolean)
        .join(', ') || 'nothing';
    outcome = { packages, summary: `${packages.length} packages, ${formatBytes(bytes)} (${source})` };
  } catch (err) {
    const message = cdnFailureReason(err);
    console.warn(`Warning: bundled packages omitted (${message})`);
    return { summary: `omitted (${message})` };
  }

  // R3-1204 — closure consistency, deliberately OUTSIDE the omit catch above.
  // A zip whose bundled content requires a dependency the resolution omits
  // boots broken (the R3-1203 @codemirror/language escape): omitting the
  // section here would silently fall back to live fetches of the SAME broken
  // pair, so an `import`-source finding throws and `runCacheZip` exits
  // non-zero — the red Pages workflow that keeps the venue on the last good
  // zip.
  //
  // The exempt set is the SELF-HOSTED rail, in two halves. The DECLARED
  // half is derived from data in hand rather than re-typed:
  // `computeInputDepMap` (the transpiler's single home for this) strips the
  // unconditional self-hosted modules — `@immediately-run/sdk` — from the
  // DepMap it embeds, so a head dependency the embedded DepMap no longer
  // names is exactly a name the venue provides by another rail (the SDK from
  // the host), and content importing it is not a skew — deriving from the
  // maps and the transpiler's own exported predicate keeps one home for
  // both the strip set and the build filter, where hardcoding either would
  // drift the day the transpiler's lists change. The OPT-IN half is
  // the app's `resolveFromRegistry` names, which resolve from mounts at
  // boot and need not be declared dependencies at all.
  const { deps: headDeps, registryResolved } = headDependencies(repo);
  const exempt = new Set<string>(registryResolved);
  // The transpiler's own build filter, applied to the SAME left side the
  // strip set sees, so a declared BUILD dep (vite, babel) — which
  // filterBuildDeps removes from the embedded DepMap too — is not mistaken
  // for a self-hosted name: only names the build filter KEEPS yet the
  // embedded DepMap lacks are the strip set's output.
  const runtimeDeclared = filterBuildDeps(headDeps);
  for (const depName of Object.keys(runtimeDeclared)) {
    if (!(depName in lockset.dependencies)) exempt.add(depName);
  }
  let findings = closureFindings(
    outcome.packages,
    new Set(lockset.resolved.map((entry) => entry.n)),
    exempt,
    peersOf,
  );
  // R3-1337 — close over the helpers the CDN's transpiler injects, rather than exempt them:
  // an exemption would ship a zip whose first `require("@swc/helpers")` is a live fetch,
  // which is what this check exists to stop. Each needed helper is built from OUR tree (the
  // CLI depends on it at the sandbox's exact version), appended to the bundle and to the
  // lockset's `resolved` (the manifest carries this same object), and the check runs again
  // so the helper's own content is held to the same rule.
  const helperNeeds = [
    ...new Set(
      findings
        .filter((finding) => finding.source === 'import' && CDN_INJECTED_HELPERS.includes(finding.dependency))
        .map((finding) => finding.dependency),
    ),
  ].sort();
  if (helperNeeds.length) {
    // The helper's OWN dependencies come with it (@swc/helpers requires tslib), resolved
    // from the helper's directory and held to its declared range (`closeOverHelpers`).
    const closed: string[] = [];
    for (const pkg of closeOverHelpers(helperNeeds, new Map(lockset.resolved.map((entry) => [entry.n, entry.v])))) {
      outcome.packages.push({
        key: encodePackageKey(pkg.name, pkg.version),
        name: pkg.name,
        version: pkg.version,
        bytes: encodeLocalPackage(await buildLocalPackage(pkg.dir, scanCjsModule, transformFile)),
      });
      lockset.resolved.push({ n: pkg.name, v: pkg.version, d: pkg.depth });
      closed.push(`${pkg.name}@${pkg.version}`);
    }
    outcome.closedOver = closed.length;
    outcome.summary += `; +${closed.length} closed over by this CLI (CDN-injected helpers): ${closed.join(', ')}`;
    findings = closureFindings(
      outcome.packages,
      new Set(lockset.resolved.map((entry) => entry.n)),
      exempt,
      peersOf,
    );
  }
  const importMisses = findings.filter((finding) => finding.source === 'import');
  if (importMisses.length) {
    throw new Error(importMisses.map(closureFailureMessage).join('\n'));
  }
  const declaredOnly = findings.filter((finding) => finding.source === 'declared');
  if (declaredOnly.length) {
    console.warn(
      `  · declared but unresolved in bundled content: ${declaredOnly
        .map((finding) => `${finding.name}@${finding.version}: ${finding.dependency}`)
        .join(', ')}`,
    );
  }
  return outcome;
};

/**
 * The pruning step and its one-line outcome. Every way it can stand down is named in the
 * summary: a zip that ships whole packages must say why, or the day it starts doing so by
 * accident reads exactly like the day before.
 */
const prunePackages = async (
  repo: string,
  opts: CacheZipOptions,
  entries: RepoManifest['entries'],
  emission: ArtifactEmission | undefined,
  packages: BundledPackage[],
  platformNames: ReadonlySet<string>,
): Promise<{ packages: BundledPackage[]; summary: string }> => {
  const whole = (reason: string) => ({ packages, summary: `not pruned (${reason})` });
  if (opts.prunePackages === false) return whole('--no-prune-packages');
  if (!emission) return whole('no artifacts, so the app import list is unknown');

  // A library the app mounts at boot (`resolveFromRegistry`, or a git dependency) brings
  // its own imports, which resolve against THIS app's packages and appear in no file this
  // build reads. The SDK is the one exception: it is self-hosted for every app, and what it
  // requires is seeded by name (`PLATFORM_SPECIFIERS`).
  const { deps, registryResolved } = headDependencies(repo);
  const mounted = [
    ...registryResolved.filter((name) => name !== SELF_HOSTED_SDK),
    ...Object.entries(deps)
      .filter(([, range]) => NON_REGISTRY_RANGE.test(range))
      .map(([name]) => name),
  ];
  if (mounted.length) {
    return whole(`${[...new Set(mounted)].sort().join(', ')} resolved outside the lockset, imports unknown`);
  }

  const collected = await collectAppSpecifiers(repo, entries, emission);
  if ('reason' in collected) return whole(collected.reason);

  const result = pruneBundledPackages(packages, {
    appSpecifiers: collected.specifiers,
    neverPrune: new Set([...platformNames, ...CDN_INJECTED_HELPERS]),
  });
  if (!result.demotedFiles) return { packages, summary: 'pruning found nothing unreachable' };
  return {
    packages: result.packages,
    summary:
      `pruned ${formatBytes(result.bytesBefore)} → ${formatBytes(result.bytesAfter)} ` +
      `(${result.demotedFiles} unreachable file(s) in ${result.prunedPackages} package(s) listed by size)`,
  };
};

/** A dependency range that is not a registry version: `github:o/r`, `o/r`, a URL, `file:`,
 *  an `npm:` alias. Anything with a scheme or an owner/repo shape. */
const NON_REGISTRY_RANGE = /^(?:[a-z][a-z+.-]*:|[\w.-]+\/[\w.-]+)/i;

export const buildCacheZip = async (opts: CacheZipOptions): Promise<CacheZipResult> => {
  const repo = resolve(opts.repoPath);
  if (!isGitRepo(repo)) {
    throw new Error(`${repo} is not a git repository (no .git directory)`);
  }

  // Owner / repository: explicit flags win, else parse the origin remote URL.
  let owner = opts.owner;
  let repository = opts.repository;
  if (!owner || !repository) {
    const remoteUrl = git(repo, ['remote', 'get-url', 'origin']);
    const parsed = parseOwnerRepo(remoteUrl);
    if (!parsed) {
      throw new Error(
        `Could not parse owner/repo from origin remote (${remoteUrl}); pass --owner and --repo.`,
      );
    }
    owner = owner ?? parsed.owner;
    repository = repository ?? parsed.repository;
  }

  const ref = opts.ref || currentBranch(repo);
  if (ref === 'HEAD') {
    throw new Error('HEAD is detached; pass --ref explicitly.');
  }

  const commitSha = headCommitSha(repo);
  const treeSha = headTreeSha(repo);
  const defaultBranch = opts.defaultBranch || defaultBranchOf(repo, ref);
  const entries = treeEntries(repo);
  const { lockset, summary: locksetSummaryAtResolve } = await resolveLockset(repo, opts);
  const { deps: declared, browserExcluded } = headDependencies(repo);
  const platformNames = new Set(lockset ? platformProvidedNames(declared, lockset.dependencies) : []);
  // Select npm's verified copies before fetching or checking the legacy bundle: the
  // sandbox does not read the legacy form for these versions when the host pins them.
  const { copies, failures } = opts.bundlePackages && lockset
    ? await (opts.platformCopies ?? platformCopies)(bootPackages(declared, lockset, browserExcluded))
    : { copies: [], failures: [] };
  if (failures.length) {
    console.warn(`  · not carried as npm's own bytes, so fetched at boot: ${failures.join('; ')}`);
  }
  const bundled = await resolveBundledPackages(opts, lockset, repo, platformNames, copies);
  const { closedOver = 0 } = bundled;
  let { packages, summary: bundledPackagesSummary } = bundled;

  const manifest: RepoManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    source: 'zip-sidecar',
    capturedAt: Date.now(),
    provider: 'github',
    namespace: owner,
    repository,
    ref,
    refKind: COMMIT_HASH_RE.test(ref) ? 'commit' : 'branch',
    commitSha,
    treeSha,
    defaultBranch,
    truncated: false,
    entries,
    ...(lockset ? { lockset } : {}),
  };

  const outputPath = opts.out
    ? resolve(opts.out)
    : resolve(repo, 'public', 'cached_repositories', owner, repository, `${ref}.zip`);
  mkdirSync(dirname(outputPath), { recursive: true });

  // 1) git archive: a ZIP whose contents are exactly the tracked tree at HEAD. The
  //    .immediately.run/ sidecar (+ artifacts/packages) is appended onto THIS base below.
  //    Without it the zip carries only the sidecar and every tracked blob fails the
  //    host's verifyZipBlobs (REPO_LIFECYCLE_SPEC §3.4) → the zip is rejected and the
  //    runtime falls back to the REST loader. (This step was dropped in the G2-3
  //    artifacts refactor — `git log -S "git archive" cacheZip.ts` → e7c9c21 — and is
  //    restored here; covered by the regression test below.)
  rmSync(outputPath, { force: true });
  execFileSync('git', ['-C', repo, 'archive', '--format=zip', '-o', outputPath, 'HEAD']);

  // 2) Pre-transpiled artifacts (PRETRANSPILED_ARTIFACTS_SPEC §7 step 1) — on by
  //    default, opt out with --no-artifacts. Per-file failures are already
  //    omitted-with-warning inside emitArtifacts; the whole step never fails the
  //    build (the runtime falls back to live transpile for anything absent).
  let artifactsSummary = 'omitted (--no-artifacts)';
  let emission: ArtifactEmission | undefined;
  if (opts.artifacts !== false) {
    // R3-1345: the library-variant flag rides the SAME HEAD:package.json blob the
    // lockset read uses — one config source, never a second. A flag set without a
    // usable package `name` is a config error: say so, and emit no variants
    // (nothing to mount the compile at) rather than silently matching a
    // non-opted repo's output.
    const libraryArtifacts = headDependencies(repo).libraryArtifacts;
    if (libraryArtifacts && !libraryArtifacts.rootName) {
      console.warn(
        'Warning: libraryArtifacts is true but HEAD package.json has no usable "name" — library variants omitted',
      );
    }
    emission = await emitArtifacts(repo, entries, {
      libraryArtifacts: libraryArtifacts?.rootName ? { rootName: libraryArtifacts.rootName } : null,
    });
    const skip = emission.skipped.length ? ` (${emission.skipped.length} skipped)` : '';
    // The variant fragment prints whenever ANY variant outcome exists — including
    // an opted-in repo whose every variant failed (count 0, skips >0): folding the
    // skip count inside the count-only fragment would print a summary identical
    // to a non-opted repo's, hiding the emission gap.
    const vskip = emission.libraryVariantSkipped ? ` (${emission.libraryVariantSkipped} variant skip(s))` : '';
    const variants =
      emission.libraryVariantCount || emission.libraryVariantSkipped
        ? ` + ${emission.libraryVariantCount} library variant(s)${vskip}`
        : '';
    artifactsSummary = `${emission.transpiledCount} files${variants}${skip}, ${formatBytes(
      emission.sourceBytes,
    )} → ${formatBytes(emission.artifactBytes)}`;
    // R3-843: the stamp is the consume-side gate (§4.4) and it was observable NOWHERE
    // at build time — the pipeline stamped a stale toolchain for months while every
    // runtime silently seeded 0. The CI log is the one record every zip build keeps,
    // so the stamp goes in it, in the same shape the runtime's boot line prints.
    const tc = emission.index.toolchain;
    console.warn(
      `  · toolchain stamp: ${tc.transpiler} ${tc.version} (hash ${tc.toolchainHash.slice(0, 12)}…), preset ${tc.preset}`,
    );
  }

  // 2a) The zip-carried self-hosted SDK (PRETRANSPILED_ARTIFACTS_SPEC §4.5, D-PTA-7;
  //     R3-1439): the version the app pins, as bytes plus their mounted-path compile, so
  //     the sandbox needs neither the per-file self-host fetch nor live Babel for it. It
  //     rides the artifact emission (same toolchain stamp) and, like it, never fails the
  //     build: any failure is a `none (...)` summary and today's zip.
  let selfHostSummary = 'none (--no-artifacts)';
  let selfHost: SelfHostEmission | null = null;
  if (emission) {
    const built = await buildSelfHost(headPackageJsonRaw(repo), emission.index.toolchain, opts.selfHostFetch ?? fetch);
    selfHost = built.emission;
    selfHostSummary = built.summary;
  }

  // 2b) Frontmatter content-collection sidecar (MDX_CONTENT_COLLECTIONS_SPEC §1.3) —
  //     on by default, opt out with --no-mdx-metadata. Independently failing: a page
  //     with invalid frontmatter gets a warning and an entry saying so, and the
  //     runtime falls back to the live scan when the sidecar is absent.
  let mdxMetadataSummary = 'omitted (--no-mdx-metadata)';
  let mdxEmission: MdxMetadataEmission | undefined;
  if (opts.mdxMetadata !== false) {
    mdxEmission = emitMdxMetadata(repo, entries);
    const marked = mdxEmission.rejected.length ? ` (${mdxEmission.rejected.length} rejected)` : '';
    const skip = mdxEmission.skipped.length ? ` (${mdxEmission.skipped.length} skipped)` : '';
    mdxMetadataSummary = mdxEmission.count
      ? `${mdxEmission.count} entries${marked}${skip}`
      : `no frontmatter${skip}`;
  }

  // 2c) Prune the bundled packages to what the app reaches (`src/prunePackages.ts`). After
  //     the closure check, which must see every package whole, and after the artifact
  //     emission, which is where the app's import list comes from.
  if (packages && packages.length) {
    const pruning = await prunePackages(repo, opts, entries, emission, packages, platformNames);
    packages = pruning.packages;
    bundledPackagesSummary += `; ${pruning.summary}`;
  }

  // Release bake reuses a zip forever. Preserve its omission signal even when
  // a recoverable Pages build can still ship some npm copies.
  const bundledPackageCount = packages ? packages.length + copies.length : null;
  if (copies.length) {
    const bytes = copies.reduce((sum, c) => sum + c.bytes.byteLength, 0);
    bundledPackagesSummary += `; ${copies.length} carried as npm's own bytes, ${formatBytes(bytes)}`;
  }

  // 3) Append the sidecar (+ artifacts) under .immediately.run/ in one zip call, with
  //    paths passed sorted so the appended set is reproducible run-to-run.
  const staging = mkdtempSync(join(tmpdir(), 'cache-zip-'));
  try {
    const stagedPaths: string[] = [];
    const stage = (relPath: string, content: string | Uint8Array) => {
      const full = join(staging, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
      stagedPaths.push(relPath);
    };
    stage(MANIFEST_SIDECAR_ENTRY, JSON.stringify(manifest, null, 2));
    if (emission) {
      stage(`${ARTIFACTS_DIR}/index.json`, JSON.stringify(emission.index, null, 2));
      for (const [out, content] of emission.files) {
        stage(`${ARTIFACTS_DIR}/${out}`, content);
      }
    }
    if (selfHost) {
      stage(SELFHOST_INDEX_PATH, JSON.stringify(selfHost.index, null, 2));
      for (const [path, content] of selfHost.zipFiles) stage(path, content);
    }
    // The frontmatter sidecar — only when it carries at least one entry (a repo with
    // no frontmatter ships no sidecar; the runtime live-scans, finding nothing).
    if (mdxEmission && mdxEmission.count > 0) {
      stage(MDX_METADATA_SIDECAR_PATH, JSON.stringify(mdxEmission.sidecar, null, 2));
    }
    // Bundled dependency content (R3-49a) — verbatim `/package/` msgpack bytes plus an
    // index keyed by the CDN key (so the consume side can match a `fetchModule` hit)
    // and the in-zip path. Under the .immediately.run/ allowlist (extra-entry rule + diff
    // exclusion already cover it).
    if (packages?.length || copies.length) {
      // Listed apart, because a sandbox that predates npm's form would take it for the CDN's.
      const index = {
        cdnVersion: lockset!.cdnVersion,
        pinned: copies.map(({ name, version, path }) => ({ n: name, v: version, path })),
        packages: (packages ?? []).map((p) => ({
          n: p.name,
          v: p.version,
          key: p.key,
          path: `${bundledPackageFilename(p.name, p.version)}.msgpack`,
        })),
      };
      stage(`${PACKAGES_DIR}/index.json`, JSON.stringify(index, null, 2));
      for (const copy of copies) stage(`${PACKAGES_DIR}/${copy.path}`, copy.bytes);
      for (const p of packages ?? []) {
        stage(`${PACKAGES_DIR}/${bundledPackageFilename(p.name, p.version)}.msgpack`, p.bytes);
      }
    }
    stagedPaths.sort();
    execFileSync('zip', ['-q', '-X', outputPath, ...stagedPaths], { cwd: staging });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  return {
    outputPath,
    owner,
    repository,
    ref,
    refKind: manifest.refKind,
    commitSha,
    entryCount: entries.length,
    artifactsSummary,
    mdxMetadataSummary,
    // The helper closure (R3-1337) appends to `lockset.resolved` after the summary was
    // written, so the printed count says so rather than understating the zip's lockset.
    locksetSummary:
      closedOver > 0
        ? `${locksetSummaryAtResolve} + ${closedOver} closed over (CDN-injected helpers)`
        : locksetSummaryAtResolve,
    bundledPackagesSummary,
    selfHostSummary,
    declaredDependencyCount: Object.keys(headDependencies(repo).deps).length,
    bundledPackageCount,
  };
};

const formatBytes = (n: number): string =>
  n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;

export const runCacheZip = async (args: ParsedArgs): Promise<number> => {
  if (args.flags.help || args.flags.h) {
    console.log(CACHE_ZIP_USAGE);
    return 0;
  }
  const result = await buildCacheZip({
    repoPath: args.positionals[0] ?? process.cwd(),
    owner: flagValue(args.flags, 'owner'),
    repository: flagValue(args.flags, 'repo'),
    ref: flagValue(args.flags, 'ref'),
    defaultBranch: flagValue(args.flags, 'default-branch'),
    out: flagValue(args.flags, 'out'),
    artifacts: args.flags['no-artifacts'] ? false : undefined,
    mdxMetadata: args.flags['no-mdx-metadata'] ? false : undefined,
    lockset: args.flags['no-lockset'] ? false : undefined,
    bundlePackages: args.flags['bundle-packages'] ? true : undefined,
    prunePackages: args.flags['no-prune-packages'] ? false : undefined,
    cdnRoot: flagValue(args.flags, 'cdn-root'),
  });
  console.log(`Wrote ${result.outputPath}`);
  console.log(`  owner/repo:    ${result.owner}/${result.repository}`);
  console.log(`  ref:           ${result.ref} (${result.refKind})`);
  console.log(`  commit:        ${result.commitSha}`);
  console.log(`  tracked files: ${result.entryCount}`);
  console.log(`  artifacts:     ${result.artifactsSummary}`);
  console.log(`  mdx-metadata:  ${result.mdxMetadataSummary}`);
  console.log(`  lockset:       ${result.locksetSummary}`);
  console.log(`  bundled pkgs:  ${result.bundledPackagesSummary}`);
  console.log(`  selfhost:      ${result.selfHostSummary}`);
  return 0;
};
