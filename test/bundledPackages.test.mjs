// Tests for R3-49a: bundling resolved dependency CONTENT into the cache zip.
// Runs against the compiled dist/ (`npm test` builds first). Uses node:test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encode as encodeMsgPack, decode as decodeMsgPack } from '@msgpack/msgpack';
import { PLATFORM_CORE_JS_VERSION, PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import {
  LOCKSET_CDN_VERSION,
  encodePackageKey,
  bundledPackageFilename,
  cdnFailureReason,
  fetchBundledPackages,
  fetchDepTree,
} from '../dist/lockset.js';
import { buildCacheZip } from '../dist/commands/cacheZip.js';

// Complete over the react-preset augmentation (computeInputDepMap adds core-js /
// react-error-boundary / react-refresh) so the resolution-completeness check
// passes and the lockset embeds; @scope/pkg is the scoped-name `/`-escape case.
const RESOLVED = [
  { n: 'react', v: '18.3.1', d: 0 },
  { n: 'core-js', v: PLATFORM_CORE_JS_VERSION, d: 0 },
  { n: 'react-error-boundary', v: PLATFORM_PACKAGES['react-error-boundary'].version, d: 0 },
  { n: 'react-refresh', v: PLATFORM_PACKAGES['react-refresh'].version, d: 0 },
  { n: '@scope/pkg', v: '1.0.0', d: 1 }, // scoped name: exercises the `/` escape
];
// A distinct fake `ICDNModule` per package, keyed by the CDN key, so we can assert
// the right bytes land at the right path (verbatim round-trip).
const moduleFor = (key) => ({ f: { 'index.js': { c: `// ${key}`, d: [], t: false } }, m: [] });

let server;
let cdnRoot;
const packageRequests = [];

before(async () => {
  server = createServer((req, res) => {
    if (req.url.startsWith('/dep_tree/')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(encodeMsgPack(RESOLVED)));
      return;
    }
    if (req.url.startsWith('/package/')) {
      const key = decodeURIComponent(req.url.replace(/^\/package\//, ''));
      packageRequests.push(key);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(encodeMsgPack(moduleFor(key))));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  cdnRoot = `http://127.0.0.1:${server.address().port}/`;
});

after(() => server.close());

// --- unit -------------------------------------------------------------------

test('encodePackageKey matches the runtime /package/ key format', () => {
  const decoded = Buffer.from(encodePackageKey('react', '18.3.1'), 'base64').toString();
  assert.equal(decoded, `${LOCKSET_CDN_VERSION}(react@18.3.1)`);
});

test('bundledPackageFilename escapes the slash in a scoped name', () => {
  assert.equal(bundledPackageFilename('@scope/pkg', '1.0.0'), '%40scope%2Fpkg%401.0.0');
  assert.ok(!bundledPackageFilename('@scope/pkg', '1.0.0').includes('/'));
});

test('fetchBundledPackages fetches /package/<key> verbatim for each resolved dep', async () => {
  packageRequests.length = 0;
  const pkgs = await fetchBundledPackages(RESOLVED, cdnRoot);
  assert.equal(pkgs.length, RESOLVED.length);
  for (const { n, v } of RESOLVED) {
    const key = encodePackageKey(n, v);
    assert.ok(packageRequests.includes(key), `requested /package/${key}`);
    const bundled = pkgs.find((p) => p.name === n && p.version === v);
    // Bytes are the verbatim msgpack the CDN returned (decode round-trips identically).
    assert.deepEqual(decodeMsgPack(bundled.bytes), moduleFor(key));
  }
});

test('a per-package HTTP failure rejects (all-or-nothing)', async () => {
  await assert.rejects(
    fetchBundledPackages([{ n: 'nope', v: '0.0.0', d: 0 }], `${cdnRoot}missing/`),
    /package fetch failed/,
  );
});

// --- R3-1401: a connection the CDN has closed, and what a failure says -------

// The server as a client that was busy past the idle limit finds it: a connection that has
// answered once is gone. (The real close is a timer race; this is its outcome every time.)
const withOneShotConnections = async (run) => {
  const seen = new WeakSet();
  const cdn = createServer((req, res) => {
    if (seen.has(req.socket)) {
      req.socket.destroy();
      return;
    }
    seen.add(req.socket);
    res.end(Buffer.from(encodeMsgPack(req.url.startsWith('/dep_tree/') ? RESOLVED : moduleFor(req.url))));
  });
  await new Promise((resolve) => cdn.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${cdn.address().port}/`);
  } finally {
    cdn.closeAllConnections();
    await new Promise((resolve) => cdn.close(resolve));
  }
};

test('no CDN request rides on a connection an earlier one left open', async () => {
  await withOneShotConnections(async (root) => {
    assert.deepEqual(await fetchDepTree({ react: '^18.2.0' }, root), RESOLVED);
    // Let the client take the connection back into its pool, as it has by the time a build asks.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal((await fetchBundledPackages(RESOLVED, root)).length, RESOLVED.length);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(await fetchDepTree({ react: '^18.2.0' }, root), RESOLVED);
  });
});

test('a CDN failure names its cause', () => {
  const failed = (cause) => cdnFailureReason(new TypeError('fetch failed', { cause }));
  const withCode = (message, code) => Object.assign(new Error(message), { code });
  assert.equal(failed(withCode('read ECONNRESET', 'ECONNRESET')), 'fetch failed (read ECONNRESET)');
  assert.equal(failed(withCode('other side closed', 'UND_ERR_SOCKET')), 'fetch failed (UND_ERR_SOCKET: other side closed)');
  // Every address refused: node's AggregateError has a code and no message.
  assert.equal(failed(withCode('', 'ECONNREFUSED')), 'fetch failed (ECONNREFUSED)');
  assert.equal(failed(undefined), 'fetch failed');
  assert.equal(cdnFailureReason(new Error('HTTP 500')), 'HTTP 500');
  assert.equal(cdnFailureReason('offline'), 'offline');
});

// --- integration: cache-zip --bundle-packages -------------------------------

const makeRepo = () => {
  const root = mkdtempSync(join(tmpdir(), 'ir-bundle-test-'));
  const g = (args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  g(['init', '-q']);
  g(['config', 'user.email', 'test@example.com']);
  g(['config', 'user.name', 'Test']);
  writeFileSync(join(root, 'index.tsx'), 'export const x = 1;\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { react: '^18.2.0' } }));
  g(['add', '.']);
  g(['commit', '-q', '-m', 'init']);
  return root;
};

// npm's own bytes of the platform's packages have their own test (platformPackages.test.mjs).
const withoutPlatformCopies = async () => ({ copies: [], failures: [] });
const zipOpts = (root, extra = {}) => ({
  repoPath: root,
  owner: 'o',
  repository: 'r',
  ref: 'main',
  defaultBranch: 'main',
  out: join(root, 'out.zip'),
  cdnRoot,
  platformCopies: withoutPlatformCopies,
  artifacts: false, // keep the test focused on packages
  ...extra,
});

const entryNames = (zipPath) =>
  execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).split('\n').filter(Boolean);

test('--bundle-packages bundles the closure content + an index into the zip', async () => {
  const root = makeRepo();
  try {
    const result = await buildCacheZip(zipOpts(root, { bundlePackages: true }));
    assert.match(result.bundledPackagesSummary, new RegExp(`^${RESOLVED.length} packages, `));
    const names = entryNames(result.outputPath);
    assert.ok(names.includes('.immediately.run/packages/index.json'));
    for (const { n, v } of RESOLVED) {
      assert.ok(names.includes(`.immediately.run/packages/${bundledPackageFilename(n, v)}.msgpack`));
    }
    // Index keys the entries by the CDN key + the in-zip path.
    const index = JSON.parse(
      execFileSync('unzip', ['-p', result.outputPath, '.immediately.run/packages/index.json'], {
        encoding: 'utf8',
      }),
    );
    assert.equal(index.cdnVersion, LOCKSET_CDN_VERSION);
    const react = index.packages.find((p) => p.n === 'react');
    assert.equal(react.key, encodePackageKey('react', '18.3.1'));
    assert.equal(react.path, `${bundledPackageFilename('react', '18.3.1')}.msgpack`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('without --bundle-packages no packages are bundled (default off)', async () => {
  const root = makeRepo();
  try {
    const result = await buildCacheZip(zipOpts(root));
    assert.equal(result.bundledPackagesSummary, 'omitted (not requested)');
    assert.ok(!entryNames(result.outputPath).some((n) => n.startsWith('.immediately.run/packages/')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--bundle-packages with --no-lockset omits packages (needs the resolved list)', async () => {
  const root = makeRepo();
  try {
    const result = await buildCacheZip(zipOpts(root, { bundlePackages: true, lockset: false }));
    assert.equal(result.bundledPackagesSummary, 'omitted (no lockset)');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a refused connection is named in the lockset and the bundled-packages summaries (R3-1401)', async () => {
  // `/dep_tree/` answers and `/package/` finds nobody listening, then neither does.
  const gone = createServer();
  await new Promise((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const refused = `http://127.0.0.1:${gone.address().port}/`;
  await new Promise((resolve) => gone.close(resolve));
  const treeOnly = createServer((_req, res) => {
    res.end(Buffer.from(encodeMsgPack(RESOLVED)));
    treeOnly.close();
  });
  const root = makeRepo();
  try {
    await new Promise((resolve) => treeOnly.listen(0, '127.0.0.1', resolve));
    const lost = await buildCacheZip(zipOpts(root, { bundlePackages: true, cdnRoot: refused }));
    assert.match(lost.locksetSummary, /^omitted \(the package CDN failed: fetch failed \(connect ECONNREFUSED /);
    const half = await buildCacheZip(
      zipOpts(root, { bundlePackages: true, cdnRoot: `http://127.0.0.1:${treeOnly.address().port}/` }),
    );
    assert.match(half.bundledPackagesSummary, /^omitted \(fetch failed \(connect ECONNREFUSED /);
  } finally {
    treeOnly.close(); // still open when the first assertion fails
    rmSync(root, { recursive: true, force: true });
  }
});
