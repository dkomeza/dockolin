import { type App, builtServices, imagesOf } from "./app";
import { compose, digestsOf, failure, lines, type Prepared, serviceState } from "./docker";
import { AGENT_IMAGE } from "./helper";
import type {
  LongLivedInstallation,
  LongLivedProject,
  LongLivedVolume,
} from "./long-lived-planner";
import type { ImageDigests, ServiceState } from "./planner";
import { run, type RunResult } from "./run";
import { type Injection, render, writeRendered } from "./template";

// The Docker adapter of an app's long-lived installations (ADR-0017): finds
// their projects and data volumes, renders the app's long-lived template as
// template.ts checks it, and runs the Snapshot script in a one-off
// container. The `docker compose` commands themselves are docker.ts's, on
// the rendered file.

export { health, pull, runCommand, serviceStates, up } from "./docker";

const COMPOSE_PROJECT = "com.docker.compose.project";

const LIST_TIMEOUT_MS = 30_000;

/** An app's long-lived installations' projects and data volumes, as Docker has them. */
export async function discoverLongLived(app: App): Promise<Record<string, LongLivedInstallation>> {
  const labels = app.names.longLivedLabels;
  const containerFormat = [
    COMPOSE_PROJECT,
    labels.sha,
    labels.deployedAt,
    ...builtServices(app).map(labels.digest),
  ]
    .map((label) => `{{.Label "${label}"}}`)
    .concat([
      `{{.Label "com.docker.compose.service"}}`,
      `{{.Label "com.docker.compose.oneoff"}}`,
      "{{.State}}",
    ])
    .join("\t");
  const [containers, volumes] = await Promise.all([
    list([
      "docker",
      "ps",
      "--all",
      "--filter",
      `label=${COMPOSE_PROJECT}`,
      "--format",
      containerFormat,
    ]),
    list(["docker", "volume", "ls", "--format", `{{.Name}}\t{{.Label "${labels.deployment}"}}`]),
  ]);
  return longLivedFrom({ containers, volumes }, app);
}

