// `dev --bind tailscale` and `dev pair` (LOCAL_DEVELOPMENT_SPEC §9.1, D-LD-4;
// IR-143 step 2), driven through the built CLI. A script stands in for the
// `tailscale` binary: it answers with the recordings of a live tailnet
// (test/fixtures/tailscale-whois/), with the node's address changed to a second
// loopback address, so the server can really listen on it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';

const CLI_ENTRY = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/tailscale-whois/', import.meta.url));
const HOST = 'serving-node.example-tailnet.ts.net';
const SELF = '127.0.0.2';
const ORIGIN = 'https://immediately.run';
const MEDIATOR = 'https://immediately-run-devbridge.web.app';
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

let tmp;
let certs;

const makeCert = (dir) => {
  mkdirSync(dir, { recursive: true });
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', join(dir, `${HOST}.key`), '-out', join(dir, `${HOST}.crt`),
      '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST}`,
    ],
    { stdio: 'ignore' },
  );
};

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ir-dev-pair-')));
  certs = join(tmp, 'certs');
  makeCert(certs);
});
after(() => rmSync(tmp, { recursive: true, force: true }));

let count = 0;
/** A machine: its home, its tailnet identity, and one project. */
const machine = ({ tagged = false, peer = 'same-user.json' } = {}) => {
  const dir = join(tmp, `m${++count}`);
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  const project = join(dir, 'project');
  for (const d of [bin, home, join(project, 'src')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(project, 'src', 'App.tsx'), 'app');

  const status = JSON.parse(readFileSync(join(FIXTURES, 'status.json'), 'utf8'));
  status.Self.TailscaleIPs = [SELF];
  if (tagged) status.Self.Tags = ['tag:server'];
  const other = JSON.parse(readFileSync(join(FIXTURES, 'other-user.json'), 'utf8')).UserProfile;
  status.User[other.ID] = other;
  writeFileSync(join(bin, 'status.json'), JSON.stringify(status));
  const setPeer = (name) => copyFileSync(join(FIXTURES, name), join(bin, 'whois.json'));
  setPeer(peer);
  writeFileSync(
    join(bin, 'tailscale'),
    `#!/bin/sh
case "$1" in
  version) echo fake ;;
  status) cat '${bin}/status.json' ;;
  whois) cat '${bin}/whois.json' ;;
  cert) echo minted >> '${bin}/minted'; cp '${certs}/${HOST}.crt' "$3"; cp '${certs}/${HOST}.key' "$5" ;;
  *) exit 2 ;;
esac
`,
  );
  chmodSync(join(bin, 'tailscale'), 0o755);
  const env = { ...process.env, HOME: home, USERPROFILE: home, PATH: `${bin}:${process.env.PATH}` };
  return { dir, bin, home, project, env, setPeer, otherLogin: other.LoginName };
};

const cli = (m, args) =>
  spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: m.dir,
    env: m.env,
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/** Starts `dev --bind tailscale` in the background, with no standard input. */
const startDev = async (t, m, extra = []) => {
  const args = [CLI_ENTRY, 'dev', m.project, '--bind', 'tailscale', '--port', '0', ...extra];
  const child = spawn(process.execPath, args, { cwd: m.dir, env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (c) => (out.stdout += c));
  child.stderr.on('data', (c) => (out.stderr += c));
  const exited = new Promise((resolve) => child.on('exit', resolve));
  t.after(async () => {
    child.kill('SIGTERM');
    await exited;
  });
  const ready = extra.includes('--json') ? /\n/ : /Press Ctrl-C/;
  const deadline = Date.now() + 15_000;
  while (!ready.test(out.stdout)) {
    if (child.exitCode !== null || Date.now() > deadline) assert.fail(`dev did not start: ${out.stderr}`);
    await new Promise((r) => setTimeout(r, 20));
  }
  return out;
};
const startJson = async (t, m, extra = []) => {
  const out = await startDev(t, m, ['--json', ...extra]);
  return { out, line: JSON.parse(out.stdout) };
};

/** Its own agent, so a proxy named in the environment is not asked for 127.0.0.2. */
const directly = new https.Agent({ keepAlive: false });

/** One request from another address than the node's own. */
const request = (port, method, path, { bearer, origin = MEDIATOR, from = '127.0.0.1' } = {}) =>
  new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: SELF,
        port,
        path,
        method,
        localAddress: from,
        agent: directly,
        ca: readFileSync(join(certs, `${HOST}.crt`)),
        servername: HOST,
        headers: {
          Host: `${HOST}:${port}`,
          ...(origin ? { Origin: origin } : {}),
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
const pair = async (port, code, options = {}) => {
  const res = await request(port, 'POST', '/pair', { bearer: code, ...options });
  return { ...res, body: JSON.parse(res.body) };
};

const filesUnder = (dir) => readdirSync(dir, { recursive: true }).map(String).sort();
const pairingFile = (m) => {
  const dev = join(m.home, '.immediately-run', 'dev');
  const rel = filesUnder(dev).find((f) => f.endsWith('pairing.json'));
  return rel && join(dev, rel);
};

test('dev --bind tailscale prints an endpoint and a code, and no token anywhere', async (t) => {
  const m = machine();
  const before = filesUnder(m.project);
  const out = await startDev(t, m);
  const said = out.stdout + out.stderr;
  assert.ok(!said.includes('ir-token') && !said.includes('ir-endpoint'), said);
  assert.match(out.stdout, new RegExp(`Endpoint: https://${HOST}:\\d+\\n`));
  assert.match(out.stdout, /Pairing code: [0-9A-Z]{4}-[0-9A-Z]{4}\n/);
  assert.match(out.stdout, /immediately\.run dev URL: https:\/\/immediately\.run\/edit\/local\/project-[0-9a-f]{8}\/project\/live\n/);

  // The link names the token's place, never the token: read it by pairing.
  const port = Number(/Endpoint: .*:(\d+)/.exec(out.stdout)[1]);
  const { body } = await pair(port, /Pairing code: (\S+)/.exec(out.stdout)[1]);
  assert.ok(!said.includes(body.token));
  assert.deepEqual(filesUnder(m.project), before, 'nothing is written in the project');
});

test('--json has the code, no token field, and a link without a locator', async (t) => {
  const m = machine();
  const { line } = await startJson(t, m);
  assert.deepEqual(Object.keys(line).sort(), ['code', 'endpoint', 'port', 'url']);
  assert.match(line.code, CODE_RE);
  assert.equal(line.endpoint, `https://${HOST}:${line.port}`);
  assert.equal(new URL(line.url).hash, '');
});

test('--region and --llm-url put their directives in the link, and no locator', async (t) => {
  const m = machine();
  const { line } = await startJson(t, m, [
    '--region', 'panel.files', '--llm-url', 'http://127.0.0.1:9', '--llm-model', 'a/b',
  ]);
  const params = new URLSearchParams(new URL(line.url).hash.slice(1));
  assert.deepEqual([...params.keys()], ['ir-dev-region', 'ir-dev-source', 'ir-transport', 'ir-llm-model']);
  assert.match(params.get('ir-dev-source'), /^local\/project-[0-9a-f]{8}\/project\/live$/);
  assert.equal(params.get('ir-llm-model'), 'a/b');
});

test('the token from /pair opens /tree; the code works once', async (t) => {
  const m = machine();
  const { line } = await startJson(t, m);
  const paired = await pair(line.port, line.code);
  assert.equal(paired.status, 200);
  assert.deepEqual(Object.keys(paired.body).sort(), ['namespace', 'protocol', 'server', 'token']);
  assert.equal(paired.body.server, 'dev');
  assert.equal(paired.headers['access-control-allow-origin'], MEDIATOR);
  assert.ok(line.url.includes(`/local/${paired.body.namespace}/`), 'the namespace the link names');

  const tree = await request(line.port, 'GET', '/tree', { bearer: paired.body.token });
  assert.deepEqual(JSON.parse(tree.body).files.map((f) => f.path), ['/src/App.tsx']);

  const again = await pair(line.port, line.code);
  assert.equal(again.status, 401);
  assert.deepEqual(again.body, { server: 'dev', protocol: 1, reason: 'code' });
  assert.equal((await request(line.port, 'GET', '/tree')).status, 403, 'the other routes keep the token');
});

test('an expired code and one that failed five times are 401', async (t) => {
  const m = machine();
  const { line } = await startJson(t, m);
  const file = pairingFile(m);
  const record = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...record, expiresAt: Date.now() - 1 }));
  assert.equal((await pair(line.port, line.code)).status, 401);

  const { code } = JSON.parse(cli(m, ['dev', 'pair', m.project, '--json']).stdout);
  for (let i = 0; i < 5; i++) assert.equal((await pair(line.port, 'AAAA-AAAA')).status, 401);
  assert.equal((await pair(line.port, code)).status, 401);
  assert.equal(pairingFile(m), undefined, 'the dead code is gone, and dev minted no other');
});

