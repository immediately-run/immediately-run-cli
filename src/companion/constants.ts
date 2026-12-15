/*
 * The local companion protocol's fixed values (LOCAL_COMPANION_SPEC §2, §4), in one
 * place. The host enforces the same numbers (`immediately-run-site-main`,
 * `src/security/companionWire.ts`, `companionSession.ts`); a companion that kept
 * different ones would fail only in the browser.
 */

/** The one route the mediator posts to (§4). */
export const COMPANION_ROUTE = '/immediately-run/companion/v1';

/**
 * The hosts a launch link may open, and the mediator origin that posts to the
 * companion for each. Must agree with site-main `companionRunner.ts` `deployments`.
 */
export const COMPANION_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  'https://immediately.run': 'https://immediately-run-devbridge.web.app',
  'https://local.immediately.run': 'https://sandbox.local.immediately.run',
});

export const DEFAULT_COMPANION_HOST = 'https://immediately.run';

/** Decoded plaintext bounds, envelope included (§4.2). */
export const REQUEST_LIMIT = 32 * 1024;
export const REPLY_LIMITS = Object.freeze({
  describe: 64 * 1024,
  attach: 1024,
  disconnect: 1024,
  invoke: 1024 * 1024,
});

/** Lifetimes (§4.3). */
export const LAUNCH_TTL_MS = 5 * 60_000;
export const IDLE_TTL_MS = 30 * 60_000;
export const CONNECTION_TTL_MS = 8 * 60 * 60_000;

/** Authenticated exchanges one launch may make (§4.2). */
export const EXCHANGE_LIMIT = 4096;

/** Descriptor bounds (§2, §4.2). */
export const METHOD_LIMIT = 32;
export const METHOD_ID_LENGTH = 64;
export const TITLE_LENGTH = 80;
export const DESCRIPTION_LENGTH = 320;
export const METHOD_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

/** Parsed-JSON bounds (§4.2). */
export const JSON_DEPTH_LIMIT = 24;
export const JSON_VALUE_LIMIT = 65_536;
