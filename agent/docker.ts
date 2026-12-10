import { type App, builtServices, imagesOf, previewResources, type ReadSecret } from "./app";
import type { Command, Phase } from "./app-config";
import { keyOf, poolOf, type PreviewKey } from "./naming";
import type { DockerProject, ImageDigests, ServiceState } from "./planner";
import { pullEnv } from "./registry-auth";
import { run, type RunOptions, type RunResult } from "./run";
import type { SlugProject } from "./slug-planner";
import { newtAddress } from "./subnets";
import { type Injection, render, writeRendered } from "./template";

// The Docker adapter of the Previews: finds an app's Previews' Compose
// projects, and runs `docker compose` against the host's daemon, through
// the socket the agent holds, on the app's Preview template as the agent
// rendered and checked it (template.ts).

const COMPOSE_PROJECT = "com.docker.compose.project";

const LIST_TIMEOUT_MS = 30_000;

/** Which of an app's labels a listing prints, after the project: the SHA, the deploy time and each built service's digest. */
const labelFields = (app: Pick<App, "names" | "config">) => {
  const labels = app.names.previewLabels;
  return [labels.sha, labels.deployedAt, ...builtServices(app).map(labels.digest)];
};

const labelsFormat = (app: Pick<App, "names" | "config">) =>
  [COMPOSE_PROJECT, ...labelFields(app)].map((label) => `{{.Label "${label}"}}`).join("\t");

/**
 * Every `<app>-pr-<N>` and every `<app>-slug-<slug>` project, found from
 * any of its containers, volumes or networks, in two pools.
 */
export async function discoverProjects(
  app: App,
): Promise<{ prs: DockerProject[]; slugs: SlugProject[] }> {
  const filter = ["--filter", `label=${COMPOSE_PROJECT}`];
  const format = labelsFormat(app);
  const containerFormat = `${format}\t{{.Label "com.docker.compose.service"}}\t{{.Label "com.docker.compose.oneoff"}}\t{{.State}}`;
  const [containers, volumes, networks] = await Promise.all([
    list(["docker", "ps", "--all", ...filter, "--format", containerFormat]),
    list(["docker", "volume", "ls", ...filter, "--format", format]),
    list(["docker", "network", "ls", ...filter, "--format", format]),
  ]);
  const listed = { containers, volumes, networks };
  return { prs: projectsFrom(listed, app), slugs: slugProjectsFrom(listed, app) };
}

