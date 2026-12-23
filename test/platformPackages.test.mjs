// IR-150: the zip carries npm's own bytes of the packages the host has hashes for.
// Runs against the compiled dist/ (`npm test` builds first). Uses node:test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encode as encodeMsgPack } from '@msgpack/msgpack';
import { PLATFORM_PACKAGES } from '@immediately-run/transpiler';

import { buildCacheZip } from '../dist/commands/cacheZip.js';
import { platformCopies } from '../dist/platformPackages.js';

const REACT = {
  ...Object.fromEntries(PLATFORM_PACKAGES.react.bootFiles.map((path) => [path, '// ' + path + '\n'])),
  'package.json': '{"name":"react"}',
  'index.js': `module.exports = process.env.NODE_ENV === 'production'
    ? require('./cjs/react.production.js')
    : require('./cjs/react.development.js');\n`,
  'README.md': '# react\n',
};
const CORE_JS = { 'package.json': '{"name":"core-js"}', 'index.js': 'core();\n' };
const version = (name) => PLATFORM_PACKAGES[name].version;
const RESOLVED = [
  { n: 'react', v: version('react'), d: 0 },
  { n: 'core-js', v: version('core-js'), d: 0 },
  { n: 'react-error-boundary', v: '6.0.0', d: 0 },
  { n: 'react-refresh', v: version('react-refresh'), d: 0 },
];

let dir;
let table;
let npm;
let cdn;
let cdnRoot;
const unavailableCdnCopies = [];

const pack = (name, files) => {
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, name, 'package', rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  execFileSync('tar', ['-czf', join(dir, `${name}.tgz`), '-C', join(dir, name), 'package']);
  return readFileSync(join(dir, `${name}.tgz`));
};
const tarballUrl = (name) => `https://registry.npmjs.org/${name}/-/${name}-${version(name)}.tgz`;
const npmFetch = async (url) => {
  const bytes = npm.get(url);
  return { ok: bytes !== undefined, status: bytes ? 200 : 404, arrayBuffer: async () => new Uint8Array(bytes).buffer };
};
const lookUp = (name, v) => (v === table[name]?.version ? table[name] : undefined);
const copiesOf = (resolved) => platformCopies(resolved, npmFetch, lookUp);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ir-platform-test-'));
  npm = new Map([
    [tarballUrl('react'), pack('react', REACT)],
    [tarballUrl('core-js'), pack('core-js', CORE_JS)],
  ]);
  const integrity = (name) => `sha512-${createHash('sha512').update(npm.get(tarballUrl(name))).digest('base64')}`;
  table = {
    react: { ...PLATFORM_PACKAGES.react, integrity: integrity('react') },
    'core-js': { version: version('core-js'), integrity: integrity('core-js') },
  };
  cdn = createServer((req, res) => {
    if (req.url.startsWith('/package/')) {
      const key = Buffer.from(decodeURIComponent(req.url.slice('/package/'.length)), 'base64').toString();
      if (key.includes('(react@') || key.includes('(core-js@')) {
        unavailableCdnCopies.push(key);
        res.writeHead(404).end();
        return;
      }
    }
    res.end(Buffer.from(encodeMsgPack(req.url.startsWith('/dep_tree/') ? RESOLVED : { f: {}, m: [] })));
  });
  await new Promise((resolve) => cdn.listen(0, '127.0.0.1', resolve));
  cdnRoot = `http://127.0.0.1:${cdn.address().port}/`;
});

after(() => {
  cdn.close();
  rmSync(dir, { recursive: true, force: true });
});

test('a package loaded by file is carried as its boot files, and core-js as the tarball', async () => {
  const { copies, failures } = await copiesOf(RESOLVED);
  assert.deepEqual(failures, []);
  assert.deepEqual(copies.map((c) => c.path), [
    `react%40${version('react')}.npm.json`,
    `core-js%40${version('core-js')}.tgz`,
  ]);
  const { 'README.md': readme, ...files } = REACT;
  assert.deepEqual(JSON.parse(new TextDecoder().decode(copies[0].bytes)), {
    schemaVersion: 1,
    files,
  });
  assert.deepEqual(Buffer.from(copies[1].bytes), npm.get(tarballUrl('core-js')));
});

test('a tarball npm did not list the hash of is not carried', async () => {
  const genuine = npm.get(tarballUrl('react'));
  try {
    npm.set(tarballUrl('react'), pack('other', { ...REACT, 'index.js': 'evil();\n' }));
    const { copies, failures } = await copiesOf(RESOLVED);
    assert.deepEqual(copies.map((c) => c.name), ['core-js']);
    assert.match(failures.join(), /^react@.* is sha512-.*, expected sha512-/);
  } finally {
    npm.set(tarballUrl('react'), genuine);
  }
});

test('a version the platform does not list, and a failed download, leave the package out', async () => {
  assert.deepEqual(await copiesOf([{ n: 'react', v: '18.3.1', d: 0 }]), { copies: [], failures: [] });
  const { copies, failures } = await platformCopies(RESOLVED.slice(0, 1), async () => ({ ok: false, status: 503 }), lookUp);
  assert.deepEqual(copies, []);
  assert.match(failures.join(), /HTTP 503/);
});

const makeRepo = (dependencies) => {
  const root = mkdtempSync(join(tmpdir(), 'ir-platform-repo-'));
  const g = (args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  g(['init', '-q']);
  g(['config', 'user.email', 'test@example.com']);
  g(['config', 'user.name', 'Test']);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies }));
  g(['add', '.']);
  g(['commit', '-q', '-m', 'init']);
  return root;
};
const entry = (zip, path) => execFileSync('unzip', ['-p', zip, `.immediately.run/${path}`]);

test("the zip carries npm's bytes even when peers' CDN copies are unavailable", async () => {
  const root = makeRepo({ react: version('react') });
  try {
    const result = await buildCacheZip({
      ...{ repoPath: root, owner: 'o', repository: 'r', ref: 'main', defaultBranch: 'main', out: join(root, 'out.zip') },
      ...{ cdnRoot, artifacts: false, bundlePackages: true, platformCopies: copiesOf },
    });
    const index = JSON.parse(entry(result.outputPath, 'packages/index.json'));
    assert.deepEqual(index.pinned.map(({ n, v }) => `${n}@${v}`), [
      `react@${version('react')}`,
      `core-js@${version('core-js')}`,
    ]);
    assert.deepEqual(index.packages.map((p) => p.n), ['react-error-boundary', 'react-refresh']);
    const { files } = JSON.parse(entry(result.outputPath, `packages/${index.pinned[0].path}`));
    assert.equal(files['cjs/react.development.js'], '// cjs/react.development.js\n');
    assert.equal(files['cjs/react.production.js'], '// cjs/react.production.js\n');
    assert.deepEqual(entry(result.outputPath, `packages/${index.pinned[1].path}`), npm.get(tarballUrl('core-js')));
    assert.match(result.bundledPackagesSummary, /; 2 carried as npm's own bytes, /);
    assert.equal(result.bundledPackageCount, 4);
    assert.deepEqual(unavailableCdnCopies, []);
    // The CDN answered react-error-boundary 6.0.0 for an exact request; the lockset holds the request.
    const { lockset } = JSON.parse(entry(result.outputPath, 'contribute-manifest.json'));
    assert.equal(lockset.resolved.find((d) => d.n === 'react-error-boundary').v, version('react-error-boundary'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
