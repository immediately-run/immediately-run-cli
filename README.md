# @immediately-run/cli

Command-line tools for [immediately.run](https://immediately.run).

## Install

```sh
npm i -g @immediately-run/cli
# or run without installing:
npx @immediately-run/cli <command>
```

## `cache-zip`

Build a **cached repository zip** from a local git checkout. immediately.run can
load a repo from this zip instead of the GitHub REST API — which is faster and
avoids anonymous rate limits — and still contribute changes back to GitHub,
because the zip embeds a contribute-manifest sidecar
(`.immediately.run/contribute-manifest.json`) carrying the git blob SHAs the
contribute flow needs.

```sh
# From inside a checkout — everything is inferred from git:
npx @immediately-run/cli cache-zip

# Explicit (e.g. in CI, where the checkout may be shallow):
npx @immediately-run/cli cache-zip \
  --owner my-org \
  --repo my-app \
  --ref main \
  --default-branch main \
  --out cached_repositories/main.zip
```

| Option | Default | Description |
| --- | --- | --- |
| `[repo-path]` | cwd | Path to the local git checkout |
| `--owner` | from `origin` remote | Repository owner / namespace |
| `--repo` | from `origin` remote | Repository name |
| `--ref` | current branch | Ref to cache; also the default output filename |
| `--default-branch` | `origin/HEAD` | Repository default branch |
| `--out` | `public/cached_repositories/<owner>/<repo>/<ref>.zip` | Output zip path |
| `--bundle-packages` | off | Bundle the resolved dependency content into the zip (requires the lockset) |
| `--no-prune-packages` | pruning on | With `--bundle-packages`: ship every bundled package whole |

The zip's contents are exactly `git archive HEAD` (the tracked tree) plus the
manifest sidecar.

#### Bundled packages are pruned to what the app reaches

With `--bundle-packages`, a package file is inlined only if an import can reach
it: the walk starts at the specifiers the app's own sources import (plus the
ones the platform always requires, such as `react-dom/client`) and follows each
bundled file's own requires, across packages. Any other JavaScript file is
listed by its size instead of its content, which is the dependency CDN's own
form for a file it does not inline. The runtime still resolves such a file and
fetches it on demand, so the cost of a file the walk missed is one network
request when it is first required, not a missing module.

Pruning leaves a package untouched when it cannot reason about it, and the
summary line says so: the platform-injected packages (`core-js`,
`react-refresh`, `react-error-boundary`), a package with no readable
`package.json`, one that no import reaches, and one that uses `#imports`. It
stands down for the whole zip when the app's import list is incomplete: with
`--no-artifacts`, when a source file produced no artifact (a transform error or
a dynamic import with a computed specifier), or when the app mounts a library
through `resolveFromRegistry` or a git dependency. Pass `--no-prune-packages`
to ship every package whole.

#### The platform's packages are npm's own bytes

The host has hashes for the packages the platform loads beside the SDK: `react`, `react-dom`,
`scheduler`, `react-error-boundary`, `react-refresh` and `core-js`. The sandbox accepts only npm's
own files for those, so when a package is at the platform's version the zip carries it that way,
taken from npm's tarball, and leaves out the dependency CDN's form. A tarball that cannot be
downloaded, or does not match npm's hash, is left out with a warning and the runtime fetches the
package. An app that asks for another version of one of them gets it from the CDN as before.

### Hosting & discovery

immediately.run looks for a repo's cache zip on the repo's own **GitHub Pages**
at:

```
https://<owner>.github.io/<repo>/cached_repositories/<ref>.zip
```