async function list(argv: string[]): Promise<string> {
  const result = await run(argv, { timeoutMs: LIST_TIMEOUT_MS });
  if (result.exitCode !== 0) {
    throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${failure(result)}`);
  }
  return result.stdout;
}

/**
 * Each of the app's installations from the listed containers of exactly its
 * project, `<app>-<environment>`, and the volume of exactly its name. Pure,
 * so it is unit-tested.
 */
export function longLivedFrom(
  listed: { containers: string; volumes: string },
  app: Pick<App, "names" | "config" | "longLivedTemplate">,
): Record<string, LongLivedInstallation> {
  const built = builtServices(app);
  const expected = app.longLivedTemplate?.services ?? built;
  const containers = lines(listed.containers).map((line) => line.split("\t"));
  const volumes = lines(listed.volumes).map((line) => line.split("\t"));
  const installations: Record<string, LongLivedInstallation> = {};
  for (const { name: environment } of app.config.longLived?.environments ?? []) {
    const services = containers.filter(
      (fields) =>
        fields[0] === app.names.longLivedProject(environment) &&
        fields[3 + built.length + 1] !== "True",
    );
    const volume = volumes.find(([name]) => name === app.names.longLivedVolume(environment));
    installations[environment] = {
      project: projectOf(services, built, expected),
      volume: volumeOf(volume),
    };
  }
  return installations;
}

function projectOf(
  containers: string[][],
  built: string[],
  expected: string[],
): LongLivedProject | undefined {
  if (containers.length === 0) return undefined;
  const label = (index: number) =>
    containers.map((fields) => fields[index]).find((value) => value !== undefined && value !== "");
  const serviceAt = 3 + built.length;
  const services: Record<string, ServiceState> = {};
  for (const service of expected) services[service] = "missing";
  const seen = new Set<string>();
  for (const fields of containers) {
    const name = fields[serviceAt] ?? "";
    if (seen.has(name)) continue;
    seen.add(name);
    services[name] = serviceState(fields[serviceAt + 2] ?? "");
  }
  const [sha, deployedAt] = [label(1), label(2)];
  return {
    sha,
    deployedAt:
      deployedAt === undefined || Number.isNaN(Date.parse(deployedAt))
        ? undefined
        : new Date(deployedAt),
    digests: digestsOf(built, (index) => label(3 + index)),
    services,
  };
}

function volumeOf(fields: string[] | undefined): LongLivedVolume {
  if (fields === undefined) return { exists: false };
  const label = fields[1] ?? "";
  return {
    exists: true,
    deploymentId: /^[1-9][0-9]*$/.test(label) ? Number(label) : undefined,
  };
}

/** What the long-lived template needs to render: the app, the installation, its commit, the images and when. */
export type LongLivedTarget = {
  app: App;
  environment: string;
  sha: string;
  deployedAt: Date;
  digests: ImageDigests;
};

/** The environment's settings in the deploy config. */
function environmentOf(target: Pick<LongLivedTarget, "app" | "environment">) {
  const found = target.app.config.longLived?.environments.find(
    (environment) => environment.name === target.environment,
  );
  if (found === undefined) {
    throw new Error(`${target.app.name} has no long-lived environment ${target.environment}`);
  }
  return found;
}

/**
 * The interpolation variables a long-lived template may use: the agent's,
 * then the environment's own from the deploy config. Pure, so it is
 * unit-tested.
 */
export function longLivedVariables(target: LongLivedTarget): Record<string, string> {
  const environment = environmentOf(target);
  return {
    ...environment.variables,
    DOCKOLIN_ENVIRONMENT: target.environment,
    DOCKOLIN_HOST: environment.host,
    DOCKOLIN_SHA: target.sha,
    DOCKOLIN_DEPLOYED_AT: target.deployedAt.toISOString(),
  };
}

/** What the agent sets in an installation's rendered template. Pure, so it is unit-tested. */
export function longLivedInjection(target: LongLivedTarget): Injection {
  const { app } = target;
  const labels = app.names.longLivedLabels;
  const images = imagesOf(app);
  return {
    images: Object.fromEntries(
      Object.entries(images).map(([service, image]) => [
        service,
        `${image}@${target.digests[service] ?? ""}`,
      ]),
    ),
    labels: {
      [labels.environment]: target.environment,
      [labels.sha]: target.sha,
      [labels.deployedAt]: target.deployedAt.toISOString(),
      ...Object.fromEntries(
        Object.keys(images).map((service) => [
          labels.digest(service),
          target.digests[service] ?? "",
        ]),
      ),
    },
    resources: app.config.longLived?.resources ?? {},
    dataVolume: app.names.longLivedVolume(target.environment),
  };
}

/** Renders the app's long-lived template for the target, checks it and writes it. */
export async function prepare(target: LongLivedTarget): Promise<Prepared> {
  const template = target.app.longLivedTemplate;
  if (template === undefined) throw new Error(`${target.app.name} has no long-lived template`);
  const project = target.app.names.longLivedProject(target.environment);
  const rendered = await render(
    template,
    project,
    longLivedVariables(target),
    longLivedInjection(target),
  );
  return { project, file: writeRendered(project, rendered) };
}

/**
 * Removes the project's containers (one-offs included) and network. Never
 * `--volumes`: the data volume is external anyway, and only a first boot's
 * own is ever removed, by {@link removeVolume}.
 */
export const down = (prepared: Prepared) =>
  compose(prepared, ["down", "--remove-orphans"], {
    timeoutMs: 180_000,
    logAs: `${prepared.project} down`,
  });

/**
 * Stops the installation's services, whichever images they run, and removes
 * any one-off container a timed-out `run` left behind. Fails when they
 * didn't stop, so nothing touches the data while a service may still write.
 */
export async function stop(prepared: Prepared): Promise<RunResult> {
  const stopped = await compose(prepared, ["stop"], {
    timeoutMs: 60_000,
    logAs: `${prepared.project} stop`,
  });
  if (stopped.exitCode !== 0) return stopped;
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
  return run(["docker", "rm", "--force", ...ids], { timeoutMs: 60_000 });
}

/** An installation, by its app and environment: what its volume and Snapshots need. */
export type Installation = Pick<LongLivedTarget, "app" | "environment">;

const logName = (installation: Installation, step: string) =>
  `${installation.app.names.longLivedProject(installation.environment)} ${step}`;

/** The data volume of a first boot, labelled with the Deployment that made it. */
export const createVolume = (installation: Installation, deploymentId: number) => {
  const { names } = installation.app;
  return run(
    [
      "docker",
      "volume",
      "create",
      "--label",
      `${names.longLivedLabels.environment}=${installation.environment}`,
      "--label",
      `${names.longLivedLabels.deployment}=${deploymentId}`,
      names.longLivedVolume(installation.environment),
    ],
    { timeoutMs: LIST_TIMEOUT_MS, logAs: logName(installation, "volume create") },
  );
};

/** Removes the data volume: only ever a failed or interrupted first boot's own. */
export const removeVolume = (installation: Installation) =>
  run(
    ["docker", "volume", "rm", installation.app.names.longLivedVolume(installation.environment)],
    { timeoutMs: LIST_TIMEOUT_MS, logAs: logName(installation, "volume rm") },
  );

/** The Snapshot script's commands (snapshot.ts). */
export type SnapshotCommand = ["take" | "restore" | "clear", number] | ["prune"] | ["seeded"];

/**
 * The `docker run` of the Snapshot script: the agent's own image, with only
 * the installation's volume at /data, no network, a read-only root, every
 * capability dropped, as the volume's owner (the deploy config's snapshot
 * user). Pure, so it is unit-tested.
 */
export function snapshotInvocation(installation: Installation, command: SnapshotCommand): string[] {
  const { app } = installation;
  const snapshot = app.config.longLived?.snapshot;
  if (snapshot === undefined) throw new Error(`${app.name} has no snapshot strategy`);
  return [
    "docker",
    "run",
    "--rm",
    "--pull",
    "never",
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--user",
    snapshot.user,
    "--volume",
    `${app.names.longLivedVolume(installation.environment)}:/data`,
    AGENT_IMAGE,
    "bun",
    "agent/snapshot.ts",
    "--database",
    snapshot.database,
    ...command.map(String),
  ];
}

export const snapshot = (installation: Installation, command: SnapshotCommand) =>
  run(snapshotInvocation(installation, command), {
    timeoutMs: 300_000,
    logAs: logName(installation, `snapshot ${command[0]}`),
  });

/** Removes a local image by digest. One a container still uses, or already gone, fails harmlessly. */
export const removeImage = (ref: string) =>
  run(["docker", "image", "rm", ref], { timeoutMs: 60_000 });
