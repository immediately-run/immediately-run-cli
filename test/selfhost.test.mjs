// The zip-carried self-hosted SDK (PRETRANSPILED_ARTIFACTS_SPEC §4.5, R3-1439). Runs
// against the compiled dist/ (`npm test` builds first). Uses node:test.
//
// Inputs come from the real producers (test/fixtures/selfhost-sdk-0.93.0/README.md): the
// SDK release's published bytes, the SDK repo's trust-root hashes, and the production
// sandbox's own compile of the same files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildSelfHost,
  emitSelfHost,
  fetchSelfHostPayload,
  resolveSelfHostVersion,
  SELFHOST_FETCH_CONCURRENCY,
} from '../dist/selfhost.js';
import { buildCacheZip } from '../dist/commands/cacheZip.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'selfhost-sdk-0.93.0');
const REL = ['RoutingSpec.js', 'boot.js', 'version.js'];
const read = (rel) => readFileSync(join(FIXTURE, rel), 'utf8');
const TRUST_ROOT = JSON.parse(read('integrity.json')).files;
const VERSION_URL = 'https://immediately-run.github.io/immediately-run-sdk/v/0.93.0';
const MANIFEST = JSON.stringify({ files: REL });
const PAYLOAD = Object.fromEntries([['manifest.json', MANIFEST], ...REL.map((r) => [r, read(r)])]);
const TOOLCHAIN = {
  transpiler: '@immediately-run/transpiler',
  version: '0.13.0',
  toolchainHash: 'a'.repeat(64),
  preset: 'react',
};

/** A fetch stub serving the fixture: as one bundle, or (withBundle false) per file. */
const stubFetch = ({ withBundle }) => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const rel = url.startsWith(`${VERSION_URL}/`) ? url.slice(VERSION_URL.length + 1) : null;
    const body =
      rel === 'bundle.json'
        ? withBundle
          ? JSON.stringify({ schemaVersion: 1, files: PAYLOAD })
          : null
        : rel !== null && rel in PAYLOAD
          ? PAYLOAD[rel]
          : null;
    return body === null
      ? { ok: false, status: 404, text: async () => 'not found' }
      : { ok: true, status: 200, text: async () => body };
  };
  return { fetchImpl, calls };
};

const pkg = (obj) => JSON.stringify({ name: 'app', ...obj });

test('version: an exact pin is the version', () => {
  assert.equal(
    resolveSelfHostVersion(pkg({ dependencies: { '@immediately-run/sdk': '0.93.0' } }), '@immediately-run/sdk'),
    '0.93.0',
  );
});

test('version: a caret range resolves to its floor, as the sandbox pins it', () => {
  assert.equal(
    resolveSelfHostVersion(pkg({ dependencies: { '@immediately-run/sdk': '^0.93.0' } }), '@immediately-run/sdk'),
    '0.93.0',
  );
});

test('version: a root peer declaration binds when there is no dependency', () => {
  assert.equal(
    resolveSelfHostVersion(pkg({ peerDependencies: { '@immediately-run/sdk': '^0.54.0' } }), '@immediately-run/sdk'),
    '0.54.0',
  );
});

test('version: a dependency wins over a peer', () => {
  const raw = pkg({
    dependencies: { '@immediately-run/sdk': '0.93.0' },
    peerDependencies: { '@immediately-run/sdk': '^0.54.0' },
  });
  assert.equal(resolveSelfHostVersion(raw, '@immediately-run/sdk'), '0.93.0');
});

test('version: no declaration is null (the platform default moves without the zip)', () => {
  assert.equal(resolveSelfHostVersion(pkg({ dependencies: { react: '^19.0.0' } }), '@immediately-run/sdk'), null);
});

test('version: a non-concrete declaration is null', () => {
  assert.equal(
    resolveSelfHostVersion(pkg({ dependencies: { '@immediately-run/sdk': 'latest' } }), '@immediately-run/sdk'),
    null,
  );
});