GitHub Pages serves with permissive CORS, so the client can fetch it
cross-origin. The [new-project-template](https://github.com/immediately-run/new-project-template)
ships a GitHub Action that runs `cache-zip` on every push to `main` and deploys
the result to Pages. A `404` (no cache) transparently falls back to the GitHub
API.

Requires the `git` and `zip` binaries on `PATH` (both present on GitHub-hosted
runners).

## `preauth`

Apply an **M1 pre-authorization policy** to an app from the terminal (operator /
CI), so a later headless / `immediately.run dev` / CI run boots with **no consent
prompt** (UI_AS_APPS_SPEC §8.15 M1 / §8.9). It is a thin token-authenticated HTTP
client of the backend `POST /api/v1/preauth` executor, which runs the **same**
§8.9 target check + grant-mint path the in-browser surface uses — the CLI holds no
credentials and no grant logic of its own.

```bash
# pre-grant net:fetch + a host for an app, for the signed-in user behind <idToken>
npx @immediately-run/cli preauth github__acme__headless-runner \
  --capabilities net:fetch \
  --net-fetch https://api.example.com \
  --token "$IMMEDIATELY_RUN_ID_TOKEN"

# or drive it from a policy file: { appKey?, capabilities[], mounts?, netFetchHosts? }
npx @immediately-run/cli preauth github__acme__headless-runner --policy preauth.json
```

The ID token may be passed with `--token` or the `IMMEDIATELY_RUN_ID_TOKEN`
environment variable. The endpoint is `https://immediately.run` by default
(`--origin` to override; non-immediately.run/loopback/preview origins need
`--origin-unsafe`).

**The operator principal** (decided 2026-10-01, TRUST_AND_SAFETY TS-13): the
token is the **operator's own** ID token. Once the backend enforces the operator
gate (`PREAUTH_OPERATOR_REQUIRED=1`), the account behind the token must carry
the `operator` Firebase custom claim or the backend answers 403. An operator
mints the claim on their own account once, in the
[`immediately-run-backend`](https://github.com/immediately-run/immediately-run-backend)
repo: `npm run set-operator-claim -- --uid=<operatorUid>`. See
`preauth --help` for the same note in the command itself.

**Security:** an over-broad (broad-elevated) or unknown capability makes the
backend refuse the **whole** policy (HTTP 422) and mint **nothing** — the command
prints each `{capability, reason}` and **exits non-zero**, so a CI step fails on a
bad policy. Exit codes: `0` applied · `1` refused / mint failed · `2` usage/auth
error · `3` rate-limited / server / network.

## `dev`

Serve a project's working tree to hosted immediately.run, uncommitted edits
included, and print the link that opens it. Nothing is committed or pushed.
`dev --help` lists every option.

```sh
npx @immediately-run/cli dev ./my-app
```

**What it serves.** The files git would show: anything git ignores is hidden, and
so is anything named `.git` or `node_modules`. A link is followed, and served only
when the file it leads to is in the project and visible itself. When git cannot say
whether a file is ignored, the answer is an error (503), never the file. A folder
without a git repository has no ignore rules, so everything else in it is served.

**From another device.** `--bind tailscale` serves over HTTPS to your own devices
on your tailnet. The link then carries no credential, so it is safe to send:

```sh
npx @immediately-run/cli dev ./my-app --bind tailscale
# later, for one more browser:
npx @immediately-run/cli dev pair ./my-app
```

Open the link on the other device and enter the printed endpoint and one-time
pairing code. A code works once, for ten minutes, and dies after five wrong guesses.
Only devices signed in to the tailnet as you can pair, and those of a user named with
`--allow-login`. A browser on the serving machine cannot: use `dev` without `--bind`
there. Each start of `dev` makes a new session, so pair again after a restart.

The code's record and the TLS certificate are kept in `~/.immediately-run/dev/`,
never in the project. Earlier versions wrote the certificate and its key into the
project folder; `dev` names such a key when it finds one, so you can delete it.

## `git-serve`

Serve a directory of **bare git repositories** on this machine to hosted
immediately.run. The page mounts a repository read-only at a real commit, with
no GitHub and no forge in between. Only committed objects are served; no
working tree is read (that is `dev`'s job).

```sh
# Create a repository under a root directory, then push to it with plain git:
npx @immediately-run/cli git-serve init ~/repos notes
git -C ~/code/notes push ~/repos/notes.git main

# Serve every repository under the root and print a link for each:
npx @immediately-run/cli git-serve ~/repos
```

| Option | Default | Description |
| --- | --- | --- |
| `<root>` | required | Directory holding the repositories, each `<root>/<name>.git` |
| `--port` | `7701` | Port to listen on (differs from `dev`'s, so both can run) |
| `--bind` | `localhost` | `tailscale` serves HTTPS on this node's tailnet address to your own devices (below) |
| `--host` | this node's MagicDNS name | Hostname for `--bind tailscale` |
| `--cert` | `<host>.crt` in `<root>/.git-serve/`, `<root>` or the current directory, else minted into `<root>/.git-serve/` by `tailscale cert` | TLS certificate for `--bind tailscale`; its `.key` sibling is the key |
| `--allow-login` | none | With `--bind tailscale`, also serve devices of this tailnet user (repeatable) |
| `--allow-push` | off | With `--bind tailscale`, let git clients push (fast-forward only, no branch deletes) |
| `--allow-commit` | off | Let the browser commit through `POST /commit` (below) |
| `--author` | this machine's git `user.name` and `user.email` | With `--allow-commit`, the author and committer of browser commits, as `"Name <email>"` |
| `--origin` | `https://immediately.run` | Allowed browser origin and deep-link base; the site's local-development mediator origin is admitted with it |
| `--origin-unsafe` | off | Allow an `--origin` outside the recognized set |
| `--json` | off | One JSON line on stdout: `{ endpoint, namespace, port, protocol, allowPush, allowCommit, links: [{ repo, url }] }`, plus `token` on `localhost` only |

With `--allow-commit` it also takes one write, `POST /commit` (see
"Committing from the browser").

What it serves, to a request that carries the session token:

```
GET /meta                          the repositories under the root
GET /meta?repo=<r>                 default branch, branches, tags
GET /meta?repo=<r>&ref=<ref>       the commit and tree a ref names
GET /tree?repo=<r>&ref=<ref>       that commit's whole tree: path, mode, blob SHA, size
GET /blob?repo=<r>&sha=<blobSha>   one blob's bytes
```

- A **repository is a name**, never a path: letters, digits, `_` and `-`. A
  symlinked repository, a nested one, and one that borrows objects through
  `objects/info/alternates` are not served.
- A **ref is a branch, a tag or a 40-hex commit**, looked up exactly. No
  revision expression (`HEAD~1`, `a..b`, `x^{tree}`) is evaluated.
- A **name that is both a branch and a tag** is not resolved: the answer is
  400 with reason `ambiguous`. The server does not pick one for you. Both are
  still listed, and each commit opens by its SHA. Rename or delete one of the
  two on the serving machine to use the name again.
- A **tree with a path segment `.`, `..` or `.git`** (in any case) is not
  listed: `/tree` answers 500. git itself never writes such a tree.
- The **namespace** in the link (`localhost-<20 hex>`) is derived from an id
  kept in `<root>/.git-serve/`. Deleting that directory gives the root's
  repositories a new namespace on the host, with new grants and a fresh overlay.
- Every request must come from the allowed origin (an `Origin` header is
  required), name the server's own host and port, and carry the token in
  `Authorization`. The token is minted per start and is not accepted in a URL.
- A blob stays readable by its SHA for as long as git keeps the object, even
  after the branch that held it moved on. A secret that was ever committed is
  served to a token holder.

### On your tailnet

```sh
# On the machine that holds the repositories:
npx @immediately-run/cli git-serve ~/repos --bind tailscale

# In a second terminal, to connect a browser on any of your devices:
npx @immediately-run/cli git-serve pair ~/repos
```

`pair` prints a one-time code. In the browser, open Settings, Local endpoints,
and enter the endpoint the server printed and the code. The link for a
repository then opens on every device you have connected; it carries no
endpoint and no credential.

- **Only your own devices are served.** For every request the server asks the
  local Tailscale daemon who owns the connecting address, and serves it only if
  that device is signed in as the same tailnet user as this machine (or one
  named with `--allow-login`). A tagged node, an address the daemon does not
  know, the machine's own address and a daemon that does not answer are each
  refused. Do not put `tailscale serve`, Funnel or another proxy in front: every
  request would then arrive from this machine itself and be refused.
- **A device is not enough for a browser.** A browser request also needs the
  token its pairing produced. The server prints no token on a tailnet.
- **A code** works once, for ten minutes, and dies after five wrong guesses from
  anyone. `pair --scope write` grants the `write` scope; the default is `read`.
- While `pair` or `connections` is writing the state files, a pairing request
  waits for them (they take milliseconds). If they are still held after five
  seconds the request fails with a 500; nothing is counted against the code, so
  enter it again.
- **`git-serve connections <root>`** lists the browsers that have paired, and
  `--revoke <id>` removes one: its next request fails. Tokens are stored hashed
  in `<root>/.git-serve/`.
- The namespace on a tailnet is derived from the endpoint
  (`<machine>-<20 hex>` over `https://<machine>.<tailnet>.ts.net:<port>`), so
  changing the port or the machine name makes a new one.
- Peer identity is device identity: every process and every OS user on a device
  signed in as you can reach the server.

### Committing from the browser

```sh
npx @immediately-run/cli git-serve ~/repos --allow-commit
```

With `--allow-commit` the page can commit the edits made in its editor. The
server writes the commit; the browser sends only file contents and a message.

- **One commit, on one branch, as a compare-and-swap.** The request names the
  branch tip the browser saw. If the branch moved meanwhile, nothing is written
  and the browser is told the current tip (409). A new branch names its parent
  commit instead. A tag is never written, and a branch is never rewound. A new
  branch cannot take the name of an existing tag.
- **Paths are checked by git itself**, with its HFS and NTFS protections forced
  on: nothing can be written under `.git` in any spelling. A change to
  `.gitmodules`, and to or under a symlink or a submodule, is refused as well.
- **File modes are never the request's.** A new file is `100644`; a changed file
  keeps its mode.
- **The author is this machine's** git identity, or `--author`. The request
  carries none. Each commit ends with a `Git-Serve-Connection:` trailer naming
  the connection that made it (`loopback` on localhost). When the message
  already ends in trailers (`Signed-off-by:`), the line joins them.
- **Two gates on a tailnet.** The server must run with `--allow-commit`, and the
  browser's connection must have been paired with `pair --scope write`. On
  localhost the flag is the one gate.
- **About 3 MiB of file content per commit**, across all files (4 MiB of request
  body). A larger change is a job for `git push`.

### Plain git against the same server

On a tailnet the server also answers git's own HTTP protocol, so stock git
works from any of your devices, with no credential helper to set up:

```sh
git clone https://<machine>.<tailnet>.ts.net:7701/notes.git
```

- `git clone` and `git fetch` are always on for your own devices (the peer
  check above is the whole gate; there is no token on these routes).
- `git push` needs the server started with `--allow-push`. A push can only
  touch branches: it must be a fast-forward and cannot delete one, and a tag
  (or any other ref) cannot be pushed, moved or deleted. Rewriting a branch or
  tagging means doing it on the serving machine's disk.
- Every pushed object is checked (`receive.fsckObjects`). A push that carries
  a tree entry named `.`, `..` or `.git`, or any other object `git fsck`
  refuses, is rejected whole. History that already has such objects (some old
  imported repositories do) has to be pushed to the path on the serving machine.
- A repository's own config cannot turn push on, or force-pushes, deletes and
  unchecked objects back on: the server sets `http.receivepack`,
  `receive.denyNonFastForwards`, `receive.denyDeletes` and
  `receive.hideRefs` and `receive.fsckObjects` itself for every request.
- On a tailnet, git requests have an idle timeout and can keep uploading as
  long as progress continues.
- Only `/<name>.git/info/refs?service=…`, `/<name>.git/git-upload-pack` and
  `/<name>.git/git-receive-pack` are served. The file routes of the older
  "dumb" protocol are not.
- Nothing is created by pushing to a name that does not exist. Use
  `git-serve init`.
- A browser cannot use these routes: a request that carries an `Origin` or a
  `Sec-Fetch-*` header is refused, and no CORS header is ever sent.
- On `localhost` these routes do not exist: the repository is on the same disk,
  so push to its path.

## `companion`

A local companion is a program on the user's computer whose typed methods an
immediately.run app can call. The user approves them in the host's permission
dialog: the host shows the methods the program offers, and the user can
disconnect at any time (LOCAL_COMPANION_SPEC in the docs repo). Like `dev`, it
is a local server that the hosted site reaches through its mediator page; it
uses the same Host pinning, body caps and shutdown as `dev` and `git-serve`,
with an encrypted, consent-gated wire instead of a bearer token.

The quickest way to run one is a module with the methods and their handlers:

```js
// service.mjs
import { CompanionRefusal } from '@immediately-run/cli/companion';

const object = (properties) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});

export const descriptor = {
  schemaVersion: 1,
  methods: [{
    method: 'notes.read',
    title: 'Read a note',
    description: 'Read one note from the notes folder on this computer.',
    paramsSchema: object({ name: { type: 'string' } }),
    resultSchema: object({ text: { type: 'string' } }),
  }],
};

export const handlers = {
  async 'notes.read'({ name }, { signal }) {
    if (name.includes('/')) throw new CompanionRefusal('invalid-params', 'A note name has no slashes');
    return { text: await readNote(name, signal) };
  },
};
```

```bash
# Inside a checkout of the app, with its commit pushed:
immediately.run companion service.mjs --bundle /notes/ --open
# Elsewhere, name the app explicitly:
immediately.run companion service.mjs --repo you/notes-app --commit <40-hex sha> --bundle /notes/
```

The command prints a link (it carries a launch secret: keep it private). The
link works once, within 5 minutes. The process exits when the user disconnects
or on Ctrl-C. `--origin https://local.immediately.run` targets a local platform
stack, and `--json` prints `{ url, origin }` for scripts.

### Connect the browser app

Use the ordinary app and editor. The root `package.json` in this example has
`"main": "notes/entry.ts"`. The CLI commit selects a compatible base. The host
keeps the approved methods available to the stage across present/edit switches
and edits to that program. The editor itself gets no grant. A page reload or
change of program needs a new launch. Keep local policy in the handlers.

Generate the browser code at build time, before committing the bundle. This is
also how to keep the manifest in sync when you add a method:

```js
import { readFile, writeFile } from 'node:fs/promises';
import { companionApp } from '@immediately-run/cli/companion';
import { descriptor } from './service.mjs';

const { request, source } = companionApp(descriptor);
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const config = pkg['immediately.run'] ??= {};
(config.requests ??= {})['companion:invoke'] = request;
await writeFile('package.json', JSON.stringify(pkg, null, 2) + '\n');
await writeFile('notes/companion.mjs', source);
```

In the app, import the generated module with a relative path:

```js
import { invoke } from './companion.mjs';
const { text } = await invoke('notes.read', { name: 'today' });
```

`invoke` checks the current offer and both schemas before sending arguments.
The generated module has no npm imports, server handlers or launch credentials.
If your bundle already contains a public descriptor, write `client` instead of
`source` and call its `createCompanionClient(descriptor)` to obtain `invoke`.
The local process still validates each request and controls any confirmations.

### As a library (`@immediately-run/cli/companion`)

A program with its own command line, such as an installer with its own flags,
calls the same code that the command does:

```js
import { createCompanion, openInBrowser, runUntilShutdown } from '@immediately-run/cli/companion';
import { descriptor, handlers } from './service.mjs';

const companion = await createCompanion({
  descriptor,
  handlers,
  // The app the connection is for, pinned to an exact commit.
  stage: { repository: 'you/notes-app', commit: '<40-hex sha>', bundlePath: '/notes/' },
  // host: 'https://local.immediately.run', // for a local platform stack
});

console.log(companion.launchUrl); // carries the launch secret: show it only to the user
openInBrowser(companion.launchUrl);
// Exit on Ctrl-C, or once the launch expires or the user disconnects.
await Promise.race([runUntilShutdown(companion), companion.ended]);
```

- Arguments are checked against `paramsSchema` before a handler runs, and
  results against `resultSchema` before they leave. A handler that throws
  `CompanionRefusal(code, message)` sends that refusal. Any other error reaches
  the app as `unknown`, and `onError` receives it.
- Each connection handles one invocation at a time. `signal` aborts when the
  user disconnects.
- For an action that changes something, ask the app to preview it first and
  confirm the preview with `createApprovalStore()`, or in the terminal with
  `confirmInTerminal()`.
- To test without a browser, use `connectTestHost(launchUrl)`. It plays the
  host's side of the protocol (describe, attach, invoke and disconnect).
- `listenCompanion`, `makeCompanionWire` and the protocol constants are
  exported for a companion that needs to manage the layer below.

Needs Node.js 20 or later (global WebCrypto).

## Verify (the CI/deploy gate)

`npm run verify` runs this repo's full CI gate in one command — `test` (build +
sidecar-literal check + the `node --test` suite) → `build`. Run it before pushing; it is
the same set of checks CI enforces, so a local green equals a green CI. (Ways of working
§4: the local verify gate must equal the deploy gate — one `npm run verify` per repo.)
