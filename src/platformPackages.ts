/**
 * The zip's copy of the packages the host has hashes for (SDK_PACKAGING_SPEC §5.2, IR-150).
 *
 * The sandbox accepts only npm's own bytes for these packages, whatever carried them. So the
 * copy is taken from npm's tarball, checked against the hash the transpiler lists, and never
 * from the module CDN's compiled form or from an installed tree, where a patched file would
 * make the frame refuse the app.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PLATFORM_PACKAGES,
  pinPlatformPackages,
  platformPackage,
  type DepMap,
  type PlatformPackage,
} from '@immediately-run/transpiler';

import { bundledPackageFilename, cdnFailureReason, type ResolvedDependency } from './lockset.js';

const NPM_REGISTRY = 'https://registry.npmjs.org';

/** The slice of `fetch` used here. Tests pass a stub. */
export type NpmFetch = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/** One download's time budget: a stalled registry costs the zip a copy, never the build. */
const NPM_FETCH_TIMEOUT_MS = 30_000;

export interface PlatformCopy {
  name: string;
  version: string;
  /** Filename under the zip's packages directory. */
  path: string;
  /** The tarball, or `{ schemaVersion: 1, files: { path: text } }` of the files a boot reads. */
  bytes: Uint8Array;
}

/**
 * What a boot of the app loads: its lockset, and the SDK's peers it does not declare, which
 * the sandbox adds (`selfHostPeers.ts` there). A peer has the platform's version, unless the
 * app declares the other of react and react-dom: then it follows that one. `excluded` is what
 * the app's `browser` field leaves out.
 */
export function bootPackages(
  declared: DepMap,
  lockset: { dependencies: DepMap; resolved: readonly ResolvedDependency[] },
  excluded: ReadonlySet<string>,
): ResolvedDependency[] {
  const peers: DepMap = {};
  for (const [name, other] of [['react', 'react-dom'], ['react-dom', 'react']] as const) {
    if (name in declared || excluded.has(name)) continue;
    const followed = other in declared ? lockset.resolved.find((r) => r.n === other)?.v : undefined;
    peers[name] = followed ?? PLATFORM_PACKAGES[name].version;
  }
  return pinPlatformPackages({ ...lockset.dependencies, ...peers }, lockset.resolved);
}

/** The boot files of an unpacked package, as the JSON the sandbox reads. */
function bootFilesJson(tarball: Uint8Array, bootFiles: readonly string[]): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'platform-package-'));
  try {
    const tgz = join(dir, 'package.tgz');
    writeFileSync(tgz, tarball);
    execFileSync('tar', ['-xzf', tgz, '-C', dir]);
    const files = Object.fromEntries(
      ['package.json', ...bootFiles].map((rel) => [rel, readFileSync(join(dir, 'package', rel), 'utf8')]),
    );
    return new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, files }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function platformCopy(
  name: string,
  { version, integrity, bootFiles }: PlatformPackage,
  fetchImpl: NpmFetch,
): Promise<PlatformCopy> {
  const url = `${NPM_REGISTRY}/${name}/-/${name}-${version}.tgz`;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(NPM_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status} fetching ${url}`);
  const tarball = new Uint8Array(await response.arrayBuffer());
  const actual = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
  if (actual !== integrity) throw new Error(`${url} is ${actual}, expected ${integrity}`);
  const file = bundledPackageFilename(name, version);
  return bootFiles
    ? { name, version, path: `${file}.npm.json`, bytes: bootFilesJson(tarball, bootFiles) }
    : { name, version, path: `${file}.tgz`, bytes: tarball };
}

/**
 * A copy of each package in `resolved` that is at the platform's version. One that cannot be
 * had is reported and left out, and the frame fetches it: a zip build never fails on it.
 * Tests pass their own `fetchImpl` and `lookUp`, npm's hashes being of the real packages.
 */
export async function platformCopies(
  resolved: readonly ResolvedDependency[],
  fetchImpl: NpmFetch = fetch,
  lookUp: typeof platformPackage = platformPackage,
): Promise<{ copies: PlatformCopy[]; failures: string[] }> {
  const failures: string[] = [];
  const copies = await Promise.all(
    resolved.map(async ({ n: name, v: version }) => {
      const entry = lookUp(name, version);
      if (!entry) return [];
      try {
        return [await platformCopy(name, entry, fetchImpl)];
      } catch (err) {
        failures.push(`${name}@${version}: ${cdnFailureReason(err)}`);
        return [];
      }
    }),
  );
  return { copies: copies.flat(), failures };
}
