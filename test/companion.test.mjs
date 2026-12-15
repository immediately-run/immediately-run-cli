// Tests for `@immediately-run/cli/companion`, through the package's own export so
// they exercise exactly what an author imports. The listener is driven by the
// module's test host, which speaks the same authenticated wire the browser host
// does; the raw-HTTP cases check the listener's own guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import {
  COMPANION_ROUTE,
  CompanionRefusal,
  companionId,
  companionLaunchUrl,
  companionStage,
  confirmInTerminal,
  connectTestHost,
  createApprovalStore,
  createCompanion,
  makeCompanionWire,
  parseBoundedJSON,
  validateCompanionDescriptor,
} from '@immediately-run/cli/companion';

const commit = 'a'.repeat(40);
const stage = { repository: 'example/inventory', commit, bundlePath: '/admin/' };
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const descriptor = {
  schemaVersion: 1,
  methods: [
    {
      method: 'inventory.count',
      title: 'Count files',
      description: 'Count files under a folder.',
      paramsSchema: object({ folder: { type: 'string' } }),
      resultSchema: object({ files: { type: 'integer', minimum: 0 } }),
    },
    {
      method: 'inventory.delete',
      title: 'Delete a file',
      description: 'Delete one file.',
      paramsSchema: object({ path: { type: 'string' } }),
      resultSchema: object({ deleted: { type: 'boolean' } }),
    },
  ],
};

const start = async (handlers = {}, options = {}) =>
  createCompanion({
    descriptor,
    stage,
    handlers: {
      'inventory.count': async ({ folder }) => ({ files: folder.length }),
      'inventory.delete': async () => ({ deleted: true }),
      ...handlers,
    },
    ...options,
  });

test('the package exports ./companion with types', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.exports['./companion'], {
    types: './dist/companion/index.d.ts',
    import: './dist/companion/index.js',
  });
});

test('a launch link pins the stage and carries the proposal in the fragment', async () => {
  const companion = await start();
  try {
    const url = new URL(companion.launchUrl);
    assert.equal(url.origin, 'https://immediately.run');
    assert.equal(url.pathname, `/present/github/example/inventory/${commit}/bundle/admin/`);
    const proposal = JSON.parse(new URLSearchParams(url.hash.slice(1)).get('ir-companion'));
    assert.deepEqual(Object.keys(proposal), ['version', 'origin', 'launchId', 'secret']);
    assert.equal(proposal.version, 1);
    assert.equal(proposal.origin, companion.origin);
    assert.match(proposal.origin, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
    assert.match(proposal.launchId, /^[A-Za-z0-9_-]{21}[AQgw]$/);
    assert.match(proposal.secret, /^[A-Za-z0-9_-]{43}$/);
  } finally {
    await companion.close();
  }
});

test('describe, attach a subset, and invoke only what was approved', async () => {
  const companion = await start();
  try {
    const host = await connectTestHost(companion.launchUrl);
    assert.deepEqual(
      host.descriptor.methods.map(({ method }) => method),
      ['inventory.count', 'inventory.delete'],
    );
    assert.deepEqual(await host.invoke('inventory.count', { folder: 'abc' }), {
      ok: false,
      code: 'forbidden',
      message: 'Companion authority denied',
    });
    // A refused invocation before attach is not a connection; attach still works.
    const attached = await host.attach(['inventory.count']);
    assert.equal(attached.ok, true);
    assert.deepEqual(await host.invoke('inventory.count', { folder: 'abcd' }), { ok: true, data: { files: 4 } });
    assert.equal((await host.invoke('inventory.delete', { path: 'x' })).code, 'forbidden');
    assert.equal((await host.invoke('inventory.count', { folder: 3 })).code, 'invalid-params');
    assert.equal((await host.attach(['inventory.count'])).code, 'forbidden', 'a launch attaches once');
  } finally {
    await companion.close();
  }
});

test('a handler refusal keeps its code; any other error is unknown and reported', async () => {
  const errors = [];
  const companion = await start(
    {
      'inventory.count': async () => {
        throw new CompanionRefusal('conflict', 'Inventory is being rebuilt');
      },
      'inventory.delete': async () => {
        throw new Error('disk on fire');
      },
    },
    { onError: (error, method) => errors.push([method, error.message]) },
  );
  try {
    const host = await connectTestHost(companion.launchUrl);
    await host.attach();
    assert.deepEqual(await host.invoke('inventory.count', { folder: '' }), {
      ok: false,
      code: 'conflict',
      message: 'Inventory is being rebuilt',
    });
    const unknown = await host.invoke('inventory.delete', { path: 'x' });
    assert.equal(unknown.code, 'unknown');
    assert.doesNotMatch(unknown.message, /disk on fire/);
    assert.deepEqual(errors, [['inventory.delete', 'disk on fire']]);
  } finally {
    await companion.close();
  }
});

test('a result its schema rejects is never answered as success', async () => {
  const companion = await start({ 'inventory.count': async () => ({ files: -1 }) }, { onError: () => {} });
  try {
    const host = await connectTestHost(companion.launchUrl);
    await host.attach();
    assert.equal((await host.invoke('inventory.count', { folder: '' })).code, 'unknown');
  } finally {
    await companion.close();
  }
});

test('one operation at a time: a second invocation is refused as busy', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const companion = await start({
    'inventory.count': async () => {
      await gate;
      return { files: 1 };
    },
  });
  try {
    const host = await connectTestHost(companion.launchUrl);
    await host.attach();
    const first = host.invoke('inventory.count', { folder: '' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await host.invoke('inventory.count', { folder: '' })).code, 'conflict');
    release();
    assert.deepEqual(await first, { ok: true, data: { files: 1 } });
  } finally {
    await companion.close();
  }
});

