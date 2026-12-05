import { rmSync } from "node:fs";
import { failure, lines } from "./docker";
import { newtsNames } from "./naming";
import { NEWTS, newtEnvFile, type AppOnServer } from "./newts";
import type { Pangolin } from "./pangolin";
import { run } from "./run";

// Removing an app (BAN-119). The GitHub App's installation is the list of
// apps, so an app whose repo leaves it stops deploying at once, and is torn
// down once its repo has been missing from every successful listing for 24
// hours. Its repo coming back before then cancels that. So does an app whose
// repo now names its app otherwise, by a config that reads fine: the old
// name's objects are torn down after the same 24 hours, then the new name
// starts. Naming it back, by a config that reads fine, cancels that; a
// broken or missing config pauses it. A failed listing never counts. The
// countdown lives in memory: a restart starts it again, which only delays
// the teardown. Nothing else tears an app down: a deploy config deleted from
// `main`, or refused, only stops its deploys.
//
// The apps on the server are found from their Newts' labels (newts.ts), so
// one whose repo left while the agent was down is still found. The teardown
// needs nothing of the app's config, which may be gone: it works from
// Docker's labels and project names and from the app's Pangolin sites, by
// their niceIds. It keeps each installation's data volume, `<app>-<env>-data`,
// with its Snapshots, for a person to delete, and leaves GHCR's images and
// GitHub's Deployments alone. Every step is safe to run again, and the
// app's Newts, its record, go last, so a teardown cut short is tried again on
// the next loop, never half-forgotten.

export const TEARDOWN_AFTER_MS = 24 * 60 * 60_000;
/** How often a countdown says how long is left. */
export const REMIND_EVERY_MS = 60 * 60_000;
const HOUR_MS = 60 * 60_000;

/** What a loop makes of an app on the server. */
export type Fate =
  /** Its repo is installed and keeps its name, or has no config that says otherwise. */
  | { kind: "stays" }
  /**
   * Its repo's config couldn't be read this loop, or, while it moves to
   * another name, is refused or missing: its countdown neither starts,
   * moves on, is cancelled nor ends.
   */
  | { kind: "unknown" }
  /** Its repo left the installation. */
  | { kind: "left" }
  /** Its repo's config, which reads fine, names its app `to`. */
  | { kind: "moved"; to: string };

/** Whether a fate counts an app down. */
export const leaves = (fate: Fate): fate is Extract<Fate, { kind: "left" | "moved" }> =>
  fate.kind === "left" || fate.kind === "moved";

/** `n hours`, or `1 hour`. */
const hours = (ms: number) => {
  const count = Math.ceil(ms / HOUR_MS);
  return `${count} ${count === 1 ? "hour" : "hours"}`;
};

