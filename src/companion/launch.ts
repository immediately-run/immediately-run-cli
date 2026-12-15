/*
 * The stage a companion is pinned to, and the launch link that opens it
 * (LOCAL_COMPANION_SPEC §3.1). The host accepts only a top-level `present` stage at
 * an exact GitHub commit and bundle path (site-main `companionRunner.ts`
 * `pinnedCompanionStage`), with the connection proposal in the `ir-companion`
 * fragment field, which a browser never sends to a server.
 */
import { COMPANION_HOSTS } from './constants.js';

export interface CompanionStage {
  provider: 'github';
  /** `owner/repository`, lowercase owner as GitHub routes it. */
  repository: string;
  /** The full 40-character commit the stage's source is verified against. */
  commit: string;
  /** The bundle directory inside the repository, with leading and trailing `/`; `/` for the root. */
  bundlePath: string;
}

export interface CompanionLaunch {
  origin: string;
  launchId: string;
  secret: string;
}

const REPOSITORY = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9_.-]+)$/;
const COMMIT = /^[a-f0-9]{40}$/;
const BUNDLE_PATH = /^(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)*\/$/;

/** Throws when the host would refuse to pin this stage. */
export const companionStage = (stage: Omit<CompanionStage, 'provider'>): CompanionStage => {
  const repository = REPOSITORY.exec(stage.repository);
  if (!repository || repository[2] === '.' || repository[2] === '..')
    throw new Error('The stage repository must be a lowercase GitHub owner/repository');
  if (!COMMIT.test(stage.commit)) throw new Error('The stage commit must be a full 40-character commit SHA');
  if (!BUNDLE_PATH.test(stage.bundlePath)) throw new Error('The stage bundle path must start and end with /');
  return { provider: 'github', repository: stage.repository, commit: stage.commit, bundlePath: stage.bundlePath };
};

/** The mediator origin for a launch host; throws for a host the platform does not run companions on. */
export const companionMediator = (host: string): string => {
  const mediator = COMPANION_HOSTS[host.replace(/\/+$/, '')];
  if (!mediator) throw new Error(`Local companions open on ${Object.keys(COMPANION_HOSTS).join(' or ')}`);
  return mediator;
};

/** `<host>/present/github/<owner>/<repo>/<commit>/bundle<path>#ir-companion=<proposal>`. A short-lived secret. */
export const companionLaunchUrl = (host: string, stage: CompanionStage, launch: CompanionLaunch): string => {
  companionMediator(host);
  const proposal = JSON.stringify({ version: 1, origin: launch.origin, launchId: launch.launchId, secret: launch.secret });
  const fragment = new URLSearchParams({ 'ir-companion': proposal });
  return `${host.replace(/\/+$/, '')}/present/github/${stage.repository}/${stage.commit}/bundle${stage.bundlePath}#${fragment}`;
};
