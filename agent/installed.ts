import {
  type AppEntry,
  AppConfigError,
  appNameOf,
  DEPLOY_CONFIG_PATH,
  type DeployConfig,
  domainsOverlap,
  parseDeployConfig,
} from "./app-config";
import { appSecretsDir } from "./config";
import { GitHubError } from "./github";
import type { AppSource } from "./load";
import { shortSha } from "./naming";
import type { AppOnServer } from "./newts";

// The apps are the repos the agent's GitHub App is installed on (BAN-119).
// The App is private, so only its owner can install it on a repo, which
// makes its installation as safe a list as a file on the server. A repo is an
// app when its `main` has a deploy config. Its name is the config's `name`,
// or else its repo's name, lowercased (app-config.ts's appNameOf).
//
// Only live duplicates are refused: two installed repos that claim one name,
// or whose domains overlap, are both refused until one of them moves, and so
// is a repo that claims a name an app being torn down still holds. Nothing
// else remembers who had a name.

/** What a repo's `main` makes of it, as far as the loop goes. */
type Read =
  /** No `main` (no `commit` then), or no deploy config on it: not an app. */
  | { kind: "none"; why: string; commit?: string }
  | { kind: "refused"; commit: string; why: string }
  | { kind: "app"; commit: string; config: DeployConfig; name: string };

/** An app found this loop, with its config as `main` had it at `commit`. */
export type FoundApp = { entry: AppEntry; commit: string; config: DeployConfig };

/** One installed repo's claim: the name and domain its config gives it. */
export type Claim = { repo: string; name: string; domain: string };

/**
 * Each claim's refusal, by its repo: a name that another claim, or an app
 * in `leaving` (being torn down), also has, or a domain that overlaps
 * another claim's. A claim with none is missing from the map. Pure, so it is
 * unit-tested.
 */
export function pickApps(claims: Claim[], leaving: AppOnServer[]): Map<string, string> {
  const refused = new Map<string, string>();
  for (const claim of claims) {
    const held = leaving.find((app) => app.name === claim.name);
    const named = claims.find((other) => other !== claim && other.name === claim.name);
    const overlapping = claims.find(
      (other) => other !== claim && domainsOverlap(other.domain, claim.domain),
    );
    if (held !== undefined) {
      refused.set(
        claim.repo,
        `${held.repo}'s app, which is being torn down, holds the name ${claim.name}`,
      );
    } else if (named !== undefined) {
      refused.set(claim.repo, `${named.repo} claims the name ${claim.name} too`);
    } else if (overlapping !== undefined) {
      refused.set(
        claim.repo,
        `${overlapping.repo}'s domain ${overlapping.domain} overlaps its domain ${claim.domain}`,
      );
    }
  }
  return refused;
}

/** Whether `main` itself is missing: no branch (404), or an empty repo (409). */
const noMain = (error: unknown) =>
  error instanceof GitHubError && (error.status === 404 || error.status === 409);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The installed apps, found on every loop from the installation's repos. Each
 * repo's config is read again only when its `main` moves. That a repo isn't
 * an app is logged once while it lasts, a refused config once per commit,
 * and a failed read every loop.
 */
export function installedApps() {
  /** Each repo's latest read, by its `owner/name`. */
  const reads = new Map<string, Read>();
  /** The repos last logged as not being apps, with why. */
  const notApps = new Map<string, string>();

  /** The repo's read this loop, or undefined when GitHub couldn't be read. */
  async function read(repo: string, source: AppSource): Promise<Read | undefined> {
    let commit: string;
    try {
      commit = await source.mainCommit();
    } catch (error) {
      if (noMain(error)) return { kind: "none", why: "no main" };
      console.error(`${repo}: couldn't read its main, so its deploys wait: ${errorText(error)}`);
      return undefined;
    }
    const previous = reads.get(repo);
    if (previous?.commit === commit) return previous;
    let text: string | undefined;
    try {
      text = await source.fileAt(DEPLOY_CONFIG_PATH, commit);
    } catch (error) {
      console.error(
        `${repo}: couldn't read its deploy config at main ${shortSha(commit)}, so its deploys wait: ${errorText(error)}`,
      );
      return undefined;
    }
    if (text === undefined) {
      return { kind: "none", why: `no ${DEPLOY_CONFIG_PATH} on main`, commit };
    }
    try {
      const config = parseDeployConfig(text);
      return { kind: "app", commit, config, name: appNameOf(config, repo) };
    } catch (error) {
      if (!(error instanceof AppConfigError)) throw error;
      return { kind: "refused", commit, why: error.message };
    }
  }

  return {
    /**
     * The apps among `repos`, each read through `sourceOf(repo)`, with a
     * line for each one refused (the caller logs each once while it lasts).
     * `leaving` are the apps on the server whose repos left the
     * installation: their names are held until they are torn down.
     */
    async find(
      repos: string[],
      sourceOf: (repo: string) => AppSource,
      leaving: AppOnServer[],
    ): Promise<{ apps: FoundApp[]; refused: string[] }> {
      const found: { repo: string; read: Read }[] = [];
      const claims: Claim[] = [];
      for (const repo of repos) {
        const current = await read(repo, sourceOf(repo));
        const previous = reads.get(repo);
        if (current === undefined) {
          // GitHub failed: the repo waits, but still holds its name.
          if (previous?.kind === "app") {
            claims.push({ repo, name: previous.name, domain: previous.config.domain });
          }
          continue;
        }
        reads.set(repo, current);
        if (current.kind === "none") {
          if (notApps.get(repo) !== current.why)
            console.log(`${repo}: ${current.why}, so it isn't an app`);
          notApps.set(repo, current.why);
          continue;
        }
        notApps.delete(repo);
        if (current.kind === "refused") {
          if (previous?.kind !== "refused" || previous.commit !== current.commit) {
            console.error(
              `${repo}: the deploy config at main ${shortSha(current.commit)} is refused, so nothing of it is deployed until main fixes it: ${current.why}`,
            );
          }
          continue;
        }
        found.push({ repo, read: current });
        claims.push({ repo, name: current.name, domain: current.config.domain });
      }
      const refusals = pickApps(claims, leaving);
      const apps: FoundApp[] = [];
      const refused: string[] = [];
      for (const { repo, read: current } of found) {
        if (current.kind !== "app") continue;
        const why = refusals.get(repo);
        if (why !== undefined) {
          refused.push(`${current.name}: nothing of ${repo} is deployed while ${why}`);
          continue;
        }
        apps.push({
          entry: { name: current.name, repo, secretsDir: appSecretsDir(current.name) },
          commit: current.commit,
          config: current.config,
        });
      }
      return { apps, refused };
    },
  };
}
