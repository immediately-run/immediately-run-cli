/*
 * What a server needs to serve on the tailnet: the address to bind, the name a
 * browser uses, and the peer gate (GIT_SERVE_SPEC R-GS-16). `dev` and
 * `git-serve` start through here, so they serve the same devices.
 */

import { flagValue, type ParsedArgs } from './args.js';
import type { PeerGateConfig } from './gitServe/peerGate.js';
import {
  readTailnetIdentity,
  resolveAllowLogins,
  tailscaleWhois,
} from './gitServe/tailscaleWhois.js';
import { resolveTailscaleBin, tailscaleSelf } from './tailscale.js';

export interface Tailnet {
  bin: string;
  /** MagicDNS name: the Host pin and the endpoint a browser connects to. */
  host: string;
  /** The node's own tailnet address, IPv4 when it has one. */
  address: string;
  peerGate: PeerGateConfig;
}

/** The values of `--allow-login`, which may be repeated. */
export const allowLoginFlags = (args: ParsedArgs): readonly string[] =>
  args.repeated['allow-login'] ??
  [flagValue(args.flags, 'allow-login')].filter((v): v is string => v !== undefined);

/** Asks the local daemon who this node is. A login that names nobody, or a tagged
 *  node with no login to serve, stops the start here. */
export const joinTailnet = async (
  hostFlag: string | undefined,
  allowLogins: readonly string[],
): Promise<Tailnet> => {
  const bin = resolveTailscaleBin();
  const identity = await readTailnetIdentity(bin);
  const { self } = identity;
  const allowUserIds = resolveAllowLogins(identity, allowLogins);
  return {
    bin,
    host: hostFlag ?? tailscaleSelf(bin).dnsName,
    address: self.addresses.find((ip) => ip.startsWith('100.')) ?? self.addresses[0]!,
    peerGate: { self, allowUserIds, whois: tailscaleWhois(bin) },
  };
};