test('dev pair prints a code that works and kills the old one', async (t) => {
  const m = machine();
  const { line } = await startJson(t, m);
  const link = join(m.dir, 'link');
  symlinkSync(m.project, link);
  const before = Date.now();
  // The same project by another name shares the record.
  const run = cli(m, ['dev', 'pair', link, '--json']);
  assert.equal(run.status, 0, run.stderr);
  const next = JSON.parse(run.stdout);
  assert.deepEqual(Object.keys(next), ['code', 'expiresAt']);
  assert.ok(next.expiresAt >= before + 10 * 60_000 && next.expiresAt <= Date.now() + 10 * 60_000);
  assert.equal((await pair(line.port, line.code)).status, 401, 'the first code is dead');
  assert.equal((await pair(line.port, next.code)).status, 200);

  assert.match(cli(m, ['dev', 'pair', m.project]).stdout, /^Pairing code: \S{4}-\S{4}\n/);
});

test('the record and the TLS key are private files in the home folder', async (t) => {
  const m = machine();
  const { line } = await startJson(t, m);
  const dev = join(m.home, '.immediately-run', 'dev');
  const file = pairingFile(m);
  for (const [path, mode] of [[dev, 0o700], [join(file, '..'), 0o700], [file, 0o600]]) {
    assert.equal(statSync(path).mode & 0o777, mode, path);
  }
  assert.ok(existsSync(join(dev, `${HOST}.key`)));
  assert.ok(!readFileSync(file, 'utf8').includes(line.code.replace('-', '')), 'only a hash is stored');
});

