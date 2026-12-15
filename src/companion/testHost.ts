/*
 * A stand-in for the immediately.run host, for a companion's own tests: it reads the
 * launch link, speaks the authenticated wire as the host does, and drives describe,
 * attach, invoke and disconnect without a browser. It is not the host's consent: a
 * real connection is approved only in host chrome.
 */
import { COMPANION_ROUTE, REPLY_LIMITS, REQUEST_LIMIT } from './constants.js';
import type { CompanionDescriptor } from './descriptor.js';
import { companionMediator, type CompanionStage } from './launch.js';
import { companionId, makeCompanionWire } from './wire.js';

export type CompanionReply = { ok: true; data: unknown } | { ok: false; code: string; message: string };

export interface TestHostConnection {
  descriptor: CompanionDescriptor;
  offerId: string;
  /** Approve `methods` (default: everything offered). */
  attach(methods?: readonly string[]): Promise<CompanionReply>;
  invoke(method: string, params: Record<string, unknown>): Promise<CompanionReply>;
  disconnect(): Promise<CompanionReply>;
}

const pinnedStage = (url: URL): CompanionStage => {
  const match = /^\/present\/github\/([^/]+\/[^/]+)\/([a-f0-9]{40})\/bundle(\/.*)$/.exec(url.pathname);
  if (!match) throw new Error('Not a companion launch link');
  return { provider: 'github', repository: match[1], commit: match[2], bundlePath: match[3] };
};

/** Connect to the companion a launch link points at, and describe it. */
export const connectTestHost = async (launchUrl: string): Promise<TestHostConnection> => {
  const url = new URL(launchUrl);
  const proposal = new URLSearchParams(url.hash.slice(1)).get('ir-companion');
  if (!proposal) throw new Error('The launch link has no ir-companion field');
  const { origin, launchId, secret } = JSON.parse(proposal) as { origin: string; launchId: string; secret: string };
  const stage = pinnedStage(url);
  const mediator = companionMediator(url.origin);
  const wire = await makeCompanionWire(launchId, secret);
  const exchange = async (kind: keyof typeof REPLY_LIMITS, fields: Record<string, unknown> = {}) => {
    const body = await wire.seal('request', { version: 1, requestId: companionId(), kind, stage, ...fields }, REQUEST_LIMIT);
    const response = await fetch(origin + COMPANION_ROUTE, {
      method: 'POST',
      headers: { Origin: mediator, 'Content-Type': 'application/jose' },
      body,
    });
    if (response.status !== 200) throw new Error(`The companion answered HTTP ${response.status}`);
    const reply = (await wire.open('reply', await response.text(), REPLY_LIMITS[kind])) as Record<string, unknown>;
    if (reply.kind !== kind) throw new Error('The companion answered a different request');
    const { version: _version, requestId: _requestId, kind: _kind, ...result } = reply;
    return result as CompanionReply;
  };
  const described = await exchange('describe');
  if (!described.ok) throw new Error(`describe refused: ${described.code}`);
  const { offerId, descriptor } = described.data as { offerId: string; descriptor: CompanionDescriptor };
  const grant = { offerId, connectionId: companionId() };
  let sequence = 0;
  return {
    descriptor,
    offerId,
    // The host numbers a connection's invocations from one, starting at attach.
    attach: (methods = descriptor.methods.map(({ method }) => method)) => {
      sequence = 0;
      return exchange('attach', { ...grant, methods });
    },
    invoke: (method, params) => exchange('invoke', { ...grant, sequence: ++sequence, method, params }),
    disconnect: () => exchange('disconnect', grant),
  };
};
