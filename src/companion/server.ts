/*
 * The companion's loopback listener (LOCAL_COMPANION_SPEC §4): one POST route on an
 * ephemeral `127.0.0.1` port, reachable only from the platform's mediator origin,
 * speaking the authenticated wire. It owns the protocol's state machine — describe,
 * one attach, sequenced invocations, disconnect, the lifetimes and the bounds — and
 * hands each admitted invocation to `invoke`. It knows nothing about any app.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isPinnedHost, listenTracked, readCappedBody } from '../localServer.js';
import {
  COMPANION_ROUTE,
  CONNECTION_TTL_MS,
  EXCHANGE_LIMIT,
  IDLE_TTL_MS,
  LAUNCH_TTL_MS,
  REPLY_LIMITS,
  REQUEST_LIMIT,
} from './constants.js';
import type { CompanionDescriptor } from './descriptor.js';
import type { CompanionStage } from './launch.js';
import { CompanionRefusal } from './refusal.js';
import { companionId, companionSecret, isCompanionId, makeCompanionWire } from './wire.js';

/** The one name the listener answers to (§4: a canonical `http://127.0.0.1:<port>` origin). */
const COMPANION_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1']);

type Kind = keyof typeof REPLY_LIMITS;
type Reply = { ok: true; data: unknown } | { ok: false; code: string; message: string };
type Input = Record<string, unknown> & { kind: Kind; requestId: string };

export interface ListenCompanionOptions {
  stage: CompanionStage;
  descriptor: CompanionDescriptor;
  /** The only origin allowed to post: the platform mediator for the launch host. */
  mediator: string;
  /** Validate one method's arguments; called only for an approved method on a live connection. */
  validateParams(method: string, params: unknown): boolean;
  /** Run one admitted invocation. Throw a `CompanionRefusal` for a typed refusal. */
  invoke(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  /** An unexpected error from `invoke`; the host only ever sees `unknown`. */
  onError?(error: unknown, method: string): void;
  /** The launch or connection ended: expired, disconnected or closed. Called once. */
  onClose?(): void;
}

export interface CompanionListener {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  launchId: string;
  secret: string;
  stage: CompanionStage;
  /** Settles when the launch or connection ends, for any reason. */
  ended: Promise<void>;
  close(): Promise<void>;
}

const grantFields = ['offerId', 'connectionId'];
const FIELDS: Record<Kind, readonly string[]> = {
  describe: [],
  attach: [...grantFields, 'methods'],
  disconnect: grantFields,
  invoke: [...grantFields, 'sequence', 'method', 'params'],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasFields = (value: unknown, fields: readonly string[]): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));

const success = (data: unknown): Reply => ({ ok: true, data });
const failure = (code: string, message: string): Reply => ({ ok: false, code, message });
const forbidden = () => failure('forbidden', 'Companion authority denied');
const UNKNOWN_OUTCOME = 'The local program could not complete the operation; inspect its state before retrying';

