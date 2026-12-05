// The zip-carried self-hosted SDK (PRETRANSPILED_ARTIFACTS_SPEC §4.5, D-PTA-7; R3-1439).
//
// The sandbox resolves `@immediately-run/sdk` from its self-host origin, not the CDN, so
// the repo-tree artifacts (§4.2) never cover it: every load sent the SDK's ~106 module
// files through Babel and a cold load fetched its ~119 files one by one. This module
// fetches the version the app pins, compiles it at the path the sandbox mounts it at, and
// returns the zip entries that let the sandbox skip both.
//
// Nothing here is a trust decision. The sandbox verifies every byte against the HOST's
// pin for the version (SDK_PACKAGING_SPEC §5.2) and seeds a compile only when its
// `srcIntegrity` equals that pin; this side only records what it fetched.

import { createHash } from 'node:crypto';

import { SELFHOST_DIR, SIDECAR_DIR, selfHostVersionUrl } from '@immediately-run/platform-constants';
import { concreteVersion, transformFile } from '@immediately-run/transpiler';

import type { ArtifactIndex } from './artifacts.js';

/** The self-hosted module the zip carries. One entry today; the index is keyed by name. */
export const SELF_HOSTED_SDK = '@immediately-run/sdk';

export const SELFHOST_SCHEMA_VERSION = 1;

/** The SDK self-host bundle's file name and wire shape (`SDK_PACKAGING_SPEC` §5). */
export const SELFHOST_BUNDLE_FILE = 'bundle.json';

export interface SelfHostFileEntry {
  /** `sha384-<base64>` of the source bytes the bundle carries for this file. */
  srcIntegrity: string;
  /** Path of the mounted-path compile, relative to the sidecar dir. */
  out: string;
  deps: string[];
}

export interface SelfHostIndex {
  schemaVersion: number;
  toolchain: ArtifactIndex['toolchain'];
  modules: Record<
    string,
    {
      version: string;
      bundle: string;
      files: Record<string, SelfHostFileEntry>;
    }
  >;
}

export interface SelfHostEmission {
  index: SelfHostIndex;
  /** Zip entries keyed by root-relative path (`.immediately.run/selfhost/...`). */
  zipFiles: Map<string, string>;
  fileCount: number;
  compiledCount: number;
  skipped: { rel: string; reason: string }[];
}

export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Each self-host request's time budget, body included. A stalled origin then costs the
 *  zip its SDK copy (`none (... fetch failed)`), never the cache-zip run itself. */
export const SELFHOST_FETCH_TIMEOUT_MS = 30_000;

/** At most this many per-file requests in flight on the manifest path (SDK < 0.94.0,
 *  ~120 files): a polite client of GitHub Pages, and no throttled burst. */
export const SELFHOST_FETCH_CONCURRENCY = 8;

/**
 * Whether a payload file name is safe to become a zip path: one or more `/`-separated
 * segments of `[A-Za-z0-9._@+-]`, none of them `.` or `..`. The names come from the
 * self-host origin, which this build does not trust (SDK_PACKAGING_SPEC §5.2.1 names its
 * compromise as a threat): an absolute, empty, backslashed or climbing name would land a
 * file outside `selfhost/<name>/<version>/` in the staging tree, the zip, or the runner.
 */
export const isSafePayloadRel = (rel: string): boolean =>
  rel.split('/').every((seg) => /^[A-Za-z0-9._@+-]+$/.test(seg) && seg !== '.' && seg !== '..');

