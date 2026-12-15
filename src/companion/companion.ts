/*
 * One call from a method table to a running local companion and the link that opens
 * its stage on immediately.run (LOCAL_COMPANION_SPEC). The author supplies what is
 * theirs — the methods, their handlers and the pinned stage — and this module
 * supplies the rest: descriptor checks, validation, the listener and the link.
 */
import { DEFAULT_COMPANION_HOST } from './constants.js';
import { validateCompanionDescriptor, type CompanionDescriptor } from './descriptor.js';
import { companionLaunchUrl, companionMediator, companionStage, type CompanionStage } from './launch.js';
import { listenCompanion } from './server.js';
import { compileCompanionValidators, type CompanionValidators } from './validate.js';

export interface CompanionContext {
  /** The invoked method's identifier. */
  method: string;
  /** Aborted when the connection ends; the handler keeps its slot until it returns. */
  signal: AbortSignal;
}

export type CompanionHandler = (params: Record<string, unknown>, context: CompanionContext) => unknown;

export interface CompanionOptions {
  /** `{ schemaVersion: 1, methods }`, published from the same source as the app's types. */
  descriptor: CompanionDescriptor;
  /** One handler per described method, and no others. Throw `CompanionRefusal` to refuse. */
  handlers: Readonly<Record<string, CompanionHandler>>;
  /** The app the connection is for, pinned to an exact commit and bundle. */
  stage: { repository: string; commit: string; bundlePath: string };
  /** `https://immediately.run` (default) or `https://local.immediately.run`. */
  host?: string;
  /** Argument and result validators; defaults to Ajv over the descriptor's schemas. */
  validators?: CompanionValidators;
  /** A handler threw something other than a refusal (the host sees only `unknown`). */
  onError?(error: unknown, method: string): void;
  /** The launch expired, the user disconnected, or `close()` ran. Called once. */
  onClose?(): void;
}

export interface Companion {
  /** Open this to connect: it carries the launch secret, so keep it private. */
  launchUrl: string;
  /** `http://127.0.0.1:<port>` */
  origin: string;
  stage: CompanionStage;
  host: string;
  /** Settles when the launch or connection ends. */
  ended: Promise<void>;
  close(): Promise<void>;
}

export const createCompanion = async (options: CompanionOptions): Promise<Companion> => {
  const descriptor = validateCompanionDescriptor(options.descriptor);
  const described = new Set(descriptor.methods.map(({ method }) => method));
  const handled = Object.keys(options.handlers);
  const missing = [...described].filter((method) => !Object.hasOwn(options.handlers, method));
  const extra = handled.filter((method) => !described.has(method));
  if (missing.length) throw new Error(`No handler for companion method(s): ${missing.join(', ')}`);
  if (extra.length) throw new Error(`Handler(s) for undescribed method(s): ${extra.join(', ')}`);
  const host = (options.host ?? DEFAULT_COMPANION_HOST).replace(/\/+$/, '');
  const mediator = companionMediator(host);
  const stage = companionStage(options.stage);
  const validators = options.validators ?? compileCompanionValidators(descriptor);
  const listener = await listenCompanion({
    stage,
    descriptor,
    mediator,
    validateParams: validators.params,
    async invoke(method, params, signal) {
      const data = await options.handlers[method](params, { method, signal });
      if (!validators.result(method, data)) throw new Error(`${method} returned a result its resultSchema rejects`);
      return data;
    },
    onError: options.onError,
    onClose: options.onClose,
  });
  return {
    launchUrl: companionLaunchUrl(host, stage, listener),
    origin: listener.origin,
    stage,
    host,
    ended: listener.ended,
    close: listener.close,
  };
};
