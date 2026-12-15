/*
 * `@immediately-run/cli/companion` — build a local companion: a process on the
 * user's machine whose typed methods an immediately.run app can call after the user
 * approves them in the host's permission dialog (LOCAL_COMPANION_SPEC).
 *
 *   const companion = await createCompanion({ descriptor, handlers, stage });
 *   openInBrowser(companion.launchUrl);
 *
 * Needs Node.js 20 or later (global WebCrypto).
 */
export { createCompanion } from './companion.js';
export type { Companion, CompanionContext, CompanionHandler, CompanionOptions } from './companion.js';
export { CompanionRefusal } from './refusal.js';
export type { CompanionRefusalCode } from './refusal.js';
export { validateCompanionDescriptor } from './descriptor.js';
export type { CompanionDescriptor, CompanionMethodDescription, JsonSchema } from './descriptor.js';
export { companionLaunchUrl, companionMediator, companionStage } from './launch.js';
export type { CompanionLaunch, CompanionStage } from './launch.js';
export { createApprovalStore } from './approvals.js';
export type { ApprovalStore } from './approvals.js';
export { confirmInTerminal } from './confirm.js';
export type { ConfirmInTerminalOptions } from './confirm.js';
export { compileCompanionValidators } from './validate.js';
export type { CompanionValidators } from './validate.js';
export { connectTestHost } from './testHost.js';
export type { CompanionReply, TestHostConnection } from './testHost.js';
export { openInBrowser } from '../openInBrowser.js';
// Ctrl-C / SIGTERM handling shared with `dev`, `git-serve` and the `companion` command.
export { runUntilShutdown } from '../localServer.js';
// The protocol layer under createCompanion, for a companion that needs to own it.
export { listenCompanion } from './server.js';
export type { CompanionListener, ListenCompanionOptions } from './server.js';
export { makeCompanionWire, companionId } from './wire.js';
export type { CompanionWire } from './wire.js';
export { parseBoundedJSON } from './json.js';
export * from './constants.js';
export { companionApp } from './app.js';