/** `fn` over `items` with at most `limit` calls in flight; results in input order. */
const mapLimited = async <T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const ix = next++;
      results[ix] = await fn(items[ix]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

/**
 * The version the sandbox will resolve for `name`, or `null` when the zip must not carry
 * one. Mirrors the sandbox's `resolveSelfHostVersionDetailed`: a `dependencies`
 * declaration wins over a root `peerDependencies` one (R3-289), and its concrete floor is
 * the version (`concreteVersion`, the one shared rule). No declaration means the platform
 * default, which moves without this zip; a non-concrete declaration fails closed in the
 * sandbox. Neither gets a zip copy.
 */
export const resolveSelfHostVersion = (pkgJsonRaw: string, name: string): string | null => {
  let parsed: {
    dependencies?: Record<string, unknown>;
    peerDependencies?: Record<string, unknown>;
  };
  try {
    parsed = JSON.parse(pkgJsonRaw);
  } catch {
    return null;
  }
  const declared = parsed?.dependencies?.[name] ?? parsed?.peerDependencies?.[name];
  if (typeof declared !== 'string') return null;
  return concreteVersion(declared) ?? null;
};

const isStringRecord = (value: unknown): value is Record<string, string> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((v) => typeof v === 'string');

/**
 * Every published file of one self-hosted version, `manifest.json` included, keyed by
 * its path relative to the version dir. Uses the version's `bundle.json` when it has one
 * (SDK ≥ 0.94.0), else `manifest.json` and then each file it lists. Throws, with the URL,
 * on any failure, a file name that fails `isSafePayloadRel` included: the caller omits
 * the whole self-host copy rather than ship part of one.
 */
export const fetchSelfHostPayload = async (
  versionUrl: string,
  fetchImpl: FetchLike,
  timeoutMs: number = SELFHOST_FETCH_TIMEOUT_MS,
): Promise<Record<string, string>> => {
  const files = await fetchUnconfinedPayload(versionUrl, fetchImpl, timeoutMs);
  const unsafe = Object.keys(files).find((rel) => !isSafePayloadRel(rel));
  if (unsafe !== undefined) throw new Error(`${versionUrl} names an unsafe file path ${JSON.stringify(unsafe)}`);
  return files;
};

const fetchUnconfinedPayload = async (
  versionUrl: string,
  fetchImpl: FetchLike,
  timeoutMs: number = SELFHOST_FETCH_TIMEOUT_MS,
): Promise<Record<string, string>> => {
  // One budget per request, covering the body read too; an abort rejects with its URL.
  const request = async (url: string): Promise<{ ok: boolean; status: number; body: () => Promise<string> }> => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetchImpl(url, { signal });
      return {
        ok: response.ok,
        status: response.status,
        // The body read is under the same signal; its failure names the URL too.
        body: () =>
          response.text().catch((e: unknown) => {
            throw new Error(`GET ${url} failed (${(e as Error).message})`);
          }),
      };
    } catch (e) {
      throw new Error(`GET ${url} failed (${(e as Error).message})`);
    }
  };
  const get = async (rel: string): Promise<string> => {
    const url = `${versionUrl}/${rel}`;
    const response = await request(url);
    if (!response.ok) throw new Error(`GET ${url} answered ${response.status}`);
    return response.body();
  };

  const bundleUrl = `${versionUrl}/${SELFHOST_BUNDLE_FILE}`;
  const bundleResponse = await request(bundleUrl);
  if (bundleResponse.ok) {
    let bundle: { schemaVersion?: unknown; files?: unknown };
    try {
      bundle = JSON.parse(await bundleResponse.body());
    } catch (e) {
      throw new Error(`${bundleUrl} is not valid JSON (${(e as Error).message})`);
    }
    if (bundle.schemaVersion !== 1 || !isStringRecord(bundle.files)) {
      throw new Error(`${bundleUrl} is not a schemaVersion 1 bundle of string files`);
    }
    return { ...bundle.files };
  }
  if (bundleResponse.status !== 404) {
    throw new Error(`GET ${bundleUrl} answered ${bundleResponse.status}`);
  }

  // No bundle for this version (SDK < 0.94.0): the manifest names the files.
  const manifestRaw = await get('manifest.json');
  let listed: unknown;
  try {
    listed = (JSON.parse(manifestRaw) as { files?: unknown }).files;
  } catch (e) {
    throw new Error(`${versionUrl}/manifest.json is not valid JSON (${(e as Error).message})`);
  }
  if (!Array.isArray(listed) || !listed.every((f): f is string => typeof f === 'string')) {
    throw new Error(`${versionUrl}/manifest.json has no "files" list of strings`);
  }
  const contents = await mapLimited(listed, SELFHOST_FETCH_CONCURRENCY, get);
  const files: Record<string, string> = { 'manifest.json': manifestRaw };
  listed.forEach((rel, ix) => {
    files[rel] = contents[ix];
  });
  return files;
};

export const sha384Integrity = (content: string): string =>
  `sha384-${createHash('sha384').update(Buffer.from(content, 'utf8')).digest('base64')}`;

