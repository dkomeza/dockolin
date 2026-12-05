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
import type { InstalledRepo } from "./github-app";
import type { AppSource } from "./load";
import { shortSha } from "./naming";
import type { AppOnServer } from "./newts";
import { countdown, type Fate, hours, leaves } from "./teardown";

// The apps are the repos the agent's GitHub App is installed on (BAN-119).
// The App is private, so only its owner can install it on a repo, which
// makes its installation as safe a list as a file on the server. A repo is an
// app when its `main` has a deploy config. Its name is the config's `name`,
// or else its repo's name, lowercased (app-config.ts's appNameOf). A repo is
// known by its numeric ID, so a rename or a transfer within the installation
// changes nothing but the full name the agent shows.
//
// Every loop, the agent lists the installation's repos and the apps on the
// server (their Newts' labels, newts.ts), reads each repo's config, counts
// down and tears down the apps that leave (teardown.ts), and picks the apps
// to deploy:
//
// - An app on the server holds its name while it is there: no other repo
//   gets it, even while its own repo's config is refused, deleted or
//   unreadable, and its own repo always gets it back.
// - A repo that now names its app otherwise waits until its old name's
//   objects are torn down, so one repo never runs two apps.
// - Two installed repos that claim one name nobody holds, or whose domains
//   overlap, are both refused until one of them moves.
//
// Nothing else remembers who had a name.

/** What a repo's `main` makes of it, as far as the loop goes. */
type Read =
  /** No `main` (no `commit` then), or no deploy config on it: not an app. */
  | { kind: "none"; why: string; commit?: string }
  | { kind: "refused"; commit: string; why: string }
  | { kind: "app"; commit: string; config: DeployConfig; name: string };

/** An app found this loop, with its config as `main` had it at `commit`. */
export type FoundApp = { entry: AppEntry; commit: string; config: DeployConfig };

/** One installed repo's claim: the name and domain its config gives it. */
export type Claim = { repo: string; repoId: number; name: string; domain: string };

/** An app on the server, with its fate this loop and when its countdown ends, if it has one. */
export type Holder = AppOnServer & { fate: Fate; endsAt: Date | undefined };

/**
 * Each claim's refusal, by its repo's ID, as the top of this file says. A
 * claim with none is missing from the map. Pure, so it is unit-tested.
 */
export function pickApps(claims: Claim[], holders: Holder[], now: Date): Map<number, string> {
  const refused = new Map<number, string>();
  for (const claim of claims) {
    const moving = holders.find(
      (holder) => holder.repoId === claim.repoId && holder.name !== claim.name,
    );
    const held = holders.find(
      (holder) => holder.name === claim.name && holder.repoId !== claim.repoId,
    );
    const named = claims.find(
      (other) => other.repoId !== claim.repoId && other.name === claim.name,
    );
    const overlapping = claims.find(
      (other) => other.repoId !== claim.repoId && domainsOverlap(other.domain, claim.domain),
    );
    let why: string | undefined;
    if (moving !== undefined) {
      const when =
        moving.endsAt === undefined
          ? "first"
          : `in ${hours(Math.max(0, moving.endsAt.getTime() - now.getTime()))}`;
      why = `${claim.repo} moves from ${moving.name} to ${claim.name}: ${moving.name} is torn down ${when}, then ${claim.name} starts`;
    } else if (held !== undefined) {
      why = leaves(held.fate)
        ? `${held.repo}'s app, which is being torn down, holds the name ${claim.name}`
        : `${held.repo} holds the name ${claim.name}`;
    } else if (named !== undefined && !holders.some((holder) => holder.name === claim.name)) {
      why = `${named.repo} claims the name ${claim.name} too`;
    } else if (overlapping !== undefined) {
      why = `${overlapping.repo}'s domain ${overlapping.domain} overlaps its domain ${claim.domain}`;
    }
    if (why !== undefined) refused.set(claim.repoId, why);
  }
  return refused;
}

