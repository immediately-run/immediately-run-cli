// Standalone app client for the ordinary host transport. It never imports
// the Node service or receives launch credentials.
import type { CompanionDescriptor, JsonSchema } from './descriptor.js';

type Reply = { ok: true; data: unknown } | { ok: false; message?: string };
interface Runtime {
  transport: { protocolRequest(protocol: string, method: string, params: unknown[]): Promise<Reply> };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const fields = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${fields.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
}

export function createCompanionClient(descriptor: CompanionDescriptor) {
  const expected = new Map(descriptor.methods.map(method => [method.method, method]));
  return async (method: string, params: JsonSchema = {}): Promise<unknown> => {
    const runtime = (globalThis as typeof globalThis & { __immediatelyRun__?: Runtime }).__immediatelyRun__;
    if (!runtime) throw new Error('Open the app from the local program.');
    const { transport } = runtime;
    const response = await transport.protocolRequest('companion', 'catalog', [{}]);
    if (!response.ok) throw new Error(response.message || 'Open a fresh launch link and allow the local program.');
    const catalog = response.data as CompanionDescriptor | null;
    const offered = catalog?.schemaVersion === 1 && Array.isArray(catalog.methods) &&
      catalog.methods.find(entry => entry?.method === method);
    const required = expected.get(method);
    if (!required || !offered || canonical(required.paramsSchema) !== canonical(offered.paramsSchema) ||
        canonical(required.resultSchema) !== canonical(offered.resultSchema))
      throw new Error('This method is unavailable for the current companion connection.');
    const reply = await transport.protocolRequest('companion', 'invoke', [{ method, params }]);
    if (!reply.ok) throw new Error(reply.message || 'The immediately.run host refused this operation.');
    return reply.data;
  };
}
