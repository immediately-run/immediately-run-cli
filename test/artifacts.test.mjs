import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { transformFile, parseFrontmatter } from '@immediately-run/transpiler';
import { treeEntries } from '../dist/git.js';
import {
  assertEmittedSidecar,
  emitArtifacts,
  emitMdxMetadata,
  isArtifactExcluded,
} from '../dist/artifacts.js';
import { validateMdxMetadataSidecar } from '@immediately-run/platform-constants';
import { buildCacheZip } from '../dist/commands/cacheZip.js';

const APP_TSX = `import { useState } from 'react';

export default function App() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}
`;

const UTIL_TS = `export const add = (a: number, b: number): number => a + b;
`;

const POST_MDX = `---
title: Hello
tags:
  - a
  - b
---

# Heading

A paragraph with a ~~strike~~ and a [link](https://example.com).
`;

// Build a throwaway git repo. commit.gpgsign is disabled because this is a plain
// content fixture, not a signed release.
const makeRepo = (files) => {
  const root = mkdtempSync(join(tmpdir(), 'ir-artifacts-'));
  const g = (args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  g(['init', '-q']);
  g(['config', 'user.email', 't@example.com']);
  g(['config', 'user.name', 'Test']);
  g(['config', 'commit.gpgsign', 'false']);
  for (const [p, content] of Object.entries(files)) {
    const full = join(root, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  g(['add', '-A']);
  g(['commit', '-q', '-m', 'init']);
  return root;
};

// Run `fn` with console.warn collected instead of printed.
const withWarnings = (fn) => {
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    return { result: fn(), warnings };
  } finally {
    console.warn = warn;
  }
};

test('emits a valid index and byte-identical transpiled output', async () => {
  const root = makeRepo({
    'src/App.tsx': APP_TSX,
    'src/util.ts': UTIL_TS,
    'node_modules/dep/index.js': 'module.exports = 1;\n',
  });
  try {
    const emission = await emitArtifacts(root, treeEntries(root));

    // index shape (§4.2)
    assert.equal(emission.index.schemaVersion, 1);
    assert.equal(emission.index.toolchain.transpiler, '@immediately-run/transpiler');
    assert.equal(emission.index.toolchain.preset, 'react');
    assert.match(emission.index.toolchain.toolchainHash, /^[0-9a-f]{64}$/);

    // covered sources in, node_modules out
    const keys = Object.keys(emission.index.files).sort();
    assert.deepEqual(keys, ['/src/App.tsx', '/src/util.ts']);

    // per-file entry: out path + srcSha == git blob sha
    const entry = emission.index.files['/src/App.tsx'];
    assert.equal(entry.out, 'transpiled/src/App.tsx.js');
    const blobSha = treeEntries(root).find((e) => e.path === 'src/App.tsx').sha;
    assert.equal(entry.srcSha, blobSha);

    // byte-identity: the emitted artifact equals transformFile of the same source
    // at the runtime path the bundler uses.
    const expected = await transformFile({ path: '/app/src/App.tsx', code: APP_TSX });
    assert.ok(!('error' in expected));
    assert.equal(emission.files.get('transpiled/src/App.tsx.js'), expected.code);
    assert.deepEqual(entry.deps, expected.deps);

    // react-refresh instrumentation present on the .tsx, absent on the plain .ts
    assert.match(emission.files.get('transpiled/src/App.tsx.js'), /\$RefreshSig\$/);
    assert.doesNotMatch(emission.files.get('transpiled/src/util.ts.js'), /\$RefreshSig\$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('emits .mdx (and .md) artifacts as MDX — react-refresh-instrumented, deps collected (G-MDX-2)', async () => {
  const root = makeRepo({
    'content/post.mdx': POST_MDX,
    // App-root `.md` is MDX too (transpiler `isTransformable` covers `.mdx?`),
    // so a README is compiled as MDX like any other content file.
    'README.md': '# Readme\n\nPlain markdown.\n',
    'node_modules/pkg/readme.md': '# not covered — under node_modules\n',
  });
  try {
    const emission = await emitArtifacts(root, treeEntries(root));

    // Both app-root markdown files are covered; the node_modules one is not.
    const keys = Object.keys(emission.index.files).sort();
    assert.deepEqual(keys, ['/README.md', '/content/post.mdx']);

    // Byte-identity: the emitted `.mdx` artifact equals `transformFile` of the
    // same source at the runtime path (the §1.1 build==runtime guarantee for MDX).
    const expected = await transformFile({ path: '/app/content/post.mdx', code: POST_MDX });
    assert.ok(!('error' in expected));
    assert.equal(emission.files.get('transpiled/content/post.mdx.js'), expected.code);

    const entry = emission.index.files['/content/post.mdx'];
    // srcSha == the git blob sha, exactly like other extensions.
    const blobSha = treeEntries(root).find((e) => e.path === 'content/post.mdx').sha;
    assert.equal(entry.srcSha, blobSha);

    // deps collected (not the old empty Set): the MDX-emitted provider import, and
    // the react-refresh HMR helper the wrap adds — identical to transformFile.
    assert.deepEqual(entry.deps, expected.deps);
    assert.ok(
      entry.deps.includes('@immediately-run/sdk/MDXProvider'),
      `expected provider in deps, got ${JSON.stringify(entry.deps)}`,
    );

    // react-refresh instrumentation present → a seeded MDX artifact hot-accepts.
    assert.match(emission.files.get('transpiled/content/post.mdx.js'), /\$RefreshSig\$/);
    // frontmatter is stripped by the compile (it is data, not rendered content).
    assert.doesNotMatch(emission.files.get('transpiled/content/post.mdx.js'), /tags:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('emitMdxMetadata — .mdx and .md rows, /app-space-ready keys, empty-frontmatter dropped (G-MDX-3, R3-1386)', () => {
  const README_MD = '---\ntitle: Readme\n---\n\n# hi\n';
  const root = makeRepo({
    'content/post.mdx': POST_MDX,
    'content/empty.mdx': '---\n---\n\n# no frontmatter\n', // 0 keys → dropped
    'content/none.mdx': '# plain, no fence\n', // no frontmatter → dropped
    // The live scan indexes plain `.md` beside `.mdx` (sandbox R3-1368), so the sidecar
    // does too (§2 cache==live), under the same rules.
    'README.md': README_MD,
    'content/none.md': '# plain markdown, no fence\n', // no frontmatter → dropped
    'content/UPPER.MD': '---\ntitle: upper\n---\n', // the store's match is case-sensitive
    'node_modules/pkg/doc.mdx': '---\ntitle: dep\n---\n', // excluded
    'node_modules/pkg/readme.md': '---\ntitle: dep\n---\n', // excluded
  });
  try {
    const entries = treeEntries(root);
    const { sidecar, count } = emitMdxMetadata(root, entries);

    assert.equal(sidecar.schemaVersion, 1);
    // Only the pages with non-empty frontmatter; keys are repo-relative with a
    // leading slash (the index.json / manifest key space).
    assert.deepEqual(Object.keys(sidecar.files).sort(), ['/README.md', '/content/post.mdx']);
    assert.equal(count, 2);

    for (const [path, source] of [['content/post.mdx', POST_MDX], ['README.md', README_MD]]) {
      const e = sidecar.files[`/${path}`];
      // srcSha == git blob sha, exactly like the artifact index.
      assert.equal(e.srcSha, entries.find((x) => x.path === path).sha);
      // frontmatter is byte-identical to the shared parser (cache==live by construction).
      assert.deepEqual(e.frontmatter, parseFrontmatter(source).data);
    }
    assert.deepEqual(sidecar.files['/content/post.mdx'].frontmatter, { title: 'Hello', tags: ['a', 'b'] });
    assert.deepEqual(sidecar.files['/README.md'].frontmatter, { title: 'Readme' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// IR-158 — a page whose block the parser rejects has an entry that says so and nothing else,
// one case per kind of rejection and per extension the sidecar carries.
const REJECTED_BLOCKS = [
  { kind: 'yaml', block: ': : not: valid: yaml\n\t- broken', message: /./ },
  { kind: 'not-a-map', block: '- a\n- b', message: /must be a map of keys, not a list/ },
  { kind: 'not-json', block: 'title: T\nlimit: .inf', message: /limit/ },
];
for (const { kind, block, message } of REJECTED_BLOCKS) {
  for (const ext of ['mdx', 'md']) {
    test(`emitMdxMetadata — a .${ext} page rejected as ${kind} gets the marker entry and a warning (IR-158)`, () => {
      const bad = `content/bad.${ext}`;
      const root = makeRepo({
        'content/ok.mdx': POST_MDX,
        [bad]: `---\n${block}\n---\nintro\n<More />\nrest\n`,
      });
      try {
        const entries = treeEntries(root);
        const { result, warnings } = withWarnings(() => emitMdxMetadata(root, entries));
        const { sidecar, count, rejected, skipped } = result;
        // One bad page does not cost the others their entries.
        assert.deepEqual(Object.keys(sidecar.files).sort(), [`/${bad}`, '/content/ok.mdx']);
        assert.equal(count, 2);

        const { srcSha, frontmatter } = sidecar.files[`/${bad}`];
        assert.equal(srcSha, entries.find((e) => e.path === bad).sha);
        // The marker alone: no key of the block, and no `excerpt` from `<More />`.
        assert.deepEqual(Object.keys(frontmatter), ['frontmatterRejected']);
        const marker = frontmatter.frontmatterRejected;
        assert.deepEqual(Object.keys(marker), ['kind', 'message', 'line']);
        assert.equal(marker.kind, kind);
        assert.match(marker.message, message);
        assert.ok(marker.line === null || Number.isInteger(marker.line), `line: ${marker.line}`);

        assert.deepEqual(rejected, [{ path: bad, reason: marker.message }]);
        assert.deepEqual(skipped, []);
        assert.ok(warnings.some((w) => w.includes(bad) && w.includes(marker.message)), warnings.join('\n'));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

// R3-1349, IR-158 — grove's real layout starter at two commits (test/fixtures/README.md). The
// unquoted one is a YAML error. With `render: safe` added it is the page the marker is for: an
// absent entry reads as "no frontmatter", and Grove then runs the wiki's pages as code.
test('emitMdxMetadata — grove hero.mdx: unquoted (33391ef) with render: safe marked, quoted (e017647) kept', () => {
  const fixture = (name) => readFileSync(new URL(`./fixtures/grove-hero/${name}`, import.meta.url), 'utf8');
  const safeHero = fixture('hero-33391ef.mdx').replace(/^---\n/, '---\nrender: safe\n');
  assert.match(safeHero, /^---\nrender: safe\nlayoutRole: root\n/);
  const root = makeRepo({
    'content/_layouts/hero.mdx': safeHero,
    'content/_layouts/hero-quoted.mdx': fixture('hero-e017647.mdx'),
  });
  try {
    const { result, warnings } = withWarnings(() => emitMdxMetadata(root, treeEntries(root)));
    const { sidecar, rejected, skipped } = result;
    // Unquoted: what the sandbox's `deriveFrontmatter` makes of the same bytes, compared as
    // its spot-check compares them.
    let error;
    try {
      parseFrontmatter(safeHero);
    } catch (err) {
      error = err;
    }
    assert.ok(error, 'the shared parser rejects the unquoted starter');
    assert.match(error.message, /^frontmatter \(line 5, column \d+\): /);
    assert.equal(
      JSON.stringify(sidecar.files['/content/_layouts/hero.mdx'].frontmatter),
      JSON.stringify({ frontmatterRejected: { kind: 'yaml', message: error.message, line: 5 } }),
    );
    // …and a warning that names the file and carries the YAML message.
    assert.deepEqual(rejected, [{ path: 'content/_layouts/hero.mdx', reason: error.message }]);
    assert.deepEqual(skipped, []);
    const w = warnings.find((x) => x.includes('content/_layouts/hero.mdx'));
    assert.ok(w && w.includes(error.message), `warning names the file and the YAML error: ${w}`);
    // Quoted: the row the live scan stores.
    const { layoutRole, nav } = sidecar.files['/content/_layouts/hero-quoted.mdx'].frontmatter;
    assert.deepEqual({ layoutRole, nav }, { layoutRole: 'root', nav: 'top' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A page from the real producer: an Open Knowledge Format bundle keeps its pages as plain
// `.md` with nested YAML frontmatter (fixtures/okf-ga4).
test('emitMdxMetadata — an Open Knowledge Format .md page gets its whole frontmatter (R3-1386)', () => {
  const page = readFileSync(new URL('./fixtures/okf-ga4/events_.md', import.meta.url), 'utf8');
  const root = makeRepo({ 'ga4/tables/events_.md': page });
  try {
    const { sidecar, skipped } = emitMdxMetadata(root, treeEntries(root));
    assert.deepEqual(skipped, []);
    const { frontmatter } = sidecar.files['/ga4/tables/events_.md'];
    assert.deepEqual(frontmatter, parseFrontmatter(page).data);
    assert.equal(frontmatter.type, 'BigQuery Table');
    assert.deepEqual(frontmatter.generated, {
      by: 'reference_agent/gemini-3.5-flash',
      at: '2026-07-10T21:15:20+00:00',
    });
    assert.equal(frontmatter.sources.length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cache-zip embeds mdx-metadata.json; --no-mdx-metadata omits it; no-frontmatter repo omits it', async () => {
  const readEntry = (zip, name) =>
    execFileSync('unzip', ['-p', zip, name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  const withRoot = makeRepo({ 'content/post.mdx': POST_MDX, 'package.json': '{"name":"x"}\n' });
  try {
    const withZip = join(withRoot, 'with.zip');
    await buildCacheZip({ repoPath: withRoot, owner: 'a', repository: 'b', ref: 'main', out: withZip, lockset: false });
    const sidecar = JSON.parse(readEntry(withZip, '.immediately.run/artifacts/mdx-metadata.json'));
    assert.equal(sidecar.schemaVersion, 1);
    assert.ok('/content/post.mdx' in sidecar.files);

    // --no-mdx-metadata omits the sidecar.
    const offZip = join(withRoot, 'off.zip');
    await buildCacheZip({ repoPath: withRoot, owner: 'a', repository: 'b', ref: 'main', out: offZip, lockset: false, mdxMetadata: false });
    assert.throws(() => readEntry(offZip, '.immediately.run/artifacts/mdx-metadata.json'));
  } finally {
    rmSync(withRoot, { recursive: true, force: true });
  }

  // A repo with no frontmatter ships no sidecar (runtime live-scans, finds nothing).
  const bareRoot = makeRepo({ 'src/App.tsx': APP_TSX, 'package.json': '{"name":"x"}\n' });
  try {
    const bareZip = join(bareRoot, 'bare.zip');
    await buildCacheZip({ repoPath: bareRoot, owner: 'a', repository: 'b', ref: 'main', out: bareZip, lockset: false });
    assert.throws(() => readEntry(bareZip, '.immediately.run/artifacts/mdx-metadata.json'));
  } finally {
    rmSync(bareRoot, { recursive: true, force: true });
  }

  // A repo whose only frontmatter is rejected ships one, to say so (IR-158).
  const badRoot = makeRepo({ 'index.mdx': '---\n- a\n---\n', 'package.json': '{"name":"x"}\n' });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const badZip = join(badRoot, 'bad.zip');
    const { mdxMetadataSummary } = await buildCacheZip({ repoPath: badRoot, owner: 'a', repository: 'b', ref: 'main', out: badZip, lockset: false });
    const sidecar = JSON.parse(readEntry(badZip, '.immediately.run/artifacts/mdx-metadata.json'));
    assert.equal(sidecar.schemaVersion, 1);
    assert.equal(sidecar.files['/index.mdx'].frontmatter.frontmatterRejected.kind, 'not-a-map');
    assert.equal(mdxMetadataSummary, '1 entries (1 rejected)');
  } finally {
    console.warn = warn;
    rmSync(badRoot, { recursive: true, force: true });
  }
});

test('omits a file that fails to transform, non-fatally', async () => {
  const root = makeRepo({ 'src/bad.tsx': 'const = =;\n', 'src/ok.tsx': APP_TSX });
  try {
    const emission = await emitArtifacts(root, treeEntries(root));
    assert.ok('/src/ok.tsx' in emission.index.files);
    assert.ok(!('/src/bad.tsx' in emission.index.files));
    assert.equal(emission.skipped.length, 1);
    assert.equal(emission.skipped[0].path, 'src/bad.tsx');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('is deterministic — two runs produce an identical index and artifacts', async () => {
  const root = makeRepo({ 'src/App.tsx': APP_TSX, 'src/util.ts': UTIL_TS });
  try {
    const a = await emitArtifacts(root, treeEntries(root));
    const b = await emitArtifacts(root, treeEntries(root));
    assert.deepEqual(a.index, b.index);
    assert.deepEqual([...a.files.entries()].sort(), [...b.files.entries()].sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cache-zip embeds the artifact index; --no-artifacts omits it', async () => {
  const root = makeRepo({ 'src/App.tsx': APP_TSX, 'package.json': '{"name":"x"}\n' });
  const readEntry = (zip, name) =>
    execFileSync('unzip', ['-p', zip, name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const withArtifacts = join(root, 'with.zip');
    await buildCacheZip({
      repoPath: root,
      owner: 'acme',
      repository: 'demo',
      ref: 'main',
      out: withArtifacts,
      lockset: false,
    });
    const index = JSON.parse(readEntry(withArtifacts, '.immediately.run/artifacts/index.json'));
    assert.equal(index.schemaVersion, 1);
    assert.ok('/src/App.tsx' in index.files);
    // the transpiled output is present and evaluable-shaped (CommonJS module)
    const out = readEntry(withArtifacts, '.immediately.run/artifacts/transpiled/src/App.tsx.js');
    assert.match(out, /\$RefreshSig\$/);

    const noArtifacts = join(root, 'none.zip');
    await buildCacheZip({
      repoPath: root,
      owner: 'acme',
      repository: 'demo',
      ref: 'main',
      out: noArtifacts,
      artifacts: false,
      lockset: false,
    });
    assert.throws(() => readEntry(noArtifacts, '.immediately.run/artifacts/index.json'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// R3-275b — the sidecar's schema is owned by @immediately-run/platform-constants now,
// and this writer runs the READER's validator over its own output before the zip is
// written. These pin that guard: the drift it catches is this emitter diverging from
// the schema the sandbox enforces, caught in the build that produced the zip rather
// than downstream, where an unusable sidecar looks exactly like a repo with no
// frontmatter (the runtime treats present-but-unusable as "seeded, nothing to do").
test('assertEmittedSidecar — a deliberately broken write is caught before it is written', () => {
  const valid = { schemaVersion: 1, files: { '/a.mdx': { srcSha: 'abc', frontmatter: { t: 1 } } } };
  assert.doesNotThrow(() => assertEmittedSidecar(valid));

  // Whole-file breakage: the reader would not know what it is looking at.
  assert.throws(
    () => assertEmittedSidecar({ ...valid, schemaVersion: 2 }),
    /schema-version/,
  );
  assert.throws(() => assertEmittedSidecar({ schemaVersion: 1, files: [] }), /files-not-an-object/);
  assert.throws(() => assertEmittedSidecar(null), /not-an-object/);

  // Entry-level breakage: the reader would silently drop just this file, so the guard
  // has to name it rather than let a partly-useless sidecar ship.
  assert.throws(
    () => assertEmittedSidecar({ schemaVersion: 1, files: { '/a.mdx': { frontmatter: { t: 1 } } } }),
    /entry-src-sha/,
  );
  assert.throws(
    () => assertEmittedSidecar({ schemaVersion: 1, files: { '/a.mdx': { srcSha: 'x', frontmatter: 'nope' } } }),
    /entry-frontmatter/,
  );
  assert.throws(
    () => assertEmittedSidecar({ schemaVersion: 1, files: { '/a.mdx': { srcSha: 'x', frontmatter: {} } } }),
    /entry-frontmatter-empty/,
  );
});

test('emitMdxMetadata output is accepted by the shared validator, entry for entry', () => {
  const root = makeRepo({
    'content/post.mdx': POST_MDX,
    'content/other.mdx': '---\ntitle: Other\ntags:\n  - a\n  - b\n---\n\n# other\n',
    'content/page.md': '---\ntitle: Page\nmeta:\n  by: x\n---\n\n# page\n',
    ...Object.fromEntries(REJECTED_BLOCKS.map(({ kind, block }) => [`rejected/${kind}.mdx`, `---\n${block}\n---\n`])),
  });
  try {
    const entries = treeEntries(root);
    const { sidecar } = withWarnings(() => emitMdxMetadata(root, entries)).result;

    // The reader's own verdict on the writer's bytes — the round trip this item is
    // about, minus the transport.
    const verdict = validateMdxMetadataSidecar(JSON.parse(JSON.stringify(sidecar)));
    assert.equal(verdict.ok, true);
    assert.deepEqual(verdict.rejected, []);
    assert.deepEqual(Object.keys(verdict.sidecar.files).sort(), [
      '/content/other.mdx',
      '/content/page.md',
      '/content/post.mdx',
      '/rejected/not-a-map.mdx',
      '/rejected/not-json.mdx',
      '/rejected/yaml.mdx',
    ]);

    // …and the two confinement properties the sandbox checks ON TOP of the schema,
    // which the writer is the only side able to get right: every key names a manifest
    // member, and every srcSha is that member's blob sha. A sidecar that fails these
    // validates fine and still seeds nothing.
    for (const [key, entry] of Object.entries(verdict.sidecar.files)) {
      const member = entries.find((e) => `/${e.path}` === key);
      assert.ok(member, `sidecar key ${key} is not a manifest member`);
      assert.equal(entry.srcSha, member.sha);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// R3-843 — a dynamic import with a non-literal specifier makes the dep collector
// emit `null` in deps; written into the index that one entry fails the runtime's
// whole-index structural validation (§4.2 isStringArray) and poisons EVERY artifact
// in the zip (grove's zip carried exactly this landmine: docs/drills/*.mjs).
test('a file whose deps contain a non-string specifier is omitted, not indexed (R3-843)', async () => {
  const root = makeRepo({
    'src/App.tsx': APP_TSX,
    'docs/drills/drill.mjs':
      "const P = '/tmp/x.js';\nconst { default: p } = await import(P);\nexport const y = 1;\n",
  });
  try {
    const emission = await emitArtifacts(root, treeEntries(root));
    assert.ok(
      emission.skipped.some((sk) => sk.path === 'docs/drills/drill.mjs' && sk.reason === 'unresolvable-deps'),
      `drill.mjs skipped with the named reason (got: ${JSON.stringify(emission.skipped)})`,
    );
    assert.equal(emission.index.files['/docs/drills/drill.mjs'], undefined);
    // …and the artifact FILE is withheld too — an entry in one map without the
    // other is the inconsistency class this guard exists against.
    assert.ok(!emission.files.has('transpiled/docs/drills/drill.mjs.js'), 'the artifact file is withheld');
    // The healthy file still emits — one bad file must not cost the repo its artifacts.
    assert.ok(emission.index.files['/src/App.tsx'], 'App.tsx still emitted');
    for (const [k, v] of Object.entries(emission.index.files)) {
      assert.ok(v.deps.every((d) => typeof d === 'string'), `${k}: every dep is a string`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// R3-1300: no artifact for files no runtime path imports.
test('isArtifactExcluded drops tests, test dirs and top-level scripts/, and nothing else', () => {
  for (const p of [
    'src/a.test.tsx',
    'src/a.spec.ts',
    'src/a.test.mjs',
    'x/__tests__/b.ts',
    'x/__fixtures__/c.tsx',
    'scripts/build.mjs',
    'node_modules/dep/index.js',
    '.immediately.run/x.js',
  ]) {
    assert.equal(isArtifactExcluded(p), true, `${p} is excluded`);
  }
  for (const p of [
    'src/testing.ts',
    'src/contest.tsx',
    'src/latest.ts',
    'docs/scripts.md',
    'src/scripts/x.ts',
    'scripts/README.md',
    'docs/a.test.mdx',
  ]) {
    assert.equal(isArtifactExcluded(p), false, `${p} is included`);
  }
});

// R3-1345 — the opt-in library variant (D-PTA-6): with package.json
// `immediately.run`.`libraryArtifacts: true`, every covered file ALSO gets its
// mounted-path compile under `transpiled-lib/` and `files[].library = {out, deps}`.
// Without the flag (every repo today) the index is unchanged. Byte-identity is
// the whole point: the variant must equal the compile the sandbox's §5.7 spot-check
// re-transpiles at the MOUNTED path — for ANY mount name (path independence,
// R3-1343) — and never the base `/app` artifact, which differs on two path axes
// (the react-refresh chain envelope, and compaction: /node_modules minifies).
const FLAG_PKG = '{"name":"@scope/lib","immediately.run":{"libraryArtifacts":true}}\n';

test('libraryArtifacts: the variant equals the mounted-path compile, at ANY mount name (R3-1345)', async () => {
  const root = makeRepo({
    'src/App.tsx': APP_TSX,
    'src/util.ts': UTIL_TS,
    'content/post.mdx': POST_MDX,
  });
  try {
    const emission = await emitArtifacts(root, treeEntries(root), {
      libraryArtifacts: { rootName: '@scope/lib' },
    });

    // The .tsx variant bytes: the compile at the publisher's own mount shape…
    const atMount = await transformFile({ path: '/node_modules/@scope/lib/src/App.tsx', code: APP_TSX });
    assert.ok(!('error' in atMount));
    // …byte-equal to the same compile under a DIFFERENT mount name — one zip
    // serves every consumer (the plain compile names only the basename).
    const atOther = await transformFile({ path: '/node_modules/@other/x/src/App.tsx', code: APP_TSX });
    assert.ok(!('error' in atOther));
    assert.equal(atMount.code, atOther.code);

    const tsx = emission.index.files['/src/App.tsx'];
    assert.equal(tsx.library.out, 'transpiled-lib/src/App.tsx.js');
    assert.equal(emission.files.get('transpiled-lib/src/App.tsx.js'), atMount.code);
    assert.deepEqual(tsx.library.deps, atMount.deps);
    // Ruling 1: library code carries no react-refresh envelope — the variant is
    // the plain compile, and it is NOT the base artifact.
    assert.doesNotMatch(emission.files.get('transpiled-lib/src/App.tsx.js'), /\$RefreshReg\$/);
    assert.notEqual(
      emission.files.get('transpiled-lib/src/App.tsx.js'),
      emission.files.get('transpiled/src/App.tsx.js'),
    );

    // The same-chain `.ts` gets a variant too — the compact mounted compile,
    // never its pretty `/app` base (the compaction axis alone differs).
    const tsAtMount = await transformFile({ path: '/node_modules/@scope/lib/src/util.ts', code: UTIL_TS });
    assert.ok(!('error' in tsAtMount));
    assert.equal(emission.files.get('transpiled-lib/src/util.ts.js'), tsAtMount.code);
    assert.notEqual(
      emission.files.get('transpiled-lib/src/util.ts.js'),
      emission.files.get('transpiled/src/util.ts.js'),
    );

    // `.mdx` gets NO variant: no chain owns it under /node_modules
    // (`selectReactChain`'s call — never a hand-copied extension list); it keeps
    // its base artifact and live-compiles at library mounts, as today.
    assert.equal(emission.index.files['/content/post.mdx'].library, undefined);

    assert.equal(emission.libraryVariantCount, 2);
    // The base artifacts are unchanged by the flag: out, bytes, count.
    assert.equal(emission.files.get('transpiled/src/App.tsx.js'), (await transformFile({ path: '/app/src/App.tsx', code: APP_TSX })).code);
    assert.equal(emission.transpiledCount, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('without the flag no entry carries a library variant — the default, every repo today (R3-1345)', async () => {
  const root = makeRepo({ 'src/App.tsx': APP_TSX, 'src/util.ts': UTIL_TS });
  try {
    const emission = await emitArtifacts(root, treeEntries(root));
    for (const [k, v] of Object.entries(emission.index.files)) {
      assert.equal(v.library, undefined, `${k} carries no variant`);
    }
    assert.equal(emission.libraryVariantCount, 0);
    assert.ok(!emission.files.has('transpiled-lib/src/App.tsx.js'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a file the base rejects never gets a variant (a variant rides a validated entry); its neighbours keep base AND variant', async () => {
  // The dynamic-import landmine: the base's non-string dep check drops the whole
  // entry, so no variant can exist for it (there is no entry to ride); the healthy
  // neighbour keeps both artifacts. This case exercises the BASE rejection — the
  // variant-ONLY failure branches (base fine, variant error/unresolvable) are a
  // separate, real-input-unreachable path; see the Untested trailer.
  const root = makeRepo({
    'src/App.tsx': APP_TSX,
    'docs/drills/drill.mjs':
      "const P = '/tmp/x.js';\nconst { default: p } = await import(P);\nexport const y = 1;\n",
  });
  try {
    const emission = await emitArtifacts(root, treeEntries(root), {
      libraryArtifacts: { rootName: '@scope/lib' },
    });
    assert.equal(emission.index.files['/docs/drills/drill.mjs'], undefined);
    assert.ok(!emission.files.has('transpiled-lib/docs/drills/drill.mjs.js'));
    assert.ok(emission.index.files['/src/App.tsx'].library, 'App.tsx keeps base AND variant');
    assert.equal(emission.libraryVariantCount, 1);
    for (const [k, v] of Object.entries(emission.index.files)) {
      if (v.library) {
        assert.ok(v.library.deps.every((d) => typeof d === 'string'), `${k}: variant deps are strings`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('cache-zip reads the flag from HEAD package.json and embeds the variants (R3-1345)', async () => {
  const readEntry = (zip, name) =>
    execFileSync('unzip', ['-p', zip, name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  const flagged = makeRepo({ 'src/App.tsx': APP_TSX, 'src/util.ts': UTIL_TS, 'package.json': FLAG_PKG });
  try {
    const zip = join(flagged, 'flagged.zip');
    await buildCacheZip({ repoPath: flagged, owner: 'a', repository: 'b', ref: 'main', out: zip, lockset: false });
    const index = JSON.parse(readEntry(zip, '.immediately.run/artifacts/index.json'));
    assert.equal(index.files['/src/App.tsx'].library.out, 'transpiled-lib/src/App.tsx.js');
    assert.equal(index.files['/src/util.ts'].library.out, 'transpiled-lib/src/util.ts.js');
    // The variant file rides in the zip beside the base tree.
    const variant = readEntry(zip, '.immediately.run/artifacts/transpiled-lib/src/App.tsx.js');
    assert.doesNotMatch(variant, /\$RefreshReg\$/, 'the variant carries no refresh envelope');
    const expected = await transformFile({ path: '/node_modules/@scope/lib/src/App.tsx', code: APP_TSX });
    assert.equal(variant, expected.code);
  } finally {
    rmSync(flagged, { recursive: true, force: true });
  }

  // The same repo shape WITHOUT the flag (the default) embeds no variant anywhere.
  const plain = makeRepo({
    'src/App.tsx': APP_TSX,
    'package.json': '{"name":"@scope/lib","immediately.run":{}}\n',
  });
  try {
    const zip = join(plain, 'plain.zip');
    await buildCacheZip({ repoPath: plain, owner: 'a', repository: 'b', ref: 'main', out: zip, lockset: false });
    const index = JSON.parse(readEntry(zip, '.immediately.run/artifacts/index.json'));
    for (const [k, v] of Object.entries(index.files)) {
      assert.equal(v.library, undefined, `${k} carries no variant`);
    }
    assert.throws(() => readEntry(zip, '.immediately.run/artifacts/transpiled-lib/src/App.tsx.js'));
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

test('the flag set without a usable package name warns and emits no variants (R3-1345)', async () => {
  const readEntry = (zip, name) =>
    execFileSync('unzip', ['-p', zip, name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  const root = makeRepo({
    'src/App.tsx': APP_TSX,
    // The flag is set, but the package has no `name` — nothing to mount the
    // variant compile at. This must be LOUD (a config error), never a silent
    // match of the non-opted output.
    'package.json': '{"immediately.run":{"libraryArtifacts":true}}\n',
  });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(' '));
  try {
    const zip = join(root, 'nameless.zip');
    await buildCacheZip({ repoPath: root, owner: 'a', repository: 'b', ref: 'main', out: zip, lockset: false });
    const index = JSON.parse(readEntry(zip, '.immediately.run/artifacts/index.json'));
    // The base emission is untouched; no variant anywhere.
    assert.ok('/src/App.tsx' in index.files);
    for (const [k, v] of Object.entries(index.files)) {
      assert.equal(v.library, undefined, `${k} carries no variant`);
    }
    assert.throws(() => readEntry(zip, '.immediately.run/artifacts/transpiled-lib/src/App.tsx.js'));
    // And the reason is said out loud.
    assert.ok(
      warns.some((w) => w.includes('libraryArtifacts is true') && w.includes('no usable "name"')),
      `expected the nameless-flag warning (got: ${JSON.stringify(warns)})`,
    );
  } finally {
    console.warn = origWarn;
    rmSync(root, { recursive: true, force: true });
  }
});

test('a variant-ONLY transform failure keeps the base and skips just the variant (real `using` input)', async () => {
  // Round 2 of the gate found the real-input route round 1 wrongly declared
  // unreachable: the /app refresh chain carries
  // @babel/plugin-transform-explicit-resource-management and the plain
  // /node_modules chain does NOT — so a `using` declaration compiles at /app
  // (base artifact emits) and FAILS at the mounted shape (variant skipped alone).
  const USING_TSX = `export function Res() {
  using handle = { [Symbol.dispose]() {} };
  return null;
}
`;
  const root = makeRepo({ 'src/Res.tsx': USING_TSX, 'package.json': FLAG_PKG });
  try {
    const emission = await emitArtifacts(root, treeEntries(root), {
      libraryArtifacts: { rootName: '@scope/lib' },
    });
    // The base is untouched in every way…
    const entry = emission.index.files['/src/Res.tsx'];
    assert.ok(entry, 'the base entry survives');
    assert.ok(emission.files.has('transpiled/src/Res.tsx.js'), 'the base artifact file survives');
    const baseExpected = await transformFile({ path: '/app/src/Res.tsx', code: USING_TSX });
    assert.ok(!('error' in baseExpected), 'sanity: the /app compile succeeds (the fixture reaches the branch)');
    assert.equal(emission.files.get('transpiled/src/Res.tsx.js'), baseExpected.code);
    // …and the variant is skipped ALONE: no entry field, no file, no file-skip.
    assert.equal(entry.library, undefined, 'no variant on the entry');
    assert.ok(!emission.files.has('transpiled-lib/src/Res.tsx.js'), 'no variant file');
    assert.equal(emission.libraryVariantSkipped, 1);
    assert.equal(emission.libraryVariantCount, 0);
    assert.deepEqual(emission.skipped, [], 'a variant skip is not a file skip');

    // …and the summary says the variants were attempted and skipped — NOT the
    // non-opted repo's shape (round 2: a count-0 fragment folded the skip count
    // away, printing "1 files, …" like a repo without the flag).
    const zip = join(root, 'using.zip');
    const built = await buildCacheZip({
      repoPath: root,
      owner: 'a',
      repository: 'b',
      ref: 'main',
      out: zip,
      lockset: false,
    });
    assert.match(built.artifactsSummary, /\+ 0 library variant\(s\) \(1 variant skip\(s\)\)/);
    assert.match(built.artifactsSummary, /^1 files /);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
