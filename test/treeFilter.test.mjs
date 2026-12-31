// What `dev` hides (LOCAL_DEVELOPMENT_SPEC §6.3, D-LD-3, D-LD-5; IR-143 step 1),
// asked through the real server: `/tree` and `/blob` must agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { startDevServer } from '../dist/devServer.js';
import { leftoverTlsKeys } from '../dist/devState.js';
import { createTreeFilter, ignoredRootProblem, isHiddenByName } from '../dist/treeFilter.js';

const CLI_ENTRY = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const TOKEN = 'tree-filter-token';
const SECRET = 'SECRET=hunter2';

const tempDir = (t, name) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `ir-${name}-`)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (root, files) => {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
};
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
const repo = (dir) => git(dir, 'init', '-q');
/** Sets environment variables for one test. */
const setEnv = (t, values) => {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
    process.env[name] = value;
  }
};

/** A project with every kind of hidden file and a link to each. */
const linkedProject = (t, { withGit = true } = {}) => {
  const outside = tempDir(t, 'outside');
  put(outside, { 'secret.txt': SECRET });
  const root = tempDir(t, 'project');
  if (withGit) repo(root);
  else put(root, { '.git-less': '' });
  put(root, {
    '.gitignore': '.env\nprivate/\n',
    '.env': SECRET,
    'private/.env': SECRET,
    'src/App.tsx': 'app',
    'nested/.git/config': SECRET,
    'node_modules/dep/index.js': SECRET,
  });
  symlinkSync(join(outside, 'secret.txt'), join(root, 'to-outside'));
  symlinkSync('../../../../../../../../../etc/hostname', join(root, 'to-etc'));
  symlinkSync('nested/.git/config', join(root, 'to-nested-git'));
  symlinkSync('node_modules/dep/index.js', join(root, 'to-dep'));
  symlinkSync('src/App.tsx', join(root, 'to-app'));
  symlinkSync('to-app', join(root, 'to-to-app'));
  symlinkSync('gone', join(root, 'to-gone'));
  symlinkSync('loop', join(root, 'loop'));
  if (withGit) {
    symlinkSync('.env', join(root, 'to-env'));
    symlinkSync('to-env', join(root, 'to-to-env'));
    symlinkSync('.git/config', join(root, 'to-git'));
  }
  return root;
};