test('disconnect ends the connection and aborts the handler signal', async () => {
  let signal;
  let closed = 0;
  const companion = await start(
    {
      'inventory.count': async (_params, context) => {
        signal = context.signal;
        return { files: 0 };
      },
    },
    { onClose: () => closed++ },
  );
  try {
    const host = await connectTestHost(companion.launchUrl);
    await host.attach();
    await host.invoke('inventory.count', { folder: '' });
    assert.equal((await host.disconnect()).ok, true);
    assert.equal(signal.aborted, true);
    await companion.ended;
    assert.equal(closed, 1);
    assert.equal((await host.invoke('inventory.count', { folder: '' })).code, 'forbidden');
  } finally {
    await companion.close();
  }
  assert.equal(closed, 1, 'onClose runs once');
});

test('the listener answers only the mediator, on the one route, with a sealed body', async () => {
  const companion = await start();
  try {
    const post = (headers, body = 'x', path = COMPANION_ROUTE) =>
      fetch(companion.origin + path, { method: 'POST', headers, body }).then((response) => response.status);
    const jose = { 'Content-Type': 'application/jose' };
    assert.equal(await post({ ...jose, Origin: 'https://evil.example' }), 403);
    assert.equal(await post({ ...jose }), 403);
    assert.equal(await post({ ...jose, Origin: 'https://immediately-run-devbridge.web.app', Cookie: 'a=b' }), 403);
    assert.equal(await post({ ...jose, Origin: 'https://immediately-run-devbridge.web.app' }, 'x', '/other'), 404);
    assert.equal(await post({ Origin: 'https://immediately-run-devbridge.web.app', 'Content-Type': 'text/plain' }), 405);
    assert.equal(await post({ ...jose, Origin: 'https://immediately-run-devbridge.web.app' }, 'not-a-jwe'), 400);
    const preflight = await fetch(companion.origin + COMPANION_ROUTE, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://immediately-run-devbridge.web.app',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
  } finally {
    await companion.close();
  }
});

test('a sealed request is refused on replay, for another stage, with credentials, or before attach', async () => {
  const companion = await start();
  try {
    const ir = JSON.parse(new URLSearchParams(new URL(companion.launchUrl).hash.slice(1)).get('ir-companion'));
    const wire = await makeCompanionWire(ir.launchId, ir.secret);
    const pinned = { provider: 'github', ...stage };
    const mediator = 'https://immediately-run-devbridge.web.app';
    const post = (body, headers = {}) =>
      fetch(ir.origin + COMPANION_ROUTE, {
        method: 'POST',
        headers: { Origin: mediator, 'Content-Type': 'application/jose', ...headers },
        body,
      });
    const seal = (kind, fields = {}, at = pinned) =>
      wire.seal('request', { version: 1, requestId: companionId(), kind, stage: at, ...fields }, 32 * 1024);
    const send = async (body) => {
      const response = await post(body);
      assert.equal(response.status, 200);
      return wire.open('reply', await response.text(), 1024 * 1024);
    };
    const describe = await seal('describe');
    assert.equal((await post(describe, { Authorization: 'Bearer synthetic' })).status, 403);
    assert.equal((await send(describe)).ok, true);
    assert.equal((await send(describe)).code, 'forbidden', 'a request id is used once');
    assert.equal((await send(await seal('describe', {}, { ...pinned, bundlePath: '/sibling/' }))).code, 'forbidden');
    const { offerId } = (await send(await seal('describe'))).data;
    const grant = { offerId, connectionId: companionId() };
    const early = await send(await seal('invoke', { ...grant, sequence: 1, method: 'inventory.count', params: { folder: 'a' } }));
    assert.equal(early.code, 'forbidden', 'nothing runs before attach');
    assert.equal((await send(await seal('attach', { ...grant, methods: ['inventory.count'] }))).ok, true);
    assert.equal((await send(await seal('attach', { ...grant, methods: ['inventory.count'] }))).code, 'forbidden', 'one attach per offer');
  } finally {
    await companion.close();
  }
});

test('the local host uses its own mediator', async () => {
  const companion = await start({}, { host: 'https://local.immediately.run/' });
  try {
    assert.ok(companion.launchUrl.startsWith('https://local.immediately.run/present/github/'));
    const host = await connectTestHost(companion.launchUrl);
    assert.equal((await host.attach()).ok, true);
  } finally {
    await companion.close();
  }
  await assert.rejects(start({}, { host: 'https://example.com' }), /Local companions open on/);
});

test('createCompanion refuses a handler table that does not match the descriptor', async () => {
  await assert.rejects(
    createCompanion({ descriptor, stage, handlers: { 'inventory.count': () => ({ files: 0 }) } }),
    /No handler for companion method\(s\): inventory.delete/,
  );
  await assert.rejects(
    start({ 'inventory.extra': () => ({}) }),
    /Handler\(s\) for undescribed method\(s\): inventory.extra/,
  );
});

test('descriptor rules match the host’s', () => {
  const method = descriptor.methods[0];
  const withMethod = (patch) => ({ schemaVersion: 1, methods: [{ ...method, ...patch }] });
  assert.equal(validateCompanionDescriptor(descriptor), descriptor);
  for (const [bad, message] of [
    [{ schemaVersion: 2, methods: [method] }, /schemaVersion: 1/],
    [{ schemaVersion: 1, methods: [] }, /1 to 32/],
    [{ schemaVersion: 1, methods: Array.from({ length: 33 }, (_, i) => ({ ...method, method: `m.n${i}` })) }, /1 to 32/],
    [{ schemaVersion: 1, methods: [method, method] }, /listed twice/],
    [withMethod({ method: 'Inventory.count' }), /lowercase/],
    [withMethod({ method: 'a'.repeat(65) }), /lowercase/],
    [withMethod({ title: '' }), /title/],
    [withMethod({ title: 't'.repeat(81) }), /title/],
    [withMethod({ description: 'right‮left' }), /description/],
    [withMethod({ paramsSchema: { $id: 'x' } }), /\$id/],
    [withMethod({ resultSchema: { $ref: 'https://example.com/s.json' } }), /\$ref/],
    [withMethod({ extra: true }), /exactly method/],
  ])
    assert.throws(() => validateCompanionDescriptor(bad), message);
  assert.doesNotThrow(() => validateCompanionDescriptor(withMethod({ paramsSchema: { $ref: '#/definitions/a' } })));
});

test('companionStage accepts exactly what the host pins', () => {
  assert.deepEqual(companionStage(stage), { provider: 'github', ...stage });
  assert.doesNotThrow(() => companionStage({ ...stage, bundlePath: '/' }));
  for (const bad of [
    { ...stage, repository: 'Example/inventory' },
    { ...stage, repository: 'example/..' },
    { ...stage, commit: 'abc' },
    { ...stage, bundlePath: 'admin/' },
    { ...stage, bundlePath: '/admin' },
  ])
    assert.throws(() => companionStage(bad));
  assert.throws(
    () => companionLaunchUrl('https://example.com', { provider: 'github', ...stage }, { origin: '', launchId: '', secret: '' }),
    /Local companions open on/,
  );
});

test('the wire rejects tampering, the wrong direction and oversized messages', async () => {
  const launchId = 'A'.repeat(21) + 'A';
  const secret = Buffer.alloc(32, 7).toString('base64url');
  const wire = await makeCompanionWire(launchId, secret);
  const sealed = await wire.seal('request', { hello: 'world' }, 1024);
  assert.deepEqual(await wire.open('request', sealed, 1024), { hello: 'world' });
  await assert.rejects(wire.open('reply', sealed, 1024));
  const parts = sealed.split('.');
  parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BA' : 'AA');
  await assert.rejects(wire.open('request', parts.join('.'), 1024));
  await assert.rejects(wire.seal('request', { big: 'x'.repeat(2000) }, 1024), /too large/);
  const other = await makeCompanionWire(launchId, Buffer.alloc(32, 8).toString('base64url'));
  await assert.rejects(other.open('request', sealed, 1024));
});

test('wire JSON refuses duplicate keys, deep nesting and malformed UTF-8', () => {
  const bytes = (text) => new TextEncoder().encode(text);
  assert.deepEqual(parseBoundedJSON(bytes('{"a":[1,2]}')), { a: [1, 2] });
  assert.throws(() => parseBoundedJSON(bytes('{"a":1,"a":2}')));
  assert.throws(() => parseBoundedJSON(bytes('['.repeat(25) + ']'.repeat(25))));
  assert.doesNotThrow(() => parseBoundedJSON(bytes('['.repeat(24) + ']'.repeat(24))));
  assert.throws(() => parseBoundedJSON(new Uint8Array([0x22, 0xff, 0x22])));
  assert.throws(() => parseBoundedJSON(bytes('{"a":1} // no')));
});

test('an approval is single-use, bound to its operation, and expires', () => {
  let now = 0;
  const approvals = createApprovalStore({ ttlMs: 1000, now: () => now });
  const token = approvals.propose('deploy', { plan: 1 });
  assert.throws(() => approvals.consume('rollback', token), CompanionRefusal);
  assert.deepEqual(approvals.consume('deploy', token), { plan: 1 });
  assert.throws(() => approvals.consume('deploy', token), /missing or expired/);
  const late = approvals.propose('deploy', { plan: 2 });
  now = 1001;
  assert.throws(() => approvals.consume('deploy', late), /missing or expired/);
  const replaced = approvals.propose('deploy', { plan: 3 });
  approvals.propose('deploy', { plan: 4 });
  assert.throws(() => approvals.consume('deploy', replaced), /missing or expired/);
});

test('terminal confirmation needs the typed action and escapes the effect', async () => {
  const tty = () => Object.assign(new PassThrough(), { isTTY: true });
  const ask = async (answer, effect = { files: ['a'] }) => {
    const input = tty();
    const output = tty();
    let printed = '';
    output.on('data', (chunk) => (printed += chunk));
    const decision = confirmInTerminal('deploy', effect, new AbortController().signal, { input, output });
    setImmediate(() => input.write(`${answer}\n`));
    return { approved: await decision, printed };
  };
  assert.equal((await ask('deploy')).approved, true);
  assert.equal((await ask('')).approved, false);
  assert.equal((await ask('Deploy')).approved, false);
  const { printed } = await ask('', { name: 'evil‮name' });
  assert.match(printed, /evil\\u202ename/);
  assert.equal(
    await confirmInTerminal('deploy', {}, new AbortController().signal, { input: new PassThrough(), output: tty() }),
    false,
    'no TTY, no approval',
  );
});