export const listenCompanion = async (options: ListenCompanionOptions): Promise<CompanionListener> => {
  const { stage, descriptor, mediator } = options;
  const launchId = companionId();
  const secret = companionSecret();
  const offerId = companionId();
  const wire = await makeCompanionWire(launchId, secret);
  const offered = new Set(descriptor.methods.map(({ method }) => method));
  const stageKeys = Object.keys(stage) as (keyof CompanionStage)[];
  const launchDeadline = performance.now() + LAUNCH_TTL_MS;
  const requests = new Set<string>();
  let connection:
    | { connectionId: string; methods: Set<string>; sequence: number; deadline: number; idleUntil: number; abort: AbortController }
    | undefined;
  let attached = false;
  let ended = false;
  let busy = false;
  let exchanges = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveEnded!: () => void;
  const endedPromise = new Promise<void>((resolve) => (resolveEnded = resolve));
  // `ended` settles once the listener has ended AND every reply in flight has been
  // delivered, so a caller that exits on it never cuts off the disconnect reply.
  let inFlight = 0;
  const settleIfDone = () => {
    if (ended && inFlight === 0) resolveEnded();
  };

  const end = () => {
    if (ended) return;
    ended = true;
    connection?.abort.abort();
    connection = undefined;
    clearTimeout(expiryTimer);
    options.onClose?.();
    settleIfDone();
  };
  const expireAt = (deadline: number) => {
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(end, Math.max(0, deadline - performance.now()));
    expiryTimer.unref();
  };
  expireAt(launchDeadline);

  const dispatch = async (input: Input): Promise<Reply> => {
    const now = performance.now();
    if (
      ended ||
      (!attached && now >= launchDeadline) ||
      (connection && now >= Math.min(connection.deadline, connection.idleUntil))
    ) {
      end();
      return forbidden();
    }
    if (requests.has(input.requestId)) return forbidden();
    requests.add(input.requestId);
    if (input.version !== 1) return failure('invalid', 'Unsupported companion protocol version');
    if (!hasFields(input.stage, stageKeys) || !stageKeys.every((key) => stage[key] === (input.stage as Record<string, unknown>)[key]))
      return forbidden();
    if (!hasFields(input, ['version', 'requestId', 'kind', 'stage', ...FIELDS[input.kind]]))
      return failure('invalid-params', 'Invalid companion request');
    if (input.kind === 'describe') return success({ offerId, descriptor });
    if (input.offerId !== offerId) return forbidden();
    if (input.kind === 'attach') {
      const { connectionId, methods } = input;
      if (
        attached ||
        !isCompanionId(connectionId) ||
        !Array.isArray(methods) ||
        !methods.length ||
        methods.length > offered.size ||
        new Set(methods).size !== methods.length ||
        !methods.every((method) => typeof method === 'string' && offered.has(method))
      )
        return forbidden();
      attached = true;
      connection = {
        connectionId,
        methods: new Set(methods as string[]),
        sequence: 0,
        deadline: now + CONNECTION_TTL_MS,
        idleUntil: now + IDLE_TTL_MS,
        abort: new AbortController(),
      };
      expireAt(connection.idleUntil);
      return success({ offerId, connectionId });
    }
    const active = connection;
    if (!active || input.connectionId !== active.connectionId) return forbidden();
    if (input.kind === 'disconnect') {
      end();
      return success({});
    }
    // An authenticated attempt advances the sequence even when it is then refused.
    if (input.sequence !== active.sequence + 1) return forbidden();
    active.sequence++;
    const method = input.method;
    if (typeof method !== 'string' || !active.methods.has(method)) return forbidden();
    if (busy) return failure('conflict', 'A companion operation is already running');
    if (!isRecord(input.params) || !options.validateParams(method, input.params))
      return failure('invalid-params', 'Invalid companion arguments');
    busy = true;
    // An admitted request keeps the slot until the operation really finishes, even if
    // its HTTP client went away; busy refusals never refresh the lease.
    try {
      return success(await options.invoke(method, input.params, active.abort.signal));
    } catch (error) {
      if (error instanceof CompanionRefusal) return failure(error.code, error.message);
      options.onError?.(error, method);
      return failure('unknown', UNKNOWN_OUTCOME);
    } finally {
      busy = false;
      if (connection === active) {
        active.idleUntil = performance.now() + IDLE_TTL_MS;
        expireAt(Math.min(active.deadline, active.idleUntil));
      }
    }
  };

  const bodyLimit = Math.ceil((4 * REQUEST_LIMIT) / 3) + 1024;
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    inFlight++;
    response.once('close', () => {
      inFlight--;
      settleIfDone();
    });
    const reject = (status: number) => void response.writeHead(status).end();
    // The exact Host, `127.0.0.1:<port>` (§4), then the mediator's Origin; no credential headers.
    if (
      !isPinnedHost(request.headers.host, request.socket.localPort ?? -1, COMPANION_HOSTNAMES) ||
      request.headers.origin !== mediator ||
      request.headers.authorization !== undefined ||
      request.headers.cookie !== undefined
    )
      return reject(403);
    if (request.url !== COMPANION_ROUTE) return reject(404);
    response.setHeader('Access-Control-Allow-Origin', mediator);
    response.setHeader('Cache-Control', 'no-store');
    if (request.method === 'OPTIONS') {
      if (
        request.headers['access-control-request-method'] !== 'POST' ||
        request.headers['access-control-request-headers']?.toLowerCase() !== 'content-type'
      )
        return reject(403);
      response
        .writeHead(204, {
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Allow-Private-Network': 'true',
        })
        .end();
      return;
    }
    if (request.method !== 'POST' || request.headers['content-type'] !== 'application/jose') return reject(405);
    try {
      const sealed = await readCappedBody(request, bodyLimit);
      if (!sealed.ok) return reject(sealed.status);
      const input = await wire.open('request', sealed.value.toString('latin1'), REQUEST_LIMIT);
      if (exchanges >= EXCHANGE_LIMIT) {
        end();
        return reject(403);
      }
      exchanges++;
      if (
        !isRecord(input) ||
        typeof input.kind !== 'string' ||
        !Object.hasOwn(FIELDS, input.kind) ||
        !isCompanionId(input.requestId)
      )
        return reject(400);
      const kind = input.kind as Kind;
      const envelope = { version: 1, requestId: input.requestId, kind };
      let body: string;
      try {
        body = await wire.seal('reply', { ...envelope, ...(await dispatch(input as Input)) }, REPLY_LIMITS[kind]);
      } catch {
        body = await wire.seal('reply', { ...envelope, ...failure('unknown', 'Unusable companion response') }, REPLY_LIMITS[kind]);
      }
      response.writeHead(200, { 'Content-Type': 'application/jose' }).end(body);
    } catch {
      reject(400);
    }
  };
  const server = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, (request, response) => {
    void handle(request, response);
  });
  const listening = await listenTracked(server, 0, '127.0.0.1');
  return {
    origin: `http://127.0.0.1:${listening.port}`,
    launchId,
    secret,
    stage,
    ended: endedPromise,
    close: () => {
      end();
      return listening.close().catch(() => undefined);
    },
  };
};