const serve = async (t, root, logs = []) => {
  const original = console.error;
  console.error = (line) => logs.push(String(line));
  t.after(() => (console.error = original));
  const handle = await startDevServer({
    root,
    origin: 'https://immediately.run',
    token: TOKEN,
    port: 0,
  });
  t.after(() => handle.close());
  const get = (path, signal) =>
    fetch(`http://127.0.0.1:${handle.port}${path}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal,
    });
  return {
    logs,
    get,
    blob: async (path) => {
      const res = await get(`/blob?path=${encodeURIComponent(path)}`);
      return { status: res.status, body: await res.text() };
    },
    tree: async () => {
      const res = await get('/tree');
      return { status: res.status, paths: ((await res.json()).files ?? []).map((f) => f.path) };
    },
    meta: async () => (await get('/meta')).json(),
  };
};

test('isHiddenByName hides .git and node_modules at any depth and in any case', () => {
  for (const rel of ['.git', '.git/config', 'a/.git/config', '.GIT/config', 'a/Node_Modules/x', 'a/.git']) {
    assert.equal(isHiddenByName(rel), true, rel);
  }
  for (const rel of ['.gitignore', '.github/ci.yml', 'src/git/x.ts', 'my.git/x', 'node_modules2/x']) {
    assert.equal(isHiddenByName(rel), false, rel);
  }
});

const HIDDEN_LINKS = ['/to-outside', '/to-etc', '/to-nested-git', '/to-dep', '/to-gone', '/loop'];
const GIT_LINKS = ['/to-env', '/to-to-env', '/to-git'];

for (const through of ['its own path', 'a link to the checkout']) {
  test(`a link to a hidden or outside file is 404 and unlisted; served through ${through}`, async (t) => {
    const project = linkedProject(t);
    let root = project;
    if (through !== 'its own path') {
      root = join(tempDir(t, 'link'), 'checkout');
      symlinkSync(project, root);
    }
    const dev = await serve(t, root);
    const { paths } = await dev.tree();
    for (const path of [...HIDDEN_LINKS, ...GIT_LINKS]) {
      const { status, body } = await dev.blob(path);
      assert.equal(status, 404, path);
      assert.deepEqual(JSON.parse(body), { error: 'not found' }, 'the same answer as a missing file');
      assert.ok(!paths.includes(path), `${path} is not listed`);
    }
    for (const path of ['/src/App.tsx', '/to-app', '/to-to-app']) {
      assert.deepEqual(await dev.blob(path), { status: 200, body: 'app' }, path);
      assert.ok(paths.includes(path), `${path} is listed`);
    }
  });
}

test('without git, links are still judged by where they lead', async (t) => {
  const dev = await serve(t, linkedProject(t, { withGit: false }));
  const { paths } = await dev.tree();
  for (const path of HIDDEN_LINKS) {
    assert.equal((await dev.blob(path)).status, 404, path);
    assert.ok(!paths.includes(path), `${path} is not listed`);
  }
  assert.equal((await dev.blob('/to-app')).status, 200);
  assert.ok(paths.includes('/to-app'));
});

test('a .git inside the project is hidden, in any letter case', async (t) => {
  const root = tempDir(t, 'case');
  repo(root);
  put(root, { 'nested/.git/config': SECRET, 'a.ts': 'a' });
  // On a disk that keeps letter case this is a second folder; elsewhere it is `.git`.
  put(root, { '.GIT/config': SECRET });
  symlinkSync('.GIT/config', join(root, 'to-upper'));
  const dev = await serve(t, root);
  for (const path of ['/nested/.git/config', '/.GIT/config', '/.git/config', '/to-upper']) {
    assert.equal((await dev.blob(path)).status, 404, path);
  }
  assert.deepEqual((await dev.tree()).paths, ['/a.ts']);
});

test('on a disk that ignores letter case, the stored name decides', async (t) => {
  const root = tempDir(t, 'nocase');
  put(root, { probe: '' });
  if (!existsSync(join(root, 'PROBE'))) {
    t.skip('this disk keeps letter case');
    return;
  }
  repo(root);
  put(root, { '.gitignore': '.env\n', '.env': SECRET });
  const dev = await serve(t, root);
  assert.equal((await dev.blob('/.ENV')).status, 404);
});

test('a path git cannot judge is 503, and each distinct error is logged once', async (t) => {
  const root = linkedProject(t);
  symlinkSync('private', join(root, 'linkdir'));
  const sub = tempDir(t, 'sub');
  repo(sub);
  put(sub, { 'a.ts': 'a' });
  git(sub, 'add', '.');
  git(sub, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x');
  git(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sub, 'module');
  put(root, { 'module/.env': SECRET });

  const dev = await serve(t, root);
  for (const path of ['/linkdir/.env', '/linkdir/.env', '/linkdir/no-such-file', '/module/.env', '/']) {
    const { status, body } = await dev.blob(path);
    assert.equal(status, 503, path);
    assert.ok(!body.includes('hunter2'));
  }
  const about = (needle) => dev.logs.filter((line) => line.includes(needle)).length;
  assert.equal(about('linkdir/.env'), 1, 'the repeated error is logged once');
  assert.equal(about('module'), 1, 'a later, different error is still logged');
  const { paths } = await dev.tree();
  assert.ok(!paths.some((p) => p.startsWith('/linkdir') || p.startsWith('/module')));
});

test('a git that fails means 503 for every file, never 200', async (t) => {
  const root = linkedProject(t);
  const dev = await serve(t, root);
  assert.equal((await dev.blob('/src/App.tsx')).status, 200);
  writeFileSync(join(root, '.git', 'config'), 'not a config [');
  for (const path of ['/.env', '/src/App.tsx', '/no-such-file']) {
    assert.equal((await dev.blob(path)).status, 503, path);
  }
  assert.equal((await dev.tree()).status, 503);
});

test('a missing git binary means 503, not an unfiltered tree', async (t) => {
  const root = linkedProject(t);
  const path = process.env.PATH;
  t.after(() => (process.env.PATH = path));
  const dev = await serve(t, root);
  process.env.PATH = tempDir(t, 'nopath');
  assert.equal((await dev.blob('/.env')).status, 503);
  assert.equal((await dev.tree()).status, 503);
});

test('a git that cannot start is 503 too, though it exits with 1', async (t) => {
  const root = linkedProject(t);
  const logs = [];
  const dev = await serve(t, root, logs);
  const bin = tempDir(t, 'xcrun');
  // What /usr/bin/git does on a Mac without its developer tools.
  put(bin, { git: '#!/bin/sh\necho "xcrun: error: invalid active developer path" >&2\nexit 1\n' });
  chmodSync(join(bin, 'git'), 0o755);
  setEnv(t, { PATH: `${bin}:${process.env.PATH}` });
  for (const path of ['/.env', '/to-env', '/src/App.tsx']) {
    const { status, body } = await dev.blob(path);
    assert.equal(status, 503, path);
    assert.ok(!body.includes('hunter2'));
  }
  assert.equal((await dev.tree()).status, 503);
  assert.equal(logs.filter((line) => line.includes('invalid active developer path')).length, 1);
});

test('a .gitignore git does not read is 503, not an unfiltered file', async (t) => {
  const root = tempDir(t, 'linked-ignore');
  repo(root);
  put(root, { 'shared/ignore': '.env\n', '.env': SECRET });
  symlinkSync('shared/ignore', join(root, '.gitignore')); // git refuses to follow it, and says so
  const dev = await serve(t, root);
  assert.equal((await dev.blob('/.env')).status, 503);
  assert.deepEqual(await dev.tree(), { status: 503, paths: [] });
  // The probe can match an ignore rule and still warn on stderr with exit 0.
  put(root, { '.git/info/exclude': '.gitignore\n' });
  assert.deepEqual(await dev.tree(), { status: 503, paths: [] });
});

test('a nested .gitignore git does not read is 503, not an unfiltered listing', async (t) => {
  const root = tempDir(t, 'nested-ignore');
  repo(root);
  put(root, { 'ignore-rules': 'draft\n', 'sub/draft': SECRET, 'a.ts': 'a' });
  const ignore = join(root, 'sub/.gitignore');
  symlinkSync('../ignore-rules', ignore);
  const dev = await serve(t, root);
  assert.equal((await dev.blob('/sub/draft')).status, 503);
  assert.deepEqual(await dev.tree(), { status: 503, paths: [] });

  rmSync(ignore);
  writeFileSync(ignore, 'draft\n');
  assert.equal((await dev.blob('/sub/draft')).status, 404);
  assert.deepEqual(await dev.tree(), { status: 200, paths: ['/a.ts', '/ignore-rules', '/sub/.gitignore'] });
});

test('an unrelated git directory-scan warning does not prevent listing', async (t) => {
  const root = tempDir(t, 'git-unreadable-directory');
  repo(root);
  put(root, { 'unreadable/file': SECRET, 'a.ts': 'a' });
  const unreadable = join(root, 'unreadable');
  chmodSync(unreadable, 0o000);
  try {
    const scan = spawnSync('git', ['-C', root, 'ls-files', '-co', '--exclude-standard'], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' },
    });
    assert.equal(scan.status, 0, scan.stderr);
    if (!scan.stderr && scan.stdout.includes('unreadable/file')) return t.skip('directory is still readable');
    assert.match(scan.stderr, /could not open directory 'unreadable\/'/);
    const dev = await serve(t, root);
    assert.deepEqual(await dev.tree(), { status: 200, paths: ['/a.ts'] });
  } finally {
    chmodSync(unreadable, 0o700);
  }
});

test('a broken fsmonitor hook does not affect what dev serves', async (t) => {
  const root = tempDir(t, 'fsmonitor');
  repo(root);
  put(root, { '.gitignore': '*\n!a.ts\n', '.env': SECRET, 'a.ts': 'a' });
  const dev = await serve(t, root);
  const expected = { status: 200, paths: ['/a.ts'] };
  assert.deepEqual(await dev.tree(), expected);
  git(root, 'config', 'core.fsmonitor', join(root, 'missing-hook'));
  assert.deepEqual(await dev.blob('/a.ts'), { status: 200, body: 'a' });
  assert.equal((await dev.blob('/.env')).status, 404);
  assert.deepEqual(await dev.tree(), expected);
  assert.deepEqual(dev.logs, []);
});

test('git Trace2 targets in global config do not affect what dev serves', async (t) => {
  const root = tempDir(t, 'trace2');
  repo(root);
  put(root, { '.gitignore': '*\n!a.ts\n', '.env': SECRET, 'a.ts': 'a' });
  const home = tempDir(t, 'trace2-global');
  setEnv(t, { GIT_CONFIG_GLOBAL: join(home, 'config') });
  const dev = await serve(t, root);
  for (const target of ['normalTarget', 'perfTarget', 'eventTarget']) {
    await t.test(target, async () => {
      put(home, { config: `[trace2]\n${target} = 2\n` });
      assert.equal((await dev.blob('/a.ts')).status, 200);
      assert.equal((await dev.blob('/.env')).status, 404);
      assert.deepEqual(await dev.tree(), { status: 200, paths: ['/a.ts'] });
    });
  }
  assert.deepEqual(dev.logs, []);
});

test('no inherited variable changes what git answers', async (t) => {
  const root = tempDir(t, 'env-all');
  repo(root);
  put(root, { '.gitignore': '.env\n', '.env': SECRET, 'a.ts': 'a' });
  const elsewhere = tempDir(t, 'env-elsewhere');
  const dev = await serve(t, root);
  const values = {
    GIT_DIR: elsewhere,
    GIT_WORK_TREE: elsewhere,
    GIT_COMMON_DIR: elsewhere,
    GIT_LITERAL_PATHSPECS: '1',
    GIT_GLOB_PATHSPECS: '1',
    GIT_NOGLOB_PATHSPECS: '1',
    GIT_ICASE_PATHSPECS: '1',
    GIT_TRACE: '1',
    GIT_TRACE_SETUP: '1',
  };
  for (const [name, value] of Object.entries(values)) {
    await t.test(name, async (t) => {
      setEnv(t, { [name]: value });
      assert.equal((await dev.blob('/.env')).status, 404);
      assert.equal((await dev.blob('/a.ts')).status, 200);
      assert.deepEqual((await dev.tree()).paths, ['/.gitignore', '/a.ts']);
    });
  }
});

test('a git init during the session counts, and a .git that goes away does not', async (t) => {
  const root = tempDir(t, 'late-init');
  put(root, { '.gitignore': '.env\n', '.env': SECRET, 'a.ts': 'a' });
  const dev = await serve(t, root);
  assert.equal((await dev.blob('/.env')).status, 200, 'without git nothing is ignored');
  repo(root);
  assert.equal((await dev.blob('/.env')).status, 404);
  assert.deepEqual((await dev.tree()).paths, ['/.gitignore', '/a.ts']);
  renameSync(join(root, '.git'), join(tempDir(t, 'moved'), 'git'));
  assert.equal((await dev.blob('/.env')).status, 503);
  assert.equal((await dev.tree()).status, 503);
});

/** Runs `body` while the given `node:fs` functions are replaced, in the CLI too. */
const withFs = async (replaced, body) => {
  const before = Object.fromEntries(Object.keys(replaced).map((name) => [name, fs[name]]));
  Object.assign(fs, replaced);
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    Object.assign(fs, before);
    syncBuiltinESMExports();
  }
};

test('watch errors are logged once each, and a later change reaches the open stream', async (t) => {
  const root = tempDir(t, 'watch-error');
  put(root, { 'a.ts': 'a', 'child/b.ts': 'b', 'other/c.ts': 'c' });
  const dev = await serve(t, root);
  const { watch } = fs;
  const watchers = new Map();
  await withFs({ watch: (dir, ...args) => {
    const watcher = watch(dir, ...args);
    watchers.set(dir, watcher);
    return watcher;
  } }, async () => {
    const res = await dev.get('/watch');
    assert.equal(res.status, 200);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      const disappeared = new Error('ENOENT: directory disappeared');
      const child = watchers.get(process.platform === 'linux' ? join(root, 'child') : root);
      const other = watchers.get(process.platform === 'linux' ? join(root, 'other') : root);
      child.emit('error', disappeared);
      other.emit('error', disappeared);
      other.emit('error', new Error('EACCES: directory unreadable'));
      assert.equal(dev.logs.filter((line) => line.includes('ENOENT')).length, 1);
      assert.equal(dev.logs.filter((line) => line.includes('EACCES')).length, 1);

      put(root, { 'a.ts': 'changed after the errors' });
      const change = async () => {
        let body = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return null;
          body += value;
          const event = body.match(/data: (.*)\n\n/);
          if (event) return JSON.parse(event[1]);
        }
      };
      const timeout = AbortSignal.timeout(5000);
      timeout.addEventListener('abort', () => void reader.cancel(), { once: true });
      assert.equal((await change())?.path, '/a.ts');
    } finally {
      await reader.cancel();
    }
  });
});

const waitForWatchPaths = async (reader, ...paths) => {
  const pending = new Set(paths);
  let buffer = '';
  while (pending.size) {
    const { value, done } = await reader.read();
    if (done) assert.fail(`/watch ended before delivering ${[...pending].join(', ')}`);
    buffer += value;
    const events = buffer.split('\n\n');
    buffer = events.pop();
    for (const event of events) {
      if (event.startsWith('data: ')) pending.delete(JSON.parse(event.slice(6)).path);
    }
  }
};

test('Linux /watch recovers from a real root replacement on the same connection', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const parent = tempDir(t, 'watch-root-replacement');
  const root = join(parent, 'project');
  put(root, { 'old.ts': 'old' });
  const dev = await serve(t, root);
  const res = await dev.get('/watch', AbortSignal.timeout(5000));
  assert.equal(res.status, 200);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    renameSync(root, join(parent, 'moved'));
    mkdirSync(root);
    // Even an empty replacement needs to trigger an index refresh for deletions.
    await waitForWatchPaths(reader, '/');
    put(root, { 'replacement.ts': 'written under the new inode' });
    await waitForWatchPaths(reader, '/replacement.ts');
  } finally {
    await reader.cancel();
  }
});

test('Linux /watch delivers edits made during and after a root retry on the same connection', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const root = tempDir(t, 'watch-root-error');
  const dependency = tempDir(t, 'watch-submodule-source');
  repo(dependency);
  put(dependency, { 'index.ts': 'dependency' });
  git(dependency, 'add', 'index.ts');
  git(dependency, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'dependency');
  repo(root);
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', dependency, 'vendor/sub');
  put(root, { 'existing.ts': 'before' });
  const dev = await serve(t, root);
  const { watch } = fs;
  let rootWatcher;
  let failNext = false;
  const signal = AbortSignal.timeout(5000);
  await withFs({ watch: (dir, ...args) => {
    if (dir !== root) return watch(dir, ...args);
    if (failNext) {
      failNext = false;
      throw new Error('injected root watch setup failure');
    }
    rootWatcher = watch(dir, ...args);
    return rootWatcher;
  } }, async () => {
    const res = await dev.get('/watch', signal);
    assert.equal(res.status, 200);
    const original = rootWatcher;
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    try {
      failNext = true;
      original.emit('error', new Error('injected root watch error'));
      assert.equal(rootWatcher, original);
      assert.ok(dev.logs.some((line) => line.includes('injected root watch setup failure')));
      put(root, { 'during-retry.ts': 'added', 'existing.ts': 'edited' });
      while (rootWatcher === original) await delay(10, undefined, { signal });
      put(root, { 'after.ts': 'changed after the root was rearmed' });
      await waitForWatchPaths(reader, '/during-retry.ts', '/existing.ts', '/after.ts');
    } finally {
      await reader.cancel();
    }
  });
});

test('watch logs each new error once, including after 50 distinct errors', async (t) => {
  const root = tempDir(t, 'watch-many-errors');
  const dev = await serve(t, root);
  const { watch } = fs;
  let watcher;
  await withFs({ watch: (dir, ...args) => (watcher = watch(dir, ...args)) }, async () => {
    const res = await dev.get('/watch');
    assert.equal(res.status, 200);
    const original = watcher;
    try {
      for (let i = 0; i < 60; i++) original.emit('error', new Error(`path ${i}`));
      original.emit('error', new Error('path 0'));
      original.emit('error', new Error('path 59'));
      assert.deepEqual(dev.logs, Array.from({ length: 60 }, (_, i) => `Could not watch a project path: path ${i}`));
    } finally {
      await res.body.cancel();
    }
  });
});

test('Linux /watch survives a real child-watch permission error on the same connection', {
  skip: process.platform !== 'linux' || process.getuid?.() === 0,
}, async (t) => {
  const root = tempDir(t, 'watch-real-error');
  put(root, { 'a.ts': 'a' });
  const logs = [];
  const dev = await serve(t, root, logs);
  const signal = AbortSignal.timeout(5000);
  const res = await dev.get('/watch', signal);
  assert.equal(res.status, 200);

  const unreadable = join(root, 'unreadable');
  mkdirSync(unreadable, { mode: 0o000 });
  try {
    // Wait until the child watch really failed before making the later edit.
    while (!logs.some((line) => /EACCES.*unreadable/.test(line))) await delay(10, undefined, { signal });
    mkdirSync(join(root, 'added'));
    put(root, { 'added/new.ts': 'new' });
    let buffer = '';
    let sawNew = false;
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const events = buffer.split('\n\n');
      buffer = events.pop();
      for (const event of events) {
        if (!event.startsWith('data: ')) continue;
        const { path, eventType } = JSON.parse(event.slice(6));
        if (path !== '/added/new.ts') continue;
        if (!sawNew) {
          sawNew = true;
          put(root, { 'added/new.ts': 'edited after its directory was watched' });
        } else if (eventType === 'change') {
          return;
        }
      }
    }
    assert.fail('/watch ended without delivering the later edit');
  } finally {
    chmodSync(unreadable, 0o700);
  }
});

test('without git, a folder that cannot be read is left out, and dev starts', async (t) => {
  const root = tempDir(t, 'unreadable');
  put(root, { 'a.ts': 'a', 'data/db': 'x', 'mac.ts.net.key': SECRET });
  const dev = await serve(t, root);
  const { readdirSync } = fs;
  // Not `chmod`: root, which some containers run as, reads the folder all the same.
  const deny = (dir, ...rest) => {
    if (dir === join(root, 'data')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return readdirSync(dir, ...rest);
  };
  await withFs({ readdirSync: deny }, async () => {
    assert.deepEqual(leftoverTlsKeys(root), ['mac.ts.net.key']);
    assert.deepEqual((await dev.tree()).paths, ['/a.ts', '/mac.ts.net.key']);
  });
});

test('a search for keys that fails does not stop dev', async (t) => {
  const root = tempDir(t, 'no-search');
  const fail = () => {
    throw new Error('EIO');
  };
  assert.equal(await withFs({ readdirSync: fail }, () => leftoverTlsKeys(root)), null);
});

test('dev warns once when git cannot search for leftover TLS keys', (t) => {
  const root = tempDir(t, 'failed-key-search');
  repo(root);
  put(root, { '.git/config': 'not a config [' });
  // A bad port stops the CLI after startup checks without waiting for a signal.
  const run = spawnSync(process.execPath, [CLI_ENTRY, 'dev', root, '--port', 'none'], { encoding: 'utf8' });
  assert.match(run.stderr, /Invalid --port/);
  assert.equal(run.stderr.match(/Could not search for leftover TLS keys/g)?.length, 1);
});

/** A disk under `root` that takes two spellings of a name for one file, as a Mac's does.
 *  Only what the filter asks of it is played. */
const ignoringLetterCase = (root) => {
  const { lstatSync, statSync, realpathSync } = fs;
  const { native } = realpathSync;
  const spelled = (file) => {
    if (!String(file).startsWith(`${root}/`)) return file;
    let dir = root;
    for (const part of file.slice(root.length + 1).split('/')) {
      const names = existsSync(dir) ? readdirSync(dir) : [];
      dir = join(dir, names.find((name) => name.toLowerCase() === part.toLowerCase()) ?? part);
    }
    return dir;
  };
  return {
    lstatSync: (file) => lstatSync(spelled(file)),
    statSync: (file) => statSync(spelled(file)),
    realpathSync: Object.assign((file) => realpathSync(file), { native: (file) => native(spelled(file)) }),
  };
};

test('a folder renamed only in its letter case stays listed, with the links to it', async (t) => {
  const root = tempDir(t, 'recase');
  repo(root);
  put(root, { 'Src/deep/a.ts': 'a', '.gitignore': 'b.ts\n' });
  git(root, 'config', 'core.ignorecase', 'true');
  git(root, 'add', '.');
  renameSync(join(root, 'Src'), join(root, 'src'));
  put(root, { 'src/deep/b.ts': SECRET });
  symlinkSync('src/deep/a.ts', join(root, 'to-a'));
  symlinkSync('src/deep/b.ts', join(root, 'to-b'));
  const paths = await withFs(ignoringLetterCase(root), () =>
    createTreeFilter(root).list(100).map((f) => f.path),
  );
  assert.deepEqual(paths, ['/.gitignore', '/Src/deep/a.ts', '/to-a']);
});

test('a link that differs from a hidden file only in letter case is not listed', async (t) => {
  const root = tempDir(t, 'case-link');
  repo(root);
  put(root, { '.gitignore': '.env\n', '.env': SECRET });
  if (existsSync(join(root, '.ENV'))) return t.skip('this disk ignores letter case');
  symlinkSync('.env', join(root, '.ENV'));
  const dev = await serve(t, root);
  assert.deepEqual((await dev.tree()).paths, ['/.gitignore']);
  assert.equal((await dev.blob('/.ENV')).status, 404);
});

test('the filter does not follow an inherited GIT_DIR, and keeps a global excludes file', async (t) => {
  const root = tempDir(t, 'env');
  repo(root);
  put(root, { '.gitignore': '.env\n', '.env': SECRET, 'mine.local': SECRET, 'a.ts': 'a' });
  const other = tempDir(t, 'other');
  repo(other);
  const home = tempDir(t, 'globals');
  put(home, { config: `[core]\n\texcludesFile = ${join(home, 'ignore')}\n`, ignore: '*.local\n' });
  const before = { dir: process.env.GIT_DIR, global: process.env.GIT_CONFIG_GLOBAL };
  t.after(() => {
    for (const [name, value] of [['GIT_DIR', before.dir], ['GIT_CONFIG_GLOBAL', before.global]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.GIT_DIR = join(other, '.git');
  process.env.GIT_CONFIG_GLOBAL = join(home, 'config');
  const dev = await serve(t, root);
  assert.equal((await dev.blob('/.env')).status, 404);
  assert.equal((await dev.blob('/mine.local')).status, 404);
  assert.deepEqual((await dev.tree()).paths, ['/.gitignore', '/a.ts']);
});

test('a folder inside a repository obeys the repository', async (t) => {
  const mono = tempDir(t, 'mono');
  repo(mono);
  put(mono, {
    '.gitignore': '.env\ndist/\n',
    'packages/app/.env': SECRET,
    'packages/app/a.ts': 'a',
    'packages/app/dist/out.js': SECRET,
    'packages/other/b.ts': 'b',
  });
  symlinkSync('../other/b.ts', join(mono, 'packages/app/to-sibling'));
  const app = join(mono, 'packages/app');
  const dev = await serve(t, app);
  assert.equal((await dev.blob('/.env')).status, 404);
  assert.equal((await dev.blob('/dist/out.js')).status, 404);
  assert.equal((await dev.blob('/to-sibling')).status, 404, 'outside the served folder');
  assert.deepEqual((await dev.tree()).paths, ['/a.ts']);
  // A repository git refuses to open is not the same as no repository.
  writeFileSync(join(mono, '.git', 'config'), 'not a config [');
  assert.equal((await dev.blob('/.env')).status, 503);
});

test('a tracked file whose folder became a link is not listed', async (t) => {
  const root = tempDir(t, 'swap');
  const outside = tempDir(t, 'swap-out');
  put(outside, { 'a.ts': SECRET });
  repo(root);
  put(root, { 'lib/a.ts': 'a', 'b.ts': 'b' });
  git(root, 'add', '.');
  rmSync(join(root, 'lib'), { recursive: true });
  symlinkSync(outside, join(root, 'lib'));
  const dev = await serve(t, root);
  assert.deepEqual((await dev.tree()).paths, ['/b.ts']);
  assert.notEqual((await dev.blob('/lib/a.ts')).status, 200);
});

test('a path with pathspec magic is a file name', async (t) => {
  const root = tempDir(t, 'magic');
  repo(root);
  put(root, { '.gitignore': ':(top)secret\n*.key\n', ':(top)secret': SECRET, 'a*.key': SECRET, 'b[1].ts': 'b' });
  const dev = await serve(t, root);
  assert.equal((await dev.blob('/:(top)secret')).status, 404);
  assert.equal((await dev.blob('/a*.key')).status, 404);
  assert.equal((await dev.blob('/b[1].ts')).status, 200);
});

test('announceable drops hidden and ignored names, and keeps the rest', (t) => {
  const root = linkedProject(t);
  const filter = createTreeFilter(root, () => {});
  assert.deepEqual(
    filter.announceable(['src/App.tsx', '.env', 'nested/.git/config', '.GIT/index', 'new.ts']),
    ['src/App.tsx', 'new.ts'],
  );
});

test('a watch recovery does not replay names Git cannot judge', (t) => {
  const root = linkedProject(t);
  const filter = createTreeFilter(root, () => {});
  const names = ['src/App.tsx', '.env'];
  assert.deepEqual(filter.announceable(names, true), ['src/App.tsx']);
  renameSync(join(root, '.gitignore'), join(root, 'rules'));
  symlinkSync('rules', join(root, '.gitignore'));
  assert.deepEqual(filter.announceable(names, true), []);
});

test('the errors logged in one session are bounded, and hold no control characters', (t) => {
  const root = linkedProject(t);
  symlinkSync('private', join(root, 'linkdir'));
  const lines = [];
  const filter = createTreeFilter(root, (line) => lines.push(line));
  assert.equal(filter.resolve('linkdir/\u001b[2J').kind, 'unknown');
  assert.ok(!/[\u0000-\u001f]/.test(lines[0]), JSON.stringify(lines[0]));
  for (let i = 0; i < 60; i++) filter.resolve(`linkdir/${i}`);
  assert.equal(lines.length, 50);
});

const runDevUntilExit = (root) =>
  spawnSync(process.execPath, [CLI_ENTRY, 'dev', root, '--port', '0', '--json'], {
    encoding: 'utf8',
    timeout: 5000,
  });

test('dev does not start in a folder git ignores', (t) => {
  const mono = tempDir(t, 'ignored');
  repo(mono);
  put(mono, { '.gitignore': 'packages/app/\n', 'packages/app/a.ts': 'a', 'b.ts': 'b' });
  const run = runDevUntilExit(join(mono, 'packages/app'));
  assert.notEqual(run.status, 0);
  assert.equal(run.signal, null, 'it stopped by itself');
  assert.match(run.stderr, /git ignores .*packages\/app/);
  assert.equal(run.stdout, '');
});

test('dev starts under an allow-list .gitignore and in an empty repository (IR-239)', async (t) => {
  const listed = tempDir(t, 'allow');
  repo(listed);
  put(listed, { '.gitignore': '*\n!src/\n!src/**\n', 'src/a.ts': 'a', '.env': SECRET });
  assert.equal(ignoredRootProblem(listed), null);
  const dev = await serve(t, listed);
  assert.deepEqual((await dev.tree()).paths, ['/src/a.ts']);
  assert.equal((await dev.blob('/.env')).status, 404);

  const empty = tempDir(t, 'empty');
  repo(empty);
  assert.equal(ignoredRootProblem(empty), null);
  assert.equal(ignoredRootProblem(tempDir(t, 'plain')), null);
});

test('dev names every TLS key it would serve, at any depth, and none that git ignores', (t) => {
  const files = {
    'mac.tail1.ts.net.key': SECRET,
    'packages/app/mac.tail1.ts.net.key': SECRET,
    'private/mac.tail1.ts.net.key': SECRET,
    'src/a.ts': 'a',
  };
  const both = ['mac.tail1.ts.net.key', 'packages/app/mac.tail1.ts.net.key'];
  const root = tempDir(t, 'keys');
  repo(root);
  put(root, { ...files, '.gitignore': 'private/\n' });
  assert.deepEqual(leftoverTlsKeys(root), both);

  const plain = tempDir(t, 'keys-plain');
  put(plain, files);
  assert.deepEqual(leftoverTlsKeys(plain), [...both, 'private/mac.tail1.ts.net.key']);

  // The start itself says so; the bad port ends it before it serves.
  const run = spawnSync(process.execPath, [CLI_ENTRY, 'dev', root, '--port', 'none'], { encoding: 'utf8' });
  for (const key of both) assert.ok(run.stderr.includes(`${join(root, key)} looks like a TLS key`), run.stderr);
});