test('a stored certificate is used again until it expires', async (t) => {
  const m = machine();
  const minted = () => readFileSync(join(m.bin, 'minted'), 'utf8').trim().split('\n').length;
  await startJson(t, m);
  await startJson(t, m);
  assert.equal(minted(), 1);
  copyFileSync(
    fileURLToPath(new URL('./fixtures/expired.crt', import.meta.url)),
    join(m.home, '.immediately-run', 'dev', `${HOST}.crt`),
  );
  await startJson(t, m);
  assert.equal(minted(), 2);
});

test('a peer the gate refuses is 403 and spends no attempt', async (t) => {
  const m = machine({ peer: 'other-user.json' });
  const { line } = await startJson(t, m);
  for (let i = 0; i < 6; i++) {
    const refused = await pair(line.port, 'AAAA-AAAA');
    assert.equal(refused.status, 403);
    assert.equal(refused.body.reason, 'other-user');
  }
  const self = await pair(line.port, line.code, { from: SELF });
  assert.deepEqual([self.status, self.body.reason], [403, 'self']);
  m.setPeer('same-user.json');
  assert.equal((await pair(line.port, line.code)).status, 200, 'the code is still live');
});

test('/pair stands behind the Origin check and answers its preflight', async (t) => {
  const m = machine();
  const { line } = await startJson(t, m);
  assert.equal((await request(line.port, 'POST', '/pair', { bearer: line.code, origin: 'https://evil.example' })).status, 403);
  const preflight = await request(line.port, 'OPTIONS', '/pair');
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers['access-control-allow-methods'], /POST/);
  assert.equal((await request(line.port, 'POST', '/pair')).status, 401, 'no code');
  assert.equal((await request(line.port, 'GET', '/pair', { bearer: line.code })).status, 403);
  assert.equal((await pair(line.port, line.code)).status, 200);
});