/** Each app's countdown, from the first successful listing that made it leave. */
export function countdown() {
  const started = new Map<string, { since: Date; reminded: Date; fate: Fate }>();
  return {
    /**
     * One loop whose listings succeeded, with `apps` on the server and each
     * one's fate: the apps due to be torn down now, and the lines to log.
     * Due stays due on every loop until the app is gone from the server.
     */
    update(
      apps: AppOnServer[],
      fateOf: (app: AppOnServer) => Fate,
      now: Date,
    ): { due: AppOnServer[]; lines: string[] } {
      const due: AppOnServer[] = [];
      const said: string[] = [];
      for (const name of started.keys()) {
        if (!apps.some((app) => app.name === name)) started.delete(name);
      }
      for (const app of apps) {
        const fate = fateOf(app);
        const running = started.get(app.name);
        if (fate.kind === "unknown") continue;
        if (!leaves(fate)) {
          if (running !== undefined) {
            started.delete(app.name);
            said.push(
              running.fate.kind === "moved"
                ? `${app.name}: ${app.repo} no longer moves it to ${running.fate.to}, so it won't be torn down`
                : `${app.name}: ${app.repo} is back in the GitHub App's installation, so it won't be torn down`,
            );
          }
          continue;
        }
        if (running === undefined) {
          started.set(app.name, { since: now, reminded: now, fate });
          said.push(
            fate.kind === "moved"
              ? `${app.name}: ${app.repo} now names its app ${fate.to}, so ${app.name}'s deploys stopped. ${app.name} is torn down at ${at(now).toISOString()}, keeping its data volumes, then ${fate.to} starts, unless the name goes back to ${app.name} before then`
              : `${app.name}: ${app.repo} left the GitHub App's installation, so its deploys stopped. It is torn down at ${at(now).toISOString()}, keeping its data volumes, unless the repo is added back before then`,
          );
          continue;
        }
        running.fate = fate;
        const left = at(running.since).getTime() - now.getTime();
        if (left <= 0) {
          due.push(app);
        } else if (now.getTime() - running.reminded.getTime() >= REMIND_EVERY_MS) {
          running.reminded = now;
          said.push(
            `${app.name}: torn down in ${hours(left)}, at ${at(running.since).toISOString()}, unless ${
              fate.kind === "moved"
                ? `${app.repo}'s config names it ${app.name} again`
                : `${app.repo} is added back to the GitHub App's installation`
            }`,
          );
        }
      }
      return { due, lines: said };
    },

    /** Whether the app is counting down because its repo now names it otherwise. */
    moving(name: string): boolean {
      return started.get(name)?.fate.kind === "moved";
    },
  };
}

/** When a countdown started at `since` ends. */
const at = (since: Date) => new Date(since.getTime() + TEARDOWN_AFTER_MS);

/**
 * Docker's objects, a line each: containers as `<project>\t<environment
 * label>`, networks as `<project>`, and volumes as `<name>\t<project>\t<environment label>`.
 */
export type TeardownListed = { containers: string; networks: string; volumes: string };

/** Each line of a listing, split at its tabs. */
const fields = (text: string) => lines(text).map((line) => line.split("\t"));

/** What a teardown removes of Docker's, and the data volumes it keeps. */
export type TeardownTargets = { previews: string[]; longLived: string[]; dataVolumes: string[] };

/**
 * The app's Previews' projects, `<app>-pr-<N>` and `<app>-slug-<slug>`,
 * by name, and its installations', `<app>-<env>`, by the environment label
 * of their containers or data volumes, and its data volumes, `<app>-<env>-data`
 * with that label. Never a project of any other name, such as `banki-preview`,
 * which banki's own agent was, and starts like banki's. Pure, so it is
 * unit-tested.
 */
export function teardownTargets(app: string, listed: TeardownListed): TeardownTargets {
  const preview = new RegExp(`^${app}-(?:pr-[1-9][0-9]*|slug-[a-z0-9-]+)$`);
  const projects = [
    ...fields(listed.containers).map(([project = ""]) => project),
    ...fields(listed.networks).map(([project = ""]) => project),
    ...fields(listed.volumes).map(([, project = ""]) => project),
  ];
  const environments = new Set<string>();
  for (const [, environment = ""] of fields(listed.containers)) {
    if (environment !== "") environments.add(environment);
  }
  const dataVolumes: string[] = [];
  for (const [name = "", , environment = ""] of fields(listed.volumes)) {
    if (environment !== "" && name === `${app}-${environment}-data`) {
      environments.add(environment);
      dataVolumes.push(name);
    }
  }
  const newts = newtsNames(app).newtsProject;
  const longLived = [...environments]
    .map((environment) => `${app}-${environment}`)
    .filter((project) => project !== newts && !preview.test(project));
  return {
    previews: [...new Set(projects.filter((project) => preview.test(project)))].toSorted(),
    longLived: [...new Set(longLived)].toSorted(),
    dataVolumes: dataVolumes.toSorted(),
  };
}

/** What a teardown acts through: Docker and Pangolin in the agent, fakes in tests. */
export type TeardownDeps = {
  docker: {
    /** Docker's objects, as {@link teardownTargets} reads them for `app`. */
    list(app: string): Promise<TeardownListed>;
    /** Removes a project's containers and networks, and its volumes when asked to. */
    removeProject(project: string, options: { volumes: boolean }): Promise<void>;
    /** Removes the app's Newts' project: its networks, then its Newts. */
    removeNewts(project: string): Promise<void>;
  };
  pangolin: Pick<Pangolin, "site" | "resources" | "deleteResource" | "deleteSite">;
  /** Where the Newts' env files are: config.ts's NEWTS_DIR in the agent. */
  newtsDir: string;
};

/**
 * Tears the app down, as the top of this file says, and gives the data
 * volumes it kept. Throws at the first step that fails, and the next loop
 * starts it again.
 */
export async function tearDown(app: string, deps: TeardownDeps): Promise<{ kept: string[] }> {
  const targets = teardownTargets(app, await deps.docker.list(app));
  for (const project of targets.previews) {
    await deps.docker.removeProject(project, { volumes: true });
  }
  // The data volume is external to its project, so this never takes it.
  for (const project of targets.longLived) {
    await deps.docker.removeProject(project, { volumes: false });
  }
  const names = newtsNames(app);
  let resources: Awaited<ReturnType<Pangolin["resources"]>> | undefined;
  for (const niceId of [names.previewsSite, names.longLivedSite]) {
    const site = await deps.pangolin.site(niceId);
    if (site === undefined) continue;
    resources ??= await deps.pangolin.resources();
    // The agent's own: on the app's site, and named after one of its projects.
    for (const resource of resources) {
      if (resource.siteIds.includes(site.siteId) && resource.name.startsWith(`${app}-`)) {
        await deps.pangolin.deleteResource(resource.resourceId);
      }
    }
    await deps.pangolin.deleteSite(site.siteId);
  }
  for (const kind of NEWTS) rmSync(newtEnvFile(deps.newtsDir, app, kind), { force: true });
  await deps.docker.removeNewts(names.newtsProject);
  return { kept: targets.dataVolumes };
}

// ---------------------------------------------------------------------------
// Docker, for a teardown.

const COMPOSE_PROJECT = "com.docker.compose.project";
const TIMEOUT_MS = 60_000;

async function docker(argv: string[], logAs?: string): Promise<string> {
  const result = await run(["docker", ...argv], { timeoutMs: TIMEOUT_MS, logAs });
  if (result.exitCode !== 0) {
    throw new Error(`docker ${argv.slice(0, 2).join(" ")} ${failure(result)}`);
  }
  return result.stdout;
}

const ofProject = (project: string) => ["--filter", `label=${COMPOSE_PROJECT}=${project}`];

/** {@link TeardownDeps}' Docker, on the host's daemon. */
export const teardownDocker: TeardownDeps["docker"] = {
  async list(app) {
    const environment = `{{.Label "${app}.long-lived.environment"}}`;
    const project = `{{.Label "${COMPOSE_PROJECT}"}}`;
    const filter = ["--filter", `label=${COMPOSE_PROJECT}`];
    const [containers, networks, volumes] = await Promise.all([
      docker(["ps", "--all", ...filter, "--format", `${project}\t${environment}`]),
      docker(["network", "ls", ...filter, "--format", project]),
      docker(["volume", "ls", "--format", `{{.Name}}\t${project}\t${environment}`]),
    ]);
    return { containers, networks, volumes };
  },

  async removeProject(project, { volumes }) {
    const containers = lines(
      await docker(["ps", "--all", ...ofProject(project), "--format", "{{.ID}}\t{{.Image}}"]),
    ).map((line) => line.split("\t"));
    if (containers.length > 0) {
      await docker(["rm", "--force", ...containers.map(([id = ""]) => id)], `${project} rm`);
    }
    const networks = lines(await docker(["network", "ls", "--quiet", ...ofProject(project)]));
    if (networks.length > 0) await docker(["network", "rm", ...networks], `${project} network rm`);
    if (volumes) {
      const found = lines(await docker(["volume", "ls", "--quiet", ...ofProject(project)]));
      if (found.length > 0) await docker(["volume", "rm", ...found], `${project} volume rm`);
    }
    // Its images, as a Preview's `down --rmi all` removes them. One another
    // container still uses stays, which is fine.
    const images = [...new Set(containers.map(([, image = ""]) => image).filter(Boolean))];
    if (images.length > 0) {
      await run(["docker", "image", "rm", ...images], { timeoutMs: TIMEOUT_MS });
    }
  },

  async removeNewts(project) {
    const newts = lines(
      await docker(["ps", "--all", ...ofProject(project), "--format", "{{.Names}}"]),
    );
    // The networks first, while the Newts, the app's record, still stand.
    for (const network of lines(
      await docker(["network", "ls", ...ofProject(project), "--format", "{{.Name}}"]),
    )) {
      const attached = lines(
        await docker([
          "network",
          "inspect",
          network,
          "--format",
          "{{range .Containers}}{{.Name}}\n{{end}}",
        ]),
      );
      const others = attached.filter((name) => !newts.includes(name));
      if (others.length > 0) {
        throw new Error(`${network} still has ${others.join(", ")} on it, which aren't its Newts`);
      }
      for (const newt of attached) {
        await docker(["network", "disconnect", "--force", network, newt]);
      }
      await docker(["network", "rm", network], `${project} network rm`);
    }
    if (newts.length > 0) await docker(["rm", "--force", ...newts], `${project} rm`);
  },
};