test('version: invalid JSON is null', () => {
  assert.equal(resolveSelfHostVersion('{', '@immediately-run/sdk'), null);
});

test('fetch: the bundle path and the manifest path produce the same files', async () => {
  const bundled = stubFetch({ withBundle: true });
  const perFile = stubFetch({ withBundle: false });
  const a = await fetchSelfHostPayload(VERSION_URL, bundled.fetchImpl);
  const b = await fetchSelfHostPayload(VERSION_URL, perFile.fetchImpl);
  assert.deepEqual(a, b);
  assert.deepEqual(Object.keys(a).sort(), ['RoutingSpec.js', 'boot.js', 'manifest.json', 'version.js']);
  assert.deepEqual(bundled.calls, [`${VERSION_URL}/bundle.json`], 'one request when the version has a bundle');
});

test('fetch: a file the manifest lists but the origin lacks fails with its URL', async () => {
  const fetchImpl = async (url) =>
    url.endsWith('/manifest.json')
      ? {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ files: ['missing.js'] }),
        }
      : { ok: false, status: 404, text: async () => '' };
  await assert.rejects(
    fetchSelfHostPayload(VERSION_URL, fetchImpl),
    new RegExp(`${VERSION_URL}/missing.js answered 404`),
  );
});

test('fetch: a stalled origin is cut off by the timeout and fails with its URL', async () => {
  // Honours the signal the way global fetch does: never resolves until aborted.
  const fetchImpl = (url, init) =>
    new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  await assert.rejects(
    fetchSelfHostPayload(VERSION_URL, fetchImpl, 50),
    new RegExp(`GET ${VERSION_URL}/bundle.json failed`),
  );
});

test('fetch: the manifest path keeps at most SELFHOST_FETCH_CONCURRENCY requests in flight', async () => {
  const many = Array.from({ length: 40 }, (_, i) => `f${i}.js`);
  let inFlight = 0;
  let peak = 0;
  const fetchImpl = async (url) => {
    if (url.endsWith('/bundle.json')) return { ok: false, status: 404, text: async () => '' };
    if (url.endsWith('/manifest.json'))
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ files: many }),
      };
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
    return { ok: true, status: 200, text: async () => url };
  };
  const files = await fetchSelfHostPayload(VERSION_URL, fetchImpl);
  assert.equal(peak, SELFHOST_FETCH_CONCURRENCY);
  assert.equal(files['f39.js'], `${VERSION_URL}/f39.js`, 'results stay keyed by file');
});

test('fetch: a bundle answering 500 fails rather than falling back', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 500,
    text: async () => '',
  });
  await assert.rejects(fetchSelfHostPayload(VERSION_URL, fetchImpl), /bundle\.json answered 500/);
});

test('emit: srcIntegrity is the SDK trust root hash of each source', async () => {
  const { index } = await emitSelfHost({
    name: '@immediately-run/sdk',
    version: '0.93.0',
    files: PAYLOAD,
    toolchain: TOOLCHAIN,
  });
  const files = index.modules['@immediately-run/sdk'].files;
  assert.deepEqual(Object.keys(files).sort(), REL, 'every .js file, and nothing else');
  for (const rel of REL) assert.equal(files[rel].srcIntegrity, TRUST_ROOT[rel], rel);
});

test("emit: the compile equals the production sandbox's own compile at the mounted path", async () => {
  const { index, zipFiles } = await emitSelfHost({
    name: '@immediately-run/sdk',
    version: '0.93.0',
    files: PAYLOAD,
    toolchain: TOOLCHAIN,
  });
  for (const rel of ['boot.js', 'version.js']) {
    const out = index.modules['@immediately-run/sdk'].files[rel].out;
    assert.equal(zipFiles.get(`.immediately.run/${out}`), read(`live-compile/${rel}`), rel);
  }
});

