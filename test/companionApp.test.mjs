import assert from 'node:assert/strict';
import test from 'node:test';
import { companionApp } from '../dist/companion/index.js';

const schema = { type: 'object', properties: {}, additionalProperties: false };
const method = { method: 'notes.read', title: 'Read', description: 'Read notes', paramsSchema: schema, resultSchema: schema };
const descriptor = { schemaVersion: 1, methods: [method] };

test('standalone app uses the current offer and never sends arguments on schema drift', async t => {
  const { request, source } = companionApp(descriptor);
  assert.deepEqual(request, { methods: ['notes.read'] });
  const { invoke } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  let calls = 0;
  const catalog = structuredClone(descriptor);
  globalThis.__immediatelyRun__ = { transport: { async protocolRequest(protocol, operation, args) {
    assert.equal(protocol, 'companion');
    if (operation === 'catalog') return { ok: true, data: catalog };
    assert.equal(operation, 'invoke');
    assert.deepEqual(args, [{ method: 'notes.read', params: {} }]);
    calls++;
    return { ok: true, data: {} };
  } } };
  t.after(() => { delete globalThis.__immediatelyRun__; });
  catalog.methods[0].paramsSchema = { additionalProperties: false, properties: {}, type: 'object' };
  assert.deepEqual(await invoke('notes.read'), {});
  catalog.methods[0].resultSchema = { type: 'string' };
  await assert.rejects(invoke('notes.read'), /unavailable/);
  catalog.methods = [];
  await assert.rejects(invoke('notes.read'), /unavailable/);
  assert.equal(calls, 1);
});
