/*
 * The parts every local server of this CLI shares: `dev`, `agent` and `llm`
 * (devServer.ts), `git-serve` (gitServe/server.ts) and local companions
 * (companion/server.ts). Each is an HTTP listener on the user's machine that a
 * hosted immediately.run page, or its mediator page, reaches over loopback (or
 * a tailnet). Each server keeps its own route table and its own credential
 * rule; what is here is what they must all do the same way:
 *
 *  - pin `Host` against DNS rebinding (LOCAL_DEVELOPMENT_SPEC §8, LD-1);
 *  - cap request bodies (LD2-5);
 *  - destroy live connections on close, so a long-lived response cannot keep
 *    the process alive (R3-422);
 *  - shut down on SIGINT/SIGTERM within a bounded grace period (R3-422).
 */
import type * as http from 'node:http';
import type { Socket } from 'node:net';

/** The names a loopback listener answers to. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Host pinning: the name must be one the server is bound as, and a port, when
 * written, must be the accepting socket's. A browser tricked by DNS rebinding
 * sends `Host: attacker.example`, so this runs before the Origin or credential
 * check.
 */
export const isAllowedHost = (
  hostHeader: string | undefined,
  localPort: number,
  allowedHosts: ReadonlySet<string> = LOOPBACK_HOSTS,
): boolean => {
  if (!hostHeader) return false; // HTTP/1.1 requires Host; a missing one is suspect.
  let host = hostHeader;
  let port: string | undefined;
  if (hostHeader.startsWith('[')) {
    // IPv6 literal: [::1] or [::1]:port
    const end = hostHeader.indexOf(']');
    if (end === -1) return false;
    host = hostHeader.slice(1, end);
    const rest = hostHeader.slice(end + 1);
    if (rest.startsWith(':')) port = rest.slice(1);
    else if (rest.length > 0) return false;
  } else {
    const colon = hostHeader.lastIndexOf(':');
    if (colon !== -1) {
      host = hostHeader.slice(0, colon);
      port = hostHeader.slice(colon + 1);
    }
  }
  if (!allowedHosts.has(host.toLowerCase())) return false;
  // A present port must match the accepting socket; absent port still pins host.
  if (port !== undefined && port !== String(localPort)) return false;
  return true;
};

/** {@link isAllowedHost} with the port required (GIT_SERVE_SPEC §10.1, LOCAL_COMPANION_SPEC §4). */
export const isPinnedHost = (
  hostHeader: string | undefined,
  localPort: number,
  allowedHosts: ReadonlySet<string>,
): boolean => {
  if (!hostHeader) return false;
  // `[::1]` alone and `name` alone carry no port; `[::1]:7701` and `name:7701` do.
  const hasPort = hostHeader.startsWith('[') ? /\]:\d+$/.test(hostHeader) : /:\d+$/.test(hostHeader);
  return hasPort && isAllowedHost(hostHeader, localPort, allowedHosts);
};

export type CappedBody = { ok: true; value: Buffer } | { ok: false; status: number; error: string };

/**
 * Read a request body of at most `cap` bytes, so a hostile body cannot grow
 * memory. Over the cap the answer is 413.
 */
export const readCappedBody = (req: http.IncomingMessage, cap: number): Promise<CappedBody> =>
  new Promise((resolve) => {
    const tooLarge: CappedBody = { ok: false, status: 413, error: `body exceeds the ${cap}-byte cap` };
    // Declared too large: answer 413 without reading. Once the body is
    // streaming past the cap, the request is destroyed instead.
    if (Number(req.headers['content-length']) > cap) {
      resolve(tooLarge);
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > cap) {
        resolve(tooLarge);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve({ ok: true, value: Buffer.concat(chunks) }));
    req.on('error', () => resolve({ ok: false, status: 400, error: 'request stream error' }));
  });

export interface ListeningServer {
  port: number;
  /** Stop accepting, destroy every live connection, and resolve once closed. */
  close(): Promise<void>;
}

/**
 * Listen on `address:port` (0 = ephemeral) and track every connection, so
 * `close()` completes even while a long-lived response (an SSE stream, a
 * held keep-alive socket) is open. `http.Server.close()` alone waits for
 * those forever. For a TLS server, 'connection' delivers the raw TCP socket,
 * which is the right thing to destroy.
 */
export const listenTracked = (server: http.Server, port: number, address: string): Promise<ListeningServer> =>
  new Promise((resolve, reject) => {
    const sockets = new Set<Socket>();
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    server.once('error', reject);
    server.listen(port, address, () => {
      const bound = server.address();
      resolve({
        port: typeof bound === 'object' && bound ? bound.port : port,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((e) => (e ? fail(e) : done()));
            for (const socket of sockets) socket.destroy();
          }),
      });
    });
  });

/** How long a signal-initiated shutdown may take before the process is force-exited. */
export const SHUTDOWN_GRACE_MS = 2000;

/**
 * Run a serve-forever command until SIGINT/SIGTERM, then close the server and
 * resolve the process exit code (R3-422). A second signal, or a teardown that
 * outlasts `graceMs`, force-exits instead of wedging. `forceExit` is
 * injectable for tests; production callers use `process.exit`.
 */
export const runUntilShutdown = (
  handle: { close(): Promise<void> },
  options: {
    graceMs?: number;
    /** Extra teardown to run before the server closes (e.g. stop an MCP loop). */
    onShutdown?: () => void;
    forceExit?: (code: number) => void;
  } = {},
): Promise<number> => {
  const graceMs = options.graceMs ?? SHUTDOWN_GRACE_MS;
  const forceExit = options.forceExit ?? ((code: number) => process.exit(code));
  return new Promise<number>((resolveExit) => {
    let shuttingDown = false;
    const shutdown = (): void => {
      if (shuttingDown) {
        // A second Ctrl-C / signal means "now": don't wait out the grace timer.
        console.error('immediately.run: forced exit (second signal).');
        forceExit(1);
        return;
      }
      shuttingDown = true;
      try {
        options.onShutdown?.();
      } catch {
        /* teardown is best-effort on the way out */
      }
      // Wedge backstop: a hung teardown must not strand the process.
      const timer = setTimeout(() => {
        console.error(`immediately.run: teardown exceeded ${graceMs}ms; forcing exit.`);
        forceExit(1);
      }, graceMs);
      timer.unref?.();
      const finish = () => {
        clearTimeout(timer);
        resolveExit(0);
      };
      void handle.close().then(finish, finish);
    };
    // `on`, not `once`: the second signal must reach the force-exit branch.
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
};
