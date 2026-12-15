/*
 * `immediately.run companion <module>` — run a local companion from a module
 * that describes methods and handles them (LOCAL_COMPANION_SPEC), the way
 * `dev` serves a folder. The author writes the methods; this command supplies
 * the listener, the pinned stage, the launch link and the process lifetime.
 *
 * A program that needs its own command line (its own flags, its own setup)
 * imports `@immediately-run/cli/companion` instead; this command is a thin
 * caller of the same `createCompanion`.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { flagValue, type ParsedArgs } from '../args.js';
import { createCompanion, type CompanionHandler } from '../companion/companion.js';
import { DEFAULT_COMPANION_HOST } from '../companion/constants.js';
import type { CompanionDescriptor } from '../companion/descriptor.js';
import { COMMIT_HASH_RE, git, headCommitSha, isGitRepo, parseOwnerRepo } from '../git.js';
import { runUntilShutdown } from '../localServer.js';
import { openInBrowser } from '../openInBrowser.js';

export const COMPANION_USAGE = `Usage: immediately.run companion <module> [options]

Run a local companion: methods on this computer that an immediately.run app can
call once the user allows them in the site's permission dialog.

<module> is an ES module that exports \`descriptor\` ({ schemaVersion: 1, methods })
and \`handlers\` (one function per method), as named exports or on its default
export. A handler receives (params, { method, signal }) and returns the result;
throw CompanionRefusal from '@immediately-run/cli/companion' to refuse.

The app is pinned to an exact commit. By default it is the current checkout's
GitHub origin remote and HEAD, so push that commit first.

Options:
  --app <dir>         Checkout to take the app's repository and commit from (default: cwd)
  --repo <owner/name> The app's GitHub repository (default: from --app's origin remote)
  --commit <sha>      The app's full commit (default: --app's HEAD)
  --bundle <path>     The app's bundle path, starting and ending with / (default: /)
  --origin <url>      ${DEFAULT_COMPANION_HOST} (default) or https://local.immediately.run
  --open              Open the link in the default browser
  --json              Print { url, origin } as one JSON line on stdout
  -h, --help          Show this help`;

interface CompanionModule {
  descriptor?: CompanionDescriptor;
  handlers?: Record<string, CompanionHandler>;
}

/** The app the companion is for: flags first, then the checkout. */
export const resolveCompanionStage = (
  flags: ParsedArgs['flags'],
  cwd: string = process.cwd(),
): { repository: string; commit: string; bundlePath: string; unpushed: boolean } => {
  const app = resolve(cwd, flagValue(flags, 'app') ?? '.');
  let repository = flagValue(flags, 'repo');
  let commit = flagValue(flags, 'commit');
  const fromCheckout = (!repository || !commit) && isGitRepo(app);
  if (!repository && fromCheckout) {
    const parsed = parseOwnerRepo(git(app, ['remote', 'get-url', 'origin']));
    if (parsed) repository = `${parsed.owner}/${parsed.repository}`.toLowerCase();
  }
  if (!commit && fromCheckout) commit = headCommitSha(app);
  if (!repository || !commit)
    throw new Error('Pass --repo <owner/name> and --commit <sha>, or run inside a checkout of the app');
  if (!COMMIT_HASH_RE.test(commit)) throw new Error('--commit must be a full 40-character commit');
  // A commit on no remote branch cannot be loaded by immediately.run yet.
  let unpushed = false;
  if (isGitRepo(app)) {
    try {
      unpushed = git(app, ['branch', '-r', '--contains', commit]).trim() === '';
    } catch {
      unpushed = false; // A commit this checkout does not have: nothing to say.
    }
  }
  return { repository, commit, bundlePath: flagValue(flags, 'bundle') ?? '/', unpushed };
};

export const runCompanion = async (args: ParsedArgs): Promise<number> => {
  if (args.flags.help || args.flags.h) {
    console.log(COMPANION_USAGE);
    return 0;
  }
  const [modulePath] = args.positionals;
  if (!modulePath) {
    console.error(COMPANION_USAGE);
    return 1;
  }
  const loaded = (await import(pathToFileURL(resolve(modulePath)).href)) as CompanionModule & {
    default?: CompanionModule;
  };
  const descriptor = loaded.descriptor ?? loaded.default?.descriptor;
  const handlers = loaded.handlers ?? loaded.default?.handlers;
  if (!descriptor || !handlers) throw new Error(`${modulePath} must export descriptor and handlers`);
  const { unpushed, ...stage } = resolveCompanionStage(args.flags);
  const companion = await createCompanion({
    descriptor,
    handlers,
    stage,
    host: flagValue(args.flags, 'origin') ?? DEFAULT_COMPANION_HOST,
    onError: (error, method) =>
      console.error(`${method} failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`),
  });

  // Handle Ctrl-C / SIGTERM before the link is printed: whoever reads the link
  // may stop the process at once.
  const shutdown = runUntilShutdown(companion);
  const app = `github.com/${companion.stage.repository} at ${companion.stage.commit.slice(0, 12)}`;
  if (args.flags.json) {
    process.stdout.write(JSON.stringify({ url: companion.launchUrl, origin: companion.origin }) + '\n');
    console.error(`Companion for ${app} on ${companion.origin}. Ctrl-C to stop.`);
  } else {
    console.log(`Companion for ${app} (${descriptor.methods.length} method(s)) on ${companion.origin}`);
    console.log('Open this link to connect. It carries the launch secret: keep it private.');
    console.log(companion.launchUrl);
    console.log('The link works once, for 5 minutes. Press Ctrl-C to stop.');
  }
  if (unpushed) console.error(`Warning: ${companion.stage.commit} is on no remote branch; push it before opening the link.`);
  if (args.flags.open) openInBrowser(companion.launchUrl);

  // Stop on Ctrl-C, or when the launch expires unused or the user disconnects.
  const ended = companion.ended.then(() => {
    console.error('Companion connection ended.');
    return 0;
  });
  return await Promise.race([shutdown, ended]);
};
