/*
 * `immediately.run dev` — serve the current project's working tree to hosted
 * immediately.run over localhost, and print/open the deep link that mounts it
 * as a `local` provider source (LOCAL_DEVELOPMENT_SPEC §6.3/§6.4/§10).
 *
 * Nothing is committed or pushed: the page reads the live working tree
 * (uncommitted edits included) and hot-updates on every save via the /watch
 * SSE stream. Agent-facing: runs non-interactively and prints the URL on a
 * single parseable line.
 */

import { existsSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { openInBrowser } from '../openInBrowser.js';
import { basename, join, resolve } from 'node:path';

import { startDevServer, runUntilShutdown, DEFAULT_ORIGIN, type DevServerOptions } from '../devServer.js';
import { ignoredRootProblem } from '../treeFilter.js';
import type { LlmUpstream } from '../llmProxy.js';
import { flagValue, type ParsedArgs } from '../args.js';
import { ensureDevDir, ensureProjectDir, leftoverTlsKeys, refuseInsideProject } from '../devState.js';
import { PAIRING_TTL_MS, mintPairingCode } from '../pairingCode.js';
import { allowLoginFlags, joinTailnet } from '../tailnet.js';
import { resolveTailscaleCert } from '../tailscale.js';
import {
  buildLocatorLink,
  buildPlainLink,
  buildProviderDeepLink,
  buildProviderLink,
  withDirectives,
} from '../deepLink.js';

export const DEV_USAGE = `Usage: immediately.run dev [repo-path] [options]
       immediately.run dev pair [repo-path] [--json]

Serve the project's working tree to hosted immediately.run and print the deep
link that loads it (no commit, no push). Keep this process running while the
page is open.

Commands:
  pair [repo-path]          Print a new one-time pairing code for a running
                            \`dev --bind tailscale\` of this project. The old
                            code stops working. With --json, one line:
                            { code, expiresAt }. (To serve a folder named
                            "pair", write \`dev ./pair\`.)

Arguments:
  repo-path                 Path to the project directory (default: cwd)
                            The app's identity (its per-checkout namespace, and
                            therefore its appKey on the host) derives from this
                            path AS INVOKED — symlinks are not resolved — so a
                            symlinked view of a checkout runs as a distinct app
                            with its own grants and overlay.

Options:
  --fresh                   Salt the app identity for this run: the host sees a
                            brand-new appKey with no prior grants or overlay —
                            test your first-run consent flow honestly without
                            copying the tree. Each --fresh run is distinct; drop
                            the flag to return to the checkout's stable identity.
  --port <n>                Port to listen on (default: 7700)
  --bind <where>            'localhost' (default; Chrome/Firefox, same machine)
                            or 'tailscale' to serve HTTPS on the tailnet
                            interface for cross-machine / iPhone-Safari use (§9.1).
                            The link then carries no credential: enter the
                            printed endpoint and one-time pairing code under
                            Settings > Local endpoints in the other browser.
                            Only devices signed in to the tailnet as you can
                            pair. A browser on this machine cannot; use 'dev'
                            without --bind for it.
  --allow-login <login>     With --bind tailscale, also let devices of this
                            tailnet user pair (repeatable). Required when this
                            node is itself tagged.
  --host <magicdns>         Override the MagicDNS hostname for --bind tailscale
                            (default: this node's tailnet name).
  --cert <path>             TLS cert (.crt) for --bind tailscale; its .key sibling
                            is used for the private key, and must not be in the
                            project. Default: <host>.crt/.key in
                            ~/.immediately-run/dev/, minted there via
                            \`tailscale cert\` when absent or expired.
  --origin <url>            Allowed browser origin and deep-link base
                            (default: https://immediately.run; use
                            https://local.immediately.run against the local stack).
                            For immediately.run, staging and local, the site's
                            local-development mediator origin is admitted with it;
                            a loopback site build has no mediator and cannot
                            reach the dev server.
                            Only immediately.run, loopback, and preview origins
                            are accepted without --origin-unsafe.
  --origin-unsafe           Allow an --origin outside the recognized set
                            (the per-session token still gates every request)
  --region <regionId>       Serve the working tree as a UI region (e.g.
                            panel.files, modal.contribute, page.landing) instead
                            of the previewed app; the preview then loads from
                            GitHub (§6.8).
  --preview <locator>       With --region, the GitHub app to preview:
                            owner/repo[@ref] (a present route) or a verbatim
                            present/… or edit/… route. Chrome regions (every
                            kind but page.* and stage.*) render only in edit
                            views — a
                            present route with one loads invisibly (R3-867), so
                            prefer edit/… there. Default: a blank editor
                            (edit/new) for chrome regions; the platform landing
                            for page.*.
  --llm-url <baseUrl>       Enable the localhost LLM proxy: forward llm.chat to this
                            single OpenAI-compatible upstream (the host appends
                            /v1/chat/completions), with the key injected server-side
                            on this machine so no passkey seal is needed for an
                            autonomous/CI session. Requires --llm-model.
  --llm-model <id>          Model id the host runs through the proxy (e.g.
                            openai/gpt-4o-mini). Required with --llm-url.
  --llm-key <key>           Key injected SERVER-SIDE into the upstream request; never
                            sent to the browser. Optional (local models need none).
  --llm-auth-header <name>  Header to inject the key into (default: authorization).
  --llm-auth-scheme <s>     Scheme prefix for the key (default: Bearer; '' = raw).
                            (--llm-* also read from IR_DEV_LLM_URL / _MODEL / _KEY /
                            _AUTH_HEADER / _AUTH_SCHEME, so CI needs no flags.)
  --open                    Open the deep link in the default browser (not with
                            --bind tailscale)
  --json                    Print one machine-readable JSON line to stdout
                            ({ url, endpoint, token, port }); diagnostics → stderr.
                            With --bind tailscale there is no token: the line has
                            { url, endpoint, port, code } instead
  -h, --help                Show this help`;

export const DEFAULT_PORT = 7700;
// Its one home is devServer.ts, beside the mediator table keyed on it.
export { DEFAULT_ORIGIN };

// LD-3 (LOCAL_DEVELOPMENT_SPEC §8, decision §6a#24b): `--origin` must not let one
// careless flag silently disable the Origin defense. These values are accepted
// silently — the production origin, loopback origins (any port) for local site
// builds, and the deployment's recognized self-host / Firebase preview patterns;
// ANY other value is refused unless `--origin-unsafe` accompanies it. The
// per-session token remains the backstop either way. Returns false for anything
// that isn't a bare `scheme://host[:port]` origin (a path/query/userinfo means it
// isn't an Origin a browser would ever send).
export const isRecognizedOrigin = (origin: string): boolean => {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.pathname !== '' && u.pathname !== '/') return false;
  const host = u.hostname;
  // Loopback site builds (http/https, any port).
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  // Production + self-host/preview subdomains + Firebase preview channels (https).
  if (u.protocol === 'https:') {
    if (host === 'immediately.run' || host.endsWith('.immediately.run')) return true;
    if (host.endsWith('.web.app') || host.endsWith('.firebaseapp.com')) return true;
  }
  return false;
};