async function list(argv: string[]): Promise<string> {
  const result = await run(argv, { timeoutMs: LIST_TIMEOUT_MS });
  if (result.exitCode !== 0) {
    throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${failure(result)}`);
  }
  return result.stdout;
}

type DockerObject<K> = {
  key: K;
  labels: string[];
  /** For a service container: its service and state. */
  service?: { name: string; state: ServiceState };
};

export type Listed = { containers: string; volumes: string; networks: string };

/** What grouping the listed objects needs of the app. */
export type ListedApp = Pick<App, "names" | "config" | "previewTemplate">;

/** Groups the listed objects of `<app>-pr-<N>` projects into PR Previews. Pure, so it is unit-tested. */
export function projectsFrom(listed: Listed, app: ListedApp): DockerProject[] {
  return projectsBy(
    listed,
    app,
    (name) => app.names.prFromProjectName(name),
    (a, b) => a - b,
  ).map(({ key, ...project }) => ({ pr: key, ...project }));
}

/** Groups the listed objects of `<app>-slug-<slug>` projects into Slug Previews. Pure, so it is unit-tested. */
export function slugProjectsFrom(listed: Listed, app: ListedApp): SlugProject[] {
  return projectsBy(
    listed,
    app,
    (name) => app.names.slugFromProjectName(name),
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  ).map(({ key, ...project }) => ({ slug: key, ...project }));
}

function projectsBy<K extends PreviewKey>(
  listed: Listed,
  app: ListedApp,
  keyFromName: (name: string) => K | undefined,
  order: (a: K, b: K) => number,
): (Omit<DockerProject, "pr"> & { key: K })[] {
  const fieldCount = labelFields(app).length;
  const built = builtServices(app);
  // The template's services, each `missing` until a container says otherwise.
  const expected = app.previewTemplate?.services ?? built;
  const parseObject = (line: string): DockerObject<K> | undefined => {
    const [project = "", ...labels] = line.split("\t");
    const key = keyFromName(project);
    return key === undefined ? undefined : { key, labels: labels.slice(0, fieldCount) };
  };
  const containers = lines(listed.containers).flatMap((line): DockerObject<K>[] => {
    const object = parseObject(line);
    if (object === undefined) return [];
    const [name = "", oneoff = "", state = ""] = line.split("\t").slice(fieldCount + 1);
    if (oneoff === "True") return [object];
    return [{ ...object, service: { name, state: serviceState(state) } }];
  });
  const others = [...lines(listed.volumes), ...lines(listed.networks)].flatMap(
    (line) => parseObject(line) ?? [],
  );
  // Service containers first, so their labels win: they are the deploy that ran.
  const objects = [
    ...containers.filter((object) => object.service !== undefined),
    ...containers.filter((object) => object.service === undefined),
    ...others,
  ];

  const keys = [...new Set(objects.map((object) => object.key))].toSorted(order);
  return keys.map((key) => {
    const found = objects.filter((object) => object.key === key);
    const label = (index: number) =>
      found
        .map((object) => object.labels[index])
        .find((value) => value !== undefined && value !== "");
    const services: Record<string, ServiceState> = {};
    for (const service of expected) services[service] = "missing";
    const seen = new Set<string>();
    for (const { service } of found) {
      if (service === undefined || seen.has(service.name)) continue;
      seen.add(service.name);
      services[service.name] = service.state;
    }
    const [sha, deployedAt] = [label(0), label(1)];
    return {
      key,
      sha,
      deployedAt:
        deployedAt === undefined || Number.isNaN(Date.parse(deployedAt))
          ? undefined
          : new Date(deployedAt),
      digests: digestsOf(built, (index) => label(index + 2)),
      services,
    };
  });
}

/** Each built service's digest, from its label, or undefined when any is missing. */
export function digestsOf(
  built: string[],
  label: (index: number) => string | undefined,
): ImageDigests | undefined {
  const digests: ImageDigests = {};
  for (const [index, service] of built.entries()) {
    const digest = label(index);
    if (digest === undefined) return undefined;
    digests[service] = digest;
  }
  return digests;
}

/** Docker's `{{.State}}` as the planner sees it: any state but these three is stopped. */
export const serviceState = (state: string): ServiceState =>
  state === "running" || state === "restarting" || state === "paused" ? state : "stopped";

export const lines = (text: string) => text.split("\n").filter((line) => line.trim() !== "");

/** What the template needs to render: the app, the Preview's key, its commit, the images and when. */
export type ComposeTarget = {
  app: App;
  key: PreviewKey;
  sha: string;
  deployedAt: Date;
  digests: ImageDigests;
};

// Stands in for what a project's labels don't say, so the template still
// renders for a `down`. No image has this digest, so `--rmi all` skips it.
const NO_DIGEST = `sha256:${"0".repeat(64)}`;

/** A digest for every built service that no image has. */
export const noDigests = (app: Pick<App, "config">): ImageDigests =>
  Object.fromEntries(builtServices(app).map((service) => [service, NO_DIGEST]));

/** The target to take `project` down with: the images it was deployed from, when known. */
export function targetOf(app: App, project: DockerProject | SlugProject, now: Date): ComposeTarget {
  return {
    app,
    key: keyOf(project),
    sha: project.sha ?? "unknown",
    deployedAt: project.deployedAt ?? now,
    digests: project.digests ?? noDigests(app),
  };
}

/** The interpolation variables a Preview template may use. Pure, so it is unit-tested. */
export function previewVariables(target: ComposeTarget): Record<string, string> {
  return {
    DOCKOLIN_POOL: poolOf(target.key),
    DOCKOLIN_KEY: String(target.key),
    DOCKOLIN_HOST: target.app.names.previewHost(target.key),
    DOCKOLIN_SHA: target.sha,
    DOCKOLIN_DEPLOYED_AT: target.deployedAt.toISOString(),
    // The app's Previews Newt, the one proxy in front of its Previews.
    DOCKOLIN_PROXY: newtAddress(target.app.subnets.previews),
  };
}

/** What the agent sets in a Preview's rendered template. Pure, so it is unit-tested. */
export function previewInjection(target: ComposeTarget): Injection {
  const { app } = target;
  const labels = app.names.previewLabels;
  const images = imagesOf(app);
  return {
    images: Object.fromEntries(
      Object.entries(images).map(([service, image]) => [
        service,
        `${image}@${target.digests[service] ?? NO_DIGEST}`,
      ]),
    ),
    labels: {
      [poolOf(target.key) === "pr" ? labels.pr : labels.slug]: String(target.key),
      [labels.sha]: target.sha,
      [labels.deployedAt]: target.deployedAt.toISOString(),
      ...Object.fromEntries(
        Object.keys(images).map((service) => [
          labels.digest(service),
          target.digests[service] ?? NO_DIGEST,
        ]),
      ),
    },
    resources: previewResources(app, target.key),
  };
}

/** A target rendered to the file its `docker compose` commands run with. */
export type Prepared = { project: string; file: string };

/** Renders the app's Preview template for the target, checks it and writes it. */
export async function prepare(target: ComposeTarget): Promise<Prepared> {
  const template = target.app.previewTemplate;
  if (template === undefined) throw new Error(`${target.app.name} has no Preview template`);
  const project = target.app.names.projectName(target.key);
  const rendered = await render(
    template,
    project,
    previewVariables(target),
    previewInjection(target),
  );
  return { project, file: writeRendered(project, rendered) };
}

export function compose(
  prepared: Prepared,
  args: string[],
  options: RunOptions,
): Promise<RunResult> {
  return run(
    ["docker", "compose", "--project-name", prepared.project, "--file", prepared.file, ...args],
    options,
  );
}

/** Removes the project's containers (one-offs included), volumes, networks and images. */
export const down = (prepared: Prepared) =>
  compose(prepared, ["down", "--volumes", "--remove-orphans", "--rmi", "all"], {
    timeoutMs: 180_000,
    logAs: `${prepared.project} down`,
  });

/** Pulls the project's images, from GHCR with the operator's token when there is one (registry-auth.ts). */
export const pull = (prepared: Prepared) =>
  compose(prepared, ["pull", "--quiet"], {
    env: pullEnv(),
    timeoutMs: 600_000,
    logAs: `${prepared.project} pull`,
  });

/**
 * The name of the one-off container that runs a lifecycle phase's command,
 * the `index`th of its phase: its project's, then the phase, the place and
 * the deploy's start. A deploy's start is new on every try, so no two runs
 * share a name, and the agent knows it beforehand: a run that times out
 * leaves its container running, which {@link removeContainer} then removes.
 */
export const oneOffName = (project: string, phase: Phase, index: number, deployedAt: Date) =>
  `${project}-${phase.toLowerCase()}-${index + 1}-${deployedAt.getTime()}`;

/**
 * How a lifecycle phase's command runs: `docker compose` arguments, stdin,
 * the environment `docker compose` itself runs with, and its container's name.
 */
export type Invocation = {
  args: string[];
  stdin?: string;
  env?: Record<string, string>;
  container: string;
};

/**
 * The `docker compose` arguments, stdin and environment of one lifecycle
 * phase's command, in the one-off container `container`, its secrets
 * decrypted now from the app's secrets lock. A secret in stdin goes nowhere
 * else. A secret in `env` is named in argv as a bare `-e NAME`, so its value
 * is only in the environment of `docker compose`, which passes it to the
 * container. Pure but for `readSecret`, so it is unit-tested.
 */
export async function commandInvocation(
  command: Command,
  readSecret: ReadSecret,
  container: string,
): Promise<Invocation> {
  const argv: string[] = [];
  for (const arg of command.command) {
    argv.push(typeof arg === "string" ? arg : await readSecret(arg.secret));
  }
  const env: Record<string, string> = {};
  for (const [name, ref] of Object.entries(command.env)) env[name] = await readSecret(ref.secret);
  const envFlags = Object.keys(env).flatMap((name) => ["-e", name]);
  return {
    container,
    args: ["run", "--rm", "-T", "--name", container, ...envFlags, command.service, ...argv],
    stdin: command.stdin === undefined ? undefined : `${await readSecret(command.stdin.secret)}\n`,
    ...(envFlags.length === 0 ? {} : { env }),
  };
}

/** One lifecycle phase's command, in a one-off container of its service. */
export function runCommand(prepared: Prepared, invocation: Invocation, name: string) {
  return compose(prepared, invocation.args, {
    timeoutMs: 120_000,
    ...(invocation.stdin === undefined ? {} : { stdin: invocation.stdin }),
    ...(invocation.env === undefined ? {} : { env: invocation.env }),
    logAs: `${prepared.project} ${name}`,
  });
}

export const UP_WAIT_SECONDS = 60;

export const up = (prepared: Prepared) =>
  compose(prepared, ["up", "--detach", "--wait", "--wait-timeout", String(UP_WAIT_SECONDS)], {
    timeoutMs: (UP_WAIT_SECONDS + 60) * 1000,
    logAs: `${prepared.project} up`,
  });

/** Each service's state and health (empty for one without a healthcheck). */
export async function serviceStates(
  prepared: Prepared,
): Promise<{ service: string; state: string; health: string }[]> {
  const result = await compose(
    prepared,
    ["ps", "--all", "--format", "{{.Service}}\t{{.State}}\t{{.Health}}"],
    { timeoutMs: LIST_TIMEOUT_MS },
  );
  return lines(result.stdout).map((line) => {
    const [service = "", state = "", health = ""] = line.split("\t");
    return { service, state, health };
  });
}

/**
 * The deploy config's health check, run inside its service, so it checks
 * the app from within its own network without the agent joining it.
 */
export const health = (prepared: Prepared, check: { service: string; command: string[] }) =>
  compose(prepared, ["exec", "-T", check.service, ...check.command], { timeoutMs: 30_000 });

/**
 * Leaves a failed Preview stopped: its service containers, and any one-off
 * container a timed-out `run` left behind.
 */
export async function stop(prepared: Prepared): Promise<void> {
  await compose(prepared, ["stop"], { timeoutMs: 60_000, logAs: `${prepared.project} stop` });
  await removeOneOffs(prepared);
}

/**
 * Removes one container, whatever it is doing: a lifecycle phase's one-off
 * container, which keeps running when its `docker compose run` is killed for
 * its timeout. Neither `docker compose stop` nor `down` removes it.
 */
export const removeContainer = (container: string) =>
  run(["docker", "rm", "--force", container], { timeoutMs: 60_000, logAs: `${container} rm` });

/**
 * Removes every one-off container of the project, such as a timed-out
 * lifecycle phase's, so none writes to what a failure then stops, restores
 * or removes. Its result is the listing's, or the removal's.
 */
export async function removeOneOffs(prepared: Prepared): Promise<RunResult> {
  const oneoffs = await run(
    [
      "docker",
      "ps",
      "--all",
      "--quiet",
      "--filter",
      `label=${COMPOSE_PROJECT}=${prepared.project}`,
      "--filter",
      "label=com.docker.compose.oneoff=True",
    ],
    { timeoutMs: LIST_TIMEOUT_MS },
  );
  if (oneoffs.exitCode !== 0) return oneoffs;
  const ids = lines(oneoffs.stdout);
  if (ids.length === 0) return oneoffs;
  return run(["docker", "rm", "--force", ...ids], {
    timeoutMs: 60_000,
    logAs: `${prepared.project} one-offs rm`,
  });
}

/** A failed command's last line of output, for a log or an error. */
export function failure(result: RunResult): string {
  if (result.timedOut) return "timed out";
  const last = lines(`${result.stdout}\n${result.stderr}`).at(-1);
  return last === undefined ? `exited ${result.exitCode}` : `exited ${result.exitCode}: ${last}`;
}