test('emit: the layout is §4.5 and the bundle round-trips the payload', async () => {
  const { index, zipFiles } = await emitSelfHost({
    name: '@immediately-run/sdk',
    version: '0.93.0',
    files: PAYLOAD,
    toolchain: TOOLCHAIN,
  });
  const mod = index.modules['@immediately-run/sdk'];
  assert.equal(index.schemaVersion, 1);
  assert.deepEqual(index.toolchain, TOOLCHAIN);
  assert.equal(mod.version, '0.93.0');
  assert.equal(mod.bundle, 'selfhost/@immediately-run/sdk/0.93.0/bundle.json');
  assert.equal(mod.files['boot.js'].out, 'selfhost/@immediately-run/sdk/0.93.0/transpiled/boot.js');
  assert.ok(mod.files['boot.js'].deps.includes('./markers.js'));
  const bundle = JSON.parse(zipFiles.get('.immediately.run/selfhost/@immediately-run/sdk/0.93.0/bundle.json'));
  assert.deepEqual(bundle, { schemaVersion: 1, files: PAYLOAD });
});

test('buildSelfHost: a failed fetch is a none(...) outcome with a warning, never a throw', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 503,
    text: async () => '',
  });
  const { emission, summary } = await buildSelfHost(
    pkg({ dependencies: { '@immediately-run/sdk': '0.93.0' } }),
    TOOLCHAIN,
    fetchImpl,
  );
  assert.equal(emission, null);
  assert.equal(summary, 'none (@immediately-run/sdk@0.93.0 fetch failed)');
});