// R3-77 dev LLM proxy config (LOCAL_DEV_AUTHED_SERVER_SPEC §2.2). `--llm-url`
// opts the localhost `POST /llm/…` proxy in; the user's key is injected
// SERVER-SIDE on this machine (never sent to the browser). Flags fall back to
// `IR_DEV_LLM_*` env vars so CI configures it without flags (the backend's
// process.env-first pattern). When `--llm-url` is set, `--llm-model` is REQUIRED:
// the upstream needs a model id for the chat body, which the host reads off the
// `ir-llm-model` deep-link fragment (beside the `ir-transport=llm` routing flag).
// Returns null when no upstream is configured
// (the proxy stays off; the server is GET-only as before). PURE / unit-testable.
export interface DevLlmConfig {
  upstream: LlmUpstream;
  /** Model id surfaced to the host via the `ir-llm-model` fragment. */
  model: string;
}

export const resolveDevLlmConfig = (
  flags: ParsedArgs['flags'],
  env: NodeJS.ProcessEnv = process.env,
): DevLlmConfig | null => {
  const baseUrl = flagValue(flags, 'llm-url') ?? env.IR_DEV_LLM_URL;
  if (!baseUrl) return null;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http(s)');
  } catch {
    throw new Error(`Invalid --llm-url: ${baseUrl} (expected an http(s) base URL).`);
  }
  const model = flagValue(flags, 'llm-model') ?? env.IR_DEV_LLM_MODEL;
  if (!model) {
    throw new Error(
      '--llm-url requires --llm-model (or IR_DEV_LLM_MODEL): the upstream needs a model id for chat completions.',
    );
  }
  const apiKey = flagValue(flags, 'llm-key') ?? env.IR_DEV_LLM_KEY;
  const authHeader = flagValue(flags, 'llm-auth-header') ?? env.IR_DEV_LLM_AUTH_HEADER;
  const authScheme = flagValue(flags, 'llm-auth-scheme') ?? env.IR_DEV_LLM_AUTH_SCHEME;
  return {
    upstream: {
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(authHeader ? { authHeader } : {}),
      ...(authScheme !== undefined ? { authScheme } : {}),
    },
    model,
  };
};