/**
 * The index and zip entries for one self-hosted version: its bytes as a `bundle.json`
 * and the compile of each `.js` at `/node_modules/<name>/<rel>` — the path the sandbox
 * registers it at, so the §5.7 spot-check's reference is the same compile (D-PTA-6
 * ruling 2). A file whose compile fails, or whose dep collector returns a non-string
 * specifier (R3-843), is skipped alone; its bytes still ride the bundle and the sandbox
 * compiles it live.
 */
export const emitSelfHost = async (input: {
  name: string;
  version: string;
  files: Record<string, string>;
  toolchain: ArtifactIndex['toolchain'];
}): Promise<SelfHostEmission> => {
  const { name, version, toolchain } = input;
  const rels = Object.keys(input.files).sort();
  const sorted: Record<string, string> = {};
  for (const rel of rels) sorted[rel] = input.files[rel];

  // Relative to the sidecar dir, as `index.json`'s `out`/`bundle` fields are.
  const versionDir = `${SELFHOST_DIR.slice(SIDECAR_DIR.length + 1)}/${name}/${version}`;
  const bundlePath = `${versionDir}/${SELFHOST_BUNDLE_FILE}`;
  const zipFiles = new Map<string, string>();
  zipFiles.set(`${SIDECAR_DIR}/${bundlePath}`, JSON.stringify({ schemaVersion: 1, files: sorted }));

  const entries: Record<string, SelfHostFileEntry> = {};
  const skipped: { rel: string; reason: string }[] = [];
  for (const rel of rels) {
    // The sandbox registers exactly the `.js` files as modules (`isModule`); everything
    // else in the payload (manifest.json, package.json) is written, never compiled.
    if (!rel.endsWith('.js')) continue;
    const result = await transformFile({
      path: `/node_modules/${name}/${rel}`,
      code: sorted[rel],
    });
    if ('error' in result) {
      skipped.push({ rel, reason: result.error.message });
      continue;
    }
    if (!result.deps.every((d): d is string => typeof d === 'string')) {
      skipped.push({ rel, reason: 'unresolvable-deps' });
      continue;
    }
    const out = `${versionDir}/transpiled/${rel}`;
    zipFiles.set(`${SIDECAR_DIR}/${out}`, result.code);
    entries[rel] = {
      srcIntegrity: sha384Integrity(sorted[rel]),
      out,
      deps: result.deps,
    };
  }

  const index: SelfHostIndex = {
    schemaVersion: SELFHOST_SCHEMA_VERSION,
    toolchain,
    modules: { [name]: { version, bundle: bundlePath, files: entries } },
  };
  return {
    index,
    zipFiles,
    fileCount: rels.length,
    compiledCount: Object.keys(entries).length,
    skipped,
  };
};

/**
 * The whole step for `buildCacheZip`: resolve, fetch, compile. Never throws: every
 * failure is a `none (<reason>)` outcome with no zip entries, because the zip without a
 * self-host copy is exactly today's zip.
 */
export const buildSelfHost = async (
  pkgJsonRaw: string | null,
  toolchain: ArtifactIndex['toolchain'],
  fetchImpl: FetchLike,
): Promise<{ emission: SelfHostEmission | null; summary: string }> => {
  if (pkgJsonRaw === null) return { emission: null, summary: 'none (no package.json at HEAD)' };
  const version = resolveSelfHostVersion(pkgJsonRaw, SELF_HOSTED_SDK);
  if (version === null) {
    return {
      emission: null,
      summary: `none (no concrete ${SELF_HOSTED_SDK} declaration)`,
    };
  }
  let files: Record<string, string>;
  try {
    files = await fetchSelfHostPayload(selfHostVersionUrl(SELF_HOSTED_SDK, version), fetchImpl);
  } catch (e) {
    console.warn(`Warning: self-hosted ${SELF_HOSTED_SDK}@${version} omitted (${(e as Error).message})`);
    return {
      emission: null,
      summary: `none (${SELF_HOSTED_SDK}@${version} fetch failed)`,
    };
  }
  const emission = await emitSelfHost({
    name: SELF_HOSTED_SDK,
    version,
    files,
    toolchain,
  });
  for (const { rel, reason } of emission.skipped) {
    console.warn(`Warning: self-host compile omitted for ${SELF_HOSTED_SDK}/${rel} (${reason})`);
  }
  const skip = emission.skipped.length ? ` (${emission.skipped.length} skipped)` : '';
  return {
    emission,
    summary: `${SELF_HOSTED_SDK}@${version} — ${emission.fileCount} files, ${emission.compiledCount} compiled${skip}`,
  };
};