/** Whether `main` itself is missing: no branch (404), or an empty repo (409). */
const noMain = (error: unknown) =>
  error instanceof GitHubError && (error.status === 404 || error.status === 409);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Reads each repo's config, again only when its `main` moves. That a repo
 * isn't an app is logged once while it lasts, a refused config once per
 * commit, and a failed read every loop.
 */
function configReader() {
  /** Each repo's latest read, by its ID. */
  const reads = new Map<number, Read>();
  /** The repos last logged as not being apps, with why. */
  const notApps = new Map<number, string>();

  async function fresh({ repo, id }: InstalledRepo, source: AppSource) {
    let commit: string;
    try {
      commit = await source.mainCommit();
    } catch (error) {
      if (noMain(error)) return { kind: "none", why: "no main" } satisfies Read;
      console.error(`${repo}: couldn't read its main, so its deploys wait: ${errorText(error)}`);
      return undefined;
    }
    const previous = reads.get(id);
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
      return { kind: "none", why: `no ${DEPLOY_CONFIG_PATH} on main`, commit } satisfies Read;
    }
    try {
      const config = parseDeployConfig(text);
      return { kind: "app", commit, config, name: appNameOf(config, repo) } satisfies Read;
    } catch (error) {
      if (!(error instanceof AppConfigError)) throw error;
      return { kind: "refused", commit, why: error.message } satisfies Read;
    }
  }

  return {
    /** The repo's latest read, as of the last loop that could read it. */
    last: (id: number) => reads.get(id),

    /** The repo's read this loop, or undefined when GitHub couldn't be read. */
    async read(installed: InstalledRepo, source: AppSource): Promise<Read | undefined> {
      const { repo, id } = installed;
      const current: Read | undefined = await fresh(installed, source);
      if (current === undefined) return undefined;
      const previous = reads.get(id);
      reads.set(id, current);
      if (current.kind === "none") {
        if (notApps.get(id) !== current.why) {
          console.log(`${repo}: ${current.why}, so it isn't an app`);
        }
        notApps.set(id, current.why);
      } else {
        notApps.delete(id);
      }
      if (
        current.kind === "refused" &&
        (previous?.kind !== "refused" || previous.commit !== current.commit)
      ) {
        console.error(
          `${repo}: the deploy config at main ${shortSha(current.commit)} is refused, so nothing of it is deployed until main fixes it: ${current.why}`,
        );
      }
      return current;
    },
  };
}

/** What the loop's apps come from: GitHub, Docker and the teardown in the agent, fakes in tests. */
export type InstalledDeps = {
  /** The repos the GitHub App is installed on: github-app.ts's installedRepos. */
  installedRepos(): Promise<InstalledRepo[]>;
  /** The apps on the server, by their Newts' labels: newts.ts's appsOnServer. */
  appsOnServer(): Promise<AppOnServer[]>;
  /** Tears the app down, giving the data volumes it kept: teardown.ts's tearDown. */
  tearDown(app: string): Promise<{ kept: string[] }>;
  /** A repo's files: its GitHub adapter. */
  sourceOf(repo: string): AppSource;
  log(line: string): void;
  /** Logs a line once while it lasts: main.ts's refusals. */
  note(line: string): void;
};

/**
 * The installed apps, found on every loop as the top of this file says. A
 * failed listing, of the installation or of the apps on the server, keeps
 * the last one and counts nothing down.
 */