// The URL path segments only admit [a-zA-Z0-9-_] (immediately-run-sdk
// urlUtils PATH_SEGMENTS), so the project name must be sanitized to that set.
export const sanitizeProjectName = (name: string): string => {
  const cleaned = name
    .replace(/[^a-zA-Z0-9-_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'project';
};

// The per-checkout disambiguator (LD2-1, LOCAL_DEVELOPMENT_SPEC §6.2, decision
// #23): the first 8 lowercase-hex chars of SHA-256 over the project root path.
// The CoW overlay/journal identity the host keys on is
// `local/<name>-<hash8>/<name>/live`, so:
//  - the SAME checkout (same invoked path) always yields the same hash ⇒ the
//    same overlay reattaches across server restarts / new tokens / new ports;
//  - two same-named checkouts at DIFFERENT paths get distinct hashes ⇒ distinct
//    overlays, never cross-contaminating each other's in-browser edits.
// Baking it into the deep-link namespace means the host needs no disk-path
// knowledge — it just keys on the namespace segment it already parses.
//
// R3-422: the hash covers the path AS INVOKED (absolute-resolved, but symlinks
// NOT followed — `resolve`, not `realpathSync`). The old realpath derivation
// collapsed a symlinked checkout onto its target's identity, which silently
// broke the documented "serve the tree from another path to get a fresh appKey"
// consent-testing recipe; the invoked path keeps reattach semantics (same
// spelling ⇒ same overlay) while letting a symlink honestly be a distinct app.
// Serving/watching still follow symlinks naturally via the filesystem — only
// identity is spelled the way the user typed it.
//
// `salt` (from `--fresh`) folds extra entropy into the identity so a run serves
// under a brand-new namespace ⇒ a brand-new appKey with no prior grants.
export const identityHash8 = (root: string, salt = ''): string =>
  createHash('sha256')
    .update(resolve(root) + salt)
    .digest('hex')
    .slice(0, 8);

// The connection locator rides the URL fragment — never sent to any server —
// because the path charset can't carry it (LOCAL_DEVELOPMENT_SPEC §6.4). The
// `endpoint` is always `http://127.0.0.1:<port>`: a tailnet link carries no
// locator (§9.1, D-LD-4).
export const buildDeepLink = (
  origin: string,
  namespace: string,
  repository: string,
  endpoint: string,
  token: string,
): string =>
  buildProviderDeepLink(origin, 'local', namespace, repository, 'live', endpoint, token);

// The page/chrome taxonomy, ONE home (R6): a `page.*` region IS the page a
// present route shows; `stage.*` is where a present route's previewed app
// MOUNTS, so an override there is plausibly visible and the invisible-override
// rule does not hold for it. Everything else — panel.*, modal.*, mainpane.*,
// widget.*, task.*, and whatever chrome kinds come next — renders only inside
// an /edit/ view (the spec's open-ended editor-chrome property, and the host
// registry's own region list), so the warning covers them all (round-2
// finding: enumerating panel./modal. left the trap silently reachable for the
// rest).
const isStageRegion = (region: string): boolean => region.startsWith('stage.');
const isChromeRegion = (region: string): boolean => !isPageRegion(region) && !isStageRegion(region);
const isPresentRoute = (path: string): boolean => path.startsWith('present/');

// §6.8: turn a `--preview` value into the deep-link path (after the origin, no
// leading slash). Accepts `owner/repo[@ref]` / `github/owner/repo[@ref]` (→ a
// `present/github/…/<ref>/` run route, default ref `main`), or a verbatim
// `present/…` / `edit/…` route passed through unchanged. An empty path (no
// `--preview`) lets the host load its default landing.
export const parsePreviewPath = (spec: string): string => {
  const s = spec.trim().replace(/^\/+/, '');
  if (isPresentRoute(s) || s.startsWith('edit/')) return s; // verbatim route
  const [repoPart, ref = 'main'] = s.replace(/^github\//, '').split('@');
  const segs = repoPart.split('/').filter(Boolean);
  if (segs.length !== 2) {
    throw new Error(
      `Invalid --preview: "${spec}" (expected owner/repo[@ref] or a present/… route)`,
    );
  }
  const [owner, repo] = segs;
  return `present/github/${owner}/${repo}/${ref}/`;
};

const isPageRegion = (region: string): boolean => region.startsWith('page.');

// When `--preview` is omitted, pick a default route that actually SHOWS the
// overridden region: editor-chrome regions (panel.*, modal.*, …) only render inside
// an /edit/ view, so default to a blank editor (`edit/new`); a full-page `page.*`
// region IS the page, so the host's default landing (empty path) shows it.
export const defaultPreviewPath = (region: string): string =>
  isPageRegion(region) ? '' : 'edit/new';



// R3-867 — a present route renders NO editor-chrome region, so a `panel.*`
// (or `modal.*`) override on one loads invisibly: the dev server serves the
// tree, the host binds the region, and nothing appears — the exact trap §6.8's
// original worked example fell into. Pure so the warning is unit-testable.
export const regionPreviewWarning = (region: string, previewPath: string): string | null => {
  if (!isChromeRegion(region)) return null;
  if (!isPresentRoute(previewPath)) return null;
  return (
    `warning: --region ${region} on a present route loads invisibly — present mode renders no ` +
    `${region} panel. Use --preview edit/… (or drop --preview: chrome regions default to ` +
    `edit/new).`
  );
};

// §6.8 flipped deep link: the PATH is the previewed (GitHub) app — or empty for
// the host default landing — and the local source rides the fragment as a
// dev-override directive (`ir-dev-region`/`ir-dev-source`) alongside the §6.4
// locator. The host binds the named region to the local source; the previewed
// app loads normally. The region directive and token are consumed-and-stripped
// before any sandbox handoff (token hygiene, §6.4).
export const buildRegionDeepLink = (
  origin: string,
  source: string,
  region: string,
  endpoint: string,
  token: string,
  previewPath: string,
): string =>
  withDirectives(buildLocatorLink(origin, previewPath, endpoint, token), regionDirectives(region, source));

const regionDirectives = (region: string, source: string): Record<string, string> => ({
  'ir-dev-region': region,
  'ir-dev-source': source,
});

const projectRoot = (path: string | undefined): string => {
  const root = resolve(path ?? process.cwd());
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`${root} is not a directory`);
  }
  return root;
};

/** `dev pair [<repo-path>]`: print a new code for a running tailnet `dev`. */
export const runDevPair = (args: ParsedArgs): number => {
  const { code, expiresAt } = mintPairingCode(ensureProjectDir(projectRoot(args.positionals[1])), 'read');
  if (args.flags.json === true) {
    process.stdout.write(JSON.stringify({ code, expiresAt }) + '\n');
  } else {
    printCode(code);
  }
  return 0;
};

const printCode = (code: string): void => {
  console.log(`Pairing code: ${code}`);
  console.log(
    `Valid for ${PAIRING_TTL_MS / 60000} minutes, for one browser. Enter it with the endpoint ` +
      'under Settings > Local endpoints.',
  );
};

/** Everything a tailnet session needs before the server starts. */
const bindTailnet = async (
  args: ParsedArgs,
  root: string,
  namespace: string,
): Promise<NonNullable<DevServerOptions['bind']>> => {
  if (args.flags.open) {
    throw new Error(
      '--open does not work with --bind tailscale: a browser on this machine cannot pair with ' +
        'it. For a browser on this machine, run dev without --bind.',
    );
  }
  // The folder is checked before anything is written or asked.
  const dir = ensureDevDir(root);
  const { bin, host, address, peerGate } = await joinTailnet(
    flagValue(args.flags, 'host'),
    allowLoginFlags(args),
  );
  const { cert, key, keyPath } = resolveTailscaleCert(host, [dir], {
    certPath: flagValue(args.flags, 'cert'),
    bin,
  });
  refuseInsideProject('The TLS key', keyPath, root);
  return { host, address, cert, key, pairing: { dir: ensureProjectDir(root), namespace, peerGate } };
};

export const runDev = async (args: ParsedArgs): Promise<number> => {
  if (args.flags.help || args.flags.h) {
    console.log(DEV_USAGE);
    return 0;
  }
  if (args.positionals[0] === 'pair') return runDevPair(args);

  const root = projectRoot(args.positionals[0]);
  const ignoredRoot = ignoredRootProblem(root);
  if (ignoredRoot !== null) throw new Error(ignoredRoot);
  const keys = leftoverTlsKeys(root);
  if (keys === null) {
    console.error('warning: Could not search for leftover TLS keys. Check the project for .ts.net.key files.');
  }
  for (const name of keys ?? []) {
    console.error(
      `warning: ${join(root, name)} looks like a TLS key an earlier version of dev left in the ` +
        'project, where the page can read it. Delete it and its .crt; dev keeps its own elsewhere now.',
    );
  }

  const portFlag = flagValue(args.flags, 'port');
  const port = portFlag === undefined ? DEFAULT_PORT : Number(portFlag);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port: ${portFlag}`);
  }
  const origin = flagValue(args.flags, 'origin') ?? DEFAULT_ORIGIN;
  // LD-3: refuse an unrecognized --origin unless --origin-unsafe is given too.
  if (!isRecognizedOrigin(origin) && args.flags['origin-unsafe'] !== true) {
    throw new Error(
      `Refusing --origin ${origin}: not a recognized immediately.run, loopback, or ` +
        `preview origin. Re-run with --origin-unsafe to allow it (the per-session ` +
        `token still gates every request).`,
    );
  }

  // R3-77: resolve the optional dev LLM proxy (flags + IR_DEV_LLM_* env). Throws a
  // clear error on a malformed --llm-url or a missing --llm-model.
  const llmConfig = resolveDevLlmConfig(args.flags);

  // §9.1 bind selection. `localhost` (default) is the v1 loopback path; `tailscale`
  // serves HTTPS on the tailnet interface for cross-machine / iPhone-Safari use.
  const bindMode = (flagValue(args.flags, 'bind') ?? 'localhost').toLowerCase();
  if (bindMode !== 'localhost' && bindMode !== 'tailscale') {
    throw new Error(`Invalid --bind: ${bindMode} (expected 'localhost' or 'tailscale')`);
  }
  if (bindMode === 'localhost' && allowLoginFlags(args).length > 0) {
    throw new Error('--allow-login applies to --bind tailscale only.');
  }

  // §6.8: serve the working tree as a UI *region* (not the previewed app). The
  // preview then loads from GitHub; --preview selects it (default: edit/new for
  // chrome regions, the platform landing for page.*). --preview without
  // --region is meaningless and refused.
  const region = flagValue(args.flags, 'region');
  const previewFlag = flagValue(args.flags, 'preview');
  if (previewFlag !== undefined && region === undefined) {
    throw new Error(
      '--preview requires --region (it selects the previewed app while a UI region is served from local).',
    );
  }
  if (region !== undefined && !region.includes('.')) {
    throw new Error(`Invalid --region: "${region}" (expected a region id like panel.files).`);
  }
  const previewPath =
    previewFlag !== undefined
      ? parsePreviewPath(previewFlag)
      : region !== undefined
        ? defaultPreviewPath(region)
        : '';
  // R3-867: name the invisible-override trap instead of serving it silently.
  const previewWarn =
    region !== undefined ? regionPreviewWarning(region, previewPath) : null;
  if (previewWarn !== null) console.error(previewWarn);

  // Per-session secret: any web page can fetch the dev server, so every request
  // must present this token (spec §8) — the load-bearing control on both binds.
  const token = randomBytes(24).toString('base64url');

  const projectName = sanitizeProjectName(basename(root));
  // LD2-1: the namespace carries the invoked-path disambiguator; repository stays
  // the bare project name (`local/<name>-<hash8>/<name>/live`). R3-422 `--fresh`
  // salts it with per-run entropy so the host mints a brand-new appKey (no prior
  // grants/overlay) without the tree having to be copied.
  const freshSalt = args.flags.fresh === true ? `\u0000fresh:${randomBytes(8).toString('hex')}` : '';
  const namespace = `${projectName}-${identityHash8(root, freshSalt)}`;
  // Before the server starts: every reason not to serve on the tailnet.
  const bind = bindMode === 'tailscale' ? await bindTailnet(args, root, namespace) : undefined;

  const handle = await startDevServer({
    root,
    origin,
    token,
    port,
    bind,
    ...(llmConfig ? { llm: llmConfig.upstream } : {}),
  });
  // The endpoint the iPhone/browser connects to: real https tailnet URL under a
  // tailnet bind, loopback http otherwise.
  const endpoint = bind
    ? `https://${bind.host}:${handle.port}`
    : `http://127.0.0.1:${handle.port}`;
  // §6.8: a --region run flips the deep link — the path is the previewed GitHub
  // app (or empty for the host default landing) and the local source binds to the
  // named UI region via the fragment. Otherwise the local source IS the preview.
  // Under a tailnet bind the same link has no locator: it is meant to be sent to
  // another device, and the host takes the endpoint and token from the connection
  // the user paired there (§9.1, D-LD-4).
  const source = `local/${namespace}/${projectName}/live`;
  let url: string;
  if (bind) {
    url =
      region !== undefined
        ? withDirectives(buildPlainLink(origin, previewPath), regionDirectives(region, source))
        : buildProviderLink(origin, 'local', namespace, projectName, 'live');
  } else {
    url =
      region !== undefined
        ? buildRegionDeepLink(origin, source, region, endpoint, token, previewPath)
        : buildDeepLink(origin, namespace, projectName, endpoint, token);
  }
  // R3-77: when the `/llm` proxy is configured, signal the host to route
  // `llm.chat@1` through `${endpoint}/llm` with `ir-transport=llm` (the same param
  // `immediately.run llm` emits), and carry the chosen model as `ir-llm-model`. The
  // key is NEVER in the link — it lives server-side on this machine; only the
  // (non-secret) transport flag + model id ride along, beside the host-only `ir-*`
  // params, all stripped before any sandbox handoff.
  if (llmConfig) {
    url = withDirectives(url, { 'ir-transport': 'llm', 'ir-llm-model': llmConfig.model });
  }
  // The first code. `dev` never prints a later one by itself, or five wrong
  // guesses would only buy the next five; `dev pair` prints it when asked.
  const code = bind ? mintPairingCode(bind.pairing.dir, 'read').code : undefined;

  if (args.flags.json === true) {
    // A3 (§10): exactly one JSON line on stdout once listening; everything else
    // (so an agent can parse stdout without scraping prose) goes to stderr. The
    // base four fields never change; `region`/`preview` are additive (§6.8).
    process.stdout.write(
      JSON.stringify({
        url,
        endpoint,
        // A tailnet session's token leaves this process through `/pair` only.
        ...(code === undefined ? { token } : { code }),
        port: handle.port,
        ...(region !== undefined ? { region, preview: previewFlag ?? null } : {}),
      }) + '\n',
    );
    console.error(`Serving ${root} (read-only) on ${endpoint} for ${origin}. Ctrl-C to stop.`);
  } else {
    console.log(`Serving ${root} (read-only) on ${endpoint}`);
    if (freshSalt) {
      console.log('Fresh identity (--fresh): the host will mint a new appKey with no prior grants.');
    }
    if (bind) console.log(`Bound to the tailnet interface ${bind.address} (tailnet peers only).`);
    if (code !== undefined) {
      console.log(`Endpoint: ${endpoint}`);
      printCode(code);
      console.log(`For another code: immediately.run dev pair ${root}`);
    }
    console.log(`Allowed origin: ${origin}`);
    if (llmConfig) {
      console.log(
        `LLM proxy: llm.chat → ${llmConfig.upstream.baseUrl} (model ${llmConfig.model}, ` +
          `key injected server-side${llmConfig.upstream.apiKey ? '' : ' — none configured'}).`,
      );
    }
    if (region !== undefined) {
      console.log(
        `Serving as UI region: ${region} ` +
          `(preview: ${previewFlag ?? (previewPath || 'platform landing')})`,
      );
    }
    console.log(`immediately.run dev URL: ${url}`);
    console.log('Press Ctrl-C to stop. Keep this running while the page is open.');
  }

  if (args.flags.open) {
    openInBrowser(url);
  }

  // Run until interrupted; close the server cleanly on SIGINT/SIGTERM. R3-422:
  // runUntilShutdown destroys the live SSE connections and force-exits past a
  // grace period, so a plain `kill` (SIGTERM) always terminates the process —
  // see its doc comment for the mechanism behind the old hang.
  return await runUntilShutdown(handle);
};