test('--allow-login lets another user pair, and a tagged machine needs one', async (t) => {
  const m = machine({ peer: 'other-user.json', tagged: true });
  const refused = cli(m, ['dev', m.project, '--bind', 'tailscale', '--port', '0']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /tagged.*--allow-login/s);
  assert.equal(existsSync(join(m.bin, 'minted')), false);

  const { line } = await startJson(t, m, ['--allow-login', m.otherLogin]);
  assert.equal((await pair(line.port, line.code)).status, 200);
});

test('dev --bind tailscale refuses --open, and --allow-login needs the bind', () => {
  const m = machine();
  const open = cli(m, ['dev', m.project, '--bind', 'tailscale', '--open']);
  assert.equal(open.status, 1);
  assert.match(open.stderr, /run dev without --bind/);
  const login = cli(m, ['dev', m.project, '--allow-login', 'a@b.c']);
  assert.equal(login.status, 1);
  assert.match(login.stderr, /--bind tailscale only/);
});

test('dev does not start when its own folder or the TLS key is inside the project', () => {
  const m = machine();
  const atHome = cli(m, ['dev', m.home, '--bind', 'tailscale', '--port', '0']);
  assert.equal(atHome.status, 1);
  assert.match(atHome.stderr, /own folder .* is inside/);
  assert.deepEqual(readdirSync(m.home), [], 'and it wrote nothing');
  assert.equal(cli(m, ['dev', 'pair', m.home]).status, 1);

  // The folder can also be a link that leads into the project.
  const linked = machine();
  mkdirSync(join(linked.project, 'state'));
  symlinkSync(join(linked.project, 'state'), join(linked.home, '.immediately-run'));
  assert.match(cli(linked, ['dev', linked.project, '--bind', 'tailscale', '--port', '0']).stderr, /is inside/);

  const keyed = machine();
  for (const ext of ['crt', 'key']) copyFileSync(join(certs, `${HOST}.${ext}`), join(keyed.project, `tls.${ext}`));
  symlinkSync(join(keyed.project, 'tls.key'), join(keyed.dir, 'outside.key'));
  copyFileSync(join(certs, `${HOST}.crt`), join(keyed.dir, 'outside.crt'));
  for (const cert of [join(keyed.project, 'tls.crt'), join(keyed.dir, 'outside.crt')]) {
    const run = cli(keyed, ['dev', keyed.project, '--bind', 'tailscale', '--port', '0', '--cert', cert]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /TLS key .* is inside/);
  }
});

test('a plain dev names a TLS key an earlier version left in the project', () => {
  const m = machine();
  writeFileSync(join(m.project, `${HOST}.key`), 'old key');
  const run = spawnSync(process.execPath, [CLI_ENTRY, 'dev', m.project, '--port', '0', '--json'], {
    env: m.env,
    encoding: 'utf8',
    timeout: 1500,
  });
  assert.match(run.stderr, new RegExp(`${HOST}\\.key.*Delete it`));
  assert.ok(JSON.parse(run.stdout).token, 'a loopback session is unchanged');
});