export function installedApps(deps: InstalledDeps) {
  const reader = configReader();
  const clock = countdown();
  /** The last successful listing of the installation, which stands while listing fails. */
  let lastRepos: InstalledRepo[] | undefined;
  /** The apps on the server, as last listed, less those torn down since. */
  let lastOnServer: AppOnServer[] = [];

  /** Tears down the apps due, and gives the names of those it finished. */
  async function tearDownDue(due: AppOnServer[], fateOf: (app: AppOnServer) => Fate) {
    const gone = new Set<string>();
    for (const app of due) {
      try {
        const { kept } = await deps.tearDown(app.name);
        gone.add(app.name);
        const fate = fateOf(app);
        const why =
          fate.kind === "moved"
            ? `since ${app.repo} now names its app ${fate.to}`
            : `since ${app.repo} left the GitHub App's installation`;
        deps.log(
          kept.length === 0
            ? `${app.name}: torn down, ${why}. It had no data volumes`
            : `${app.name}: torn down, ${why}. Kept its data volumes, with their Snapshots: delete them by hand once you no longer need them: docker volume rm ${kept.join(" ")}`,
        );
      } catch (error) {
        deps.note(
          `${app.name}: couldn't finish its teardown, so it is tried again next loop: ${errorText(error)}`,
        );
      }
    }
    return gone;
  }

  return {
    /** This loop's apps to deploy. */
    async find(now: Date): Promise<FoundApp[]> {
      const listed = await deps.installedRepos().catch((error: unknown) => {
        deps.note(
          `Couldn't list the repos the GitHub App is installed on, so the last list stands, and no app is counted down or torn down: ${errorText(error)}`,
        );
        return undefined;
      });
      if (listed !== undefined) lastRepos = listed;
      const onServer = await deps.appsOnServer().catch((error: unknown) => {
        deps.note(
          `Couldn't list the apps on the server, so no app is counted down or torn down: ${errorText(error)}`,
        );
        return undefined;
      });
      if (onServer !== undefined) lastOnServer = onServer;
      const repos = lastRepos ?? [];

      // Every repo's config, this loop's read or, when GitHub failed, undefined.
      const reads = new Map<number, Read | undefined>();
      for (const installed of repos) {
        reads.set(installed.id, await reader.read(installed, deps.sourceOf(installed.repo)));
      }
      const installedIds = new Set(repos.map((installed) => installed.id));
      const fateOf = (app: AppOnServer): Fate => {
        if (!installedIds.has(app.repoId)) return { kind: "left" };
        const read = reads.get(app.repoId);
        if (read === undefined) return { kind: "unknown" };
        if (read.kind === "app" && read.name !== app.name) return { kind: "moved", to: read.name };
        return { kind: "stays" };
      };

      if (listed !== undefined && onServer !== undefined) {
        const { due, lines } = clock.update(onServer, fateOf, now);
        for (const line of lines) deps.log(line);
        // A name is free in the same loop its teardown ends.
        const gone = await tearDownDue(due, fateOf);
        lastOnServer = lastOnServer.filter((app) => !gone.has(app.name));
      }

      const claims: Claim[] = [];
      const candidates: { installed: InstalledRepo; read: Extract<Read, { kind: "app" }> }[] = [];
      for (const installed of repos) {
        const read = reads.get(installed.id) ?? reader.last(installed.id);
        if (read?.kind !== "app") continue;
        claims.push({
          repo: installed.repo,
          repoId: installed.id,
          name: read.name,
          domain: read.config.domain,
        });
        // One GitHub couldn't read this loop waits, but still claims its name.
        if (reads.get(installed.id) !== undefined) candidates.push({ installed, read });
      }
      const holders = lastOnServer.map((app) => ({
        ...app,
        fate: fateOf(app),
        endsAt: clock.endsAt(app.name),
      }));
      const refusals = pickApps(claims, holders, now);
      const apps: FoundApp[] = [];
      for (const { installed, read } of candidates) {
        const why = refusals.get(installed.id);
        if (why !== undefined) {
          deps.note(`${read.name}: nothing of ${installed.repo} is deployed while ${why}`);
          continue;
        }
        apps.push({
          entry: {
            name: read.name,
            repo: installed.repo,
            repoId: installed.id,
            secretsDir: appSecretsDir(read.name),
          },
          commit: read.commit,
          config: read.config,
        });
      }
      return apps;
    },
  };
}
