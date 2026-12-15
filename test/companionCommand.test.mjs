// `immediately.run companion <module>` and the listener plumbing it shares with
// `dev` and `git-serve` (src/localServer.ts). The command is driven as a user
// runs it: a real process, a module on disk, the printed link and the module's
// test host standing in for the browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectTestHost } from '@immediately-run/cli/companion';
import { resolveCompanionStage } from '../dist/commands/companion.js';
import { listenTracked, readCappedBody } from '../dist/localServer.js';

const here = dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = join(here, '..', 'dist', 'cli.js');
const commit = 'c'.repeat(40);

// The refusal class is copied out of the package, as another installed copy
// of the CLI would be: the running command must still recognise it.
const writeModule = (dir) => {
  copyFileSync(join(here, '..', 'dist', 'companion', 'refusal.js'), join(dir, 'other-copy-refusal.js'));
  const file = join(dir, 'service.mjs');
  writeFileSync(
    file,
    `import { CompanionRefusal } from './other-copy-refusal.js';
const object = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
export const descriptor = { schemaVersion: 1, methods: [
  { method: 'demo.echo', title: 'Echo', description: 'Echo the text.',
    paramsSchema: object({ text: { type: 'string' } }), resultSchema: object({ text: { type: 'string' } }) },
  { method: 'demo.busy', title: 'Busy', description: 'Always refuses.', paramsSchema: object({}), resultSchema: object({}) },
] };
export const handlers = {
  'demo.echo': ({ text }) => ({ text }),
  'demo.busy': () => { throw new CompanionRefusal('conflict', 'Try again later'); },
};
`,
  );
  return file;
};

const firstLine = (stream) =>
  new Promise((resolve, reject) => {
    let out = '';
    stream.on('data', (chunk) => {
      out += chunk;
      const nl = out.indexOf('\n');
      if (nl !== -1) resolve(out.slice(0, nl));
    });
    setTimeout(() => reject(new Error('no line on stdout within 8s')), 8000);
  });

test('companion serves a module: the link connects, handlers answer, disconnect ends the process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir-companion-'));
  const proc = spawn(
    process.execPath,
    [CLI_ENTRY, 'companion', writeModule(dir), '--repo', 'example/app', '--commit', commit, '--bundle', '/tools/', '--json'],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stderr = '';
  proc.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
  try {
    const { url, origin } = JSON.parse(await firstLine(proc.stdout));
    assert.ok(url.startsWith(`https://immediately.run/present/github/example/app/${commit}/bundle/tools/#ir-companion=`));
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const host = await connectTestHost(url);
    assert.deepEqual(host.descriptor.methods.map(({ method }) => method), ['demo.echo', 'demo.busy']);
    assert.equal((await host.attach()).ok, true);
    assert.deepEqual(await host.invoke('demo.echo', { text: 'hi' }), { ok: true, data: { text: 'hi' } });
    const refused = await host.invoke('demo.busy', {});
    assert.deepEqual([refused.code, refused.message], ['conflict', 'Try again later']);
    assert.equal((await host.disconnect()).ok, true);
    assert.equal(await exited, 0);
    assert.match(stderr, /Companion connection ended/);
  } finally {
    proc.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('companion stops on SIGTERM, and refuses a module without both exports', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir-companion-'));
  try {
    const proc = spawn(process.execPath, [CLI_ENTRY, 'companion', writeModule(dir), '--repo', 'example/app', '--commit', commit, '--json'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await firstLine(proc.stdout);
    const exited = new Promise((resolve) => proc.on('exit', (code) => resolve(code)));
    proc.kill('SIGTERM');
    assert.equal(await exited, 0);

    writeFileSync(join(dir, 'empty.mjs'), 'export const descriptor = { schemaVersion: 1, methods: [] };\n');
    assert.throws(
      () => execFileSync(process.execPath, [CLI_ENTRY, 'companion', join(dir, 'empty.mjs'), '--repo', 'a/b', '--commit', commit], { stdio: 'pipe' }),
      (error) => /must export descriptor and handlers/.test(String(error.stderr)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the app is pinned from the checkout unless flags say otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir-companion-app-'));
  try {
    const g = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' }).toString().trim();
    g('init', '-q');
    g('remote', 'add', 'origin', 'git@github.com:Example/My-App.git');
    writeFileSync(join(dir, 'a.txt'), 'a');
    g('add', '.');
    g('-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-qm', 'a');
    const head = g('rev-parse', 'HEAD');
    assert.deepEqual(resolveCompanionStage({}, dir), { repository: 'example/my-app', commit: head, bundlePath: '/', unpushed: true });
    assert.deepEqual(resolveCompanionStage({ repo: 'other/app', commit, bundle: '/x/' }, dir), {
      repository: 'other/app', commit, bundlePath: '/x/', unpushed: false,
    });
    assert.throws(() => resolveCompanionStage({ commit: 'abc' }, dir), /full 40-character commit/);
    assert.throws(() => resolveCompanionStage({}, tmpdir()), /Pass --repo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared listener: bodies are capped, and close ends held connections', async () => {
  const server = createServer(async (req, res) => {
    const body = await readCappedBody(req, 8);
    if (body.ok) res.writeHead(200).end(body.value);
    else if (body.status === 413 && !req.destroyed) res.writeHead(413).end();
  });
  const listening = await listenTracked(server, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${listening.port}`;
  assert.equal(await (await fetch(base, { method: 'POST', body: '12345678' })).text(), '12345678');
  assert.equal((await fetch(base, { method: 'POST', body: '123456789' })).status, 413);
  // A held keep-alive connection must not keep close() waiting.
  const held = await fetch(base, { method: 'POST', body: 'x', keepalive: true });
  await held.text();
  await listening.close();
  await assert.rejects(fetch(base));
});