const makeRepo = (pkgJson) => {
  const root = mkdtempSync(join(tmpdir(), 'ir-cachezip-selfhost-'));
  const g = (args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  g(['init', '-q']);
  g(['config', 'user.email', 'test@example.com']);
  g(['config', 'user.name', 'Test']);
  writeFileSync(join(root, 'index.tsx'), 'export const x = 1;\n');
  writeFileSync(join(root, 'package.json'), pkgJson);
  g(['add', '.']);
  g(['commit', '-q', '-m', 'init']);
  return root;
};

const entryNames = (zip) => execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n').filter(Boolean);

test('cache-zip: an app pinning the SDK carries the §4.5 selfhost/ entries', async () => {
  const root = makeRepo(pkg({ dependencies: { '@immediately-run/sdk': '^0.93.0' } }));
  try {
    const result = await buildCacheZip({
      repoPath: root,
      owner: 'o',
      repository: 'r',
      ref: 'main',
      defaultBranch: 'main',
      out: join(root, 'out.zip'),
      lockset: false,
      selfHostFetch: stubFetch({ withBundle: false }).fetchImpl,
    });
    assert.equal(result.selfHostSummary, '@immediately-run/sdk@0.93.0 — 4 files, 3 compiled');
    const names = entryNames(result.outputPath);
    for (const name of [
      '.immediately.run/selfhost/index.json',
      '.immediately.run/selfhost/@immediately-run/sdk/0.93.0/bundle.json',
      '.immediately.run/selfhost/@immediately-run/sdk/0.93.0/transpiled/boot.js',
    ]) {
      assert.ok(names.includes(name), name);
    }
    const index = JSON.parse(
      execFileSync('unzip', ['-p', result.outputPath, '.immediately.run/selfhost/index.json'], { encoding: 'utf8' }),
    );
    const artifacts = JSON.parse(
      execFileSync('unzip', ['-p', result.outputPath, '.immediately.run/artifacts/index.json'], { encoding: 'utf8' }),
    );
    assert.deepEqual(index.toolchain, artifacts.toolchain, 'the same stamp as the repo artifacts');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cache-zip: an app with no SDK declaration carries no selfhost/ and makes no request', async () => {
  const root = makeRepo(pkg({}));
  const { fetchImpl, calls } = stubFetch({ withBundle: true });
  try {
    const result = await buildCacheZip({
      repoPath: root,
      owner: 'o',
      repository: 'r',
      ref: 'main',
      defaultBranch: 'main',
      out: join(root, 'out.zip'),
      lockset: false,
      selfHostFetch: fetchImpl,
    });
    assert.equal(result.selfHostSummary, 'none (no concrete @immediately-run/sdk declaration)');
    assert.ok(!entryNames(result.outputPath).some((n) => n.startsWith('.immediately.run/selfhost/')));
    assert.deepEqual(calls, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cache-zip: --no-artifacts omits the self-host copy too', async () => {
  const root = makeRepo(pkg({ dependencies: { '@immediately-run/sdk': '0.93.0' } }));
  const { fetchImpl, calls } = stubFetch({ withBundle: true });
  try {
    const result = await buildCacheZip({
      repoPath: root,
      owner: 'o',
      repository: 'r',
      ref: 'main',
      defaultBranch: 'main',
      out: join(root, 'out.zip'),
      lockset: false,
      artifacts: false,
      selfHostFetch: fetchImpl,
    });
    assert.equal(result.selfHostSummary, 'none (--no-artifacts)');
    assert.deepEqual(calls, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Review 1-A-0 on #68: payload file names come from the self-host origin and become zip
// (and staging-tree) paths, so a name that is not a plain relative path refuses the whole
// payload: `none (... fetch failed)`, and nothing written.
for (const [what, name] of [
  ['a climbing name', '../../../../../../../../../evil.js'],
  ['an absolute name', '/etc/evil.js'],
  ['a backslashed name', '..\\evil.js'],
  ['an empty segment', 'a//evil.js'],
  ['a dot segment', './evil.js'],
]) {
  test(`fetch: a bundle naming ${what} is refused whole`, async () => {
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          schemaVersion: 1,
          files: { ...PAYLOAD, [name]: 'exports.x = 1;' },
        }),
    });
    await assert.rejects(fetchSelfHostPayload(VERSION_URL, fetchImpl), /unsafe file path/);
  });
}

test('fetch: a manifest listing a climbing name is refused too', async () => {
  const fetchImpl = async (url) =>
    url.endsWith('/bundle.json')
      ? { ok: false, status: 404, text: async () => '' }
      : url.endsWith('/manifest.json')
        ? {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ files: ['ok.js', '../x.js'] }),
          }
        : { ok: true, status: 200, text: async () => 'exports.x = 1;' };
  await assert.rejects(fetchSelfHostPayload(VERSION_URL, fetchImpl), /unsafe file path "\.\.\/x\.js"/);
});

test('cache-zip: an unsafe payload name omits the self-host copy and writes nothing outside the zip', async () => {
  const root = makeRepo(pkg({ dependencies: { '@immediately-run/sdk': '0.93.0' } }));
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        schemaVersion: 1,
        files: { ...PAYLOAD, '../../../../escape.js': 'exports.x = 1;' },
      }),
  });
  try {
    const result = await buildCacheZip({
      repoPath: root,
      owner: 'o',
      repository: 'r',
      ref: 'main',
      defaultBranch: 'main',
      out: join(root, 'out.zip'),
      lockset: false,
      selfHostFetch: fetchImpl,
    });
    assert.equal(result.selfHostSummary, 'none (@immediately-run/sdk@0.93.0 fetch failed)');
    const names = entryNames(result.outputPath);
    assert.ok(!names.some((n) => n.includes('escape') || n.startsWith('.immediately.run/selfhost/')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Review 2-r2-0 on #68: a timeout while a file's BODY downloads (headers already in) on the
// manifest path must name the file, like every other failure.
test('fetch: a body that stalls after the headers is cut off and names its file URL', async () => {
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/bundle.json')) return { ok: false, status: 404, text: async () => '' };
    if (url.endsWith('/manifest.json')) return { ok: true, status: 200, text: async () => JSON.stringify({ files: ['a.js'] }) };
    return {
      ok: true,
      status: 200,
      text: () => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
    };
  };
  await assert.rejects(fetchSelfHostPayload(VERSION_URL, fetchImpl, 50), new RegExp(`GET ${VERSION_URL}/a\\.js failed`));
});
