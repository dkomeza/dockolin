import { readFileSync } from "node:fs";
import { type App, builtServices, imagesOf } from "./app";
import { newtAddress, type SnapshotStrategy } from "./app-config";
import {
  compose,
  digestsOf,
  failure,
  lines,
  type Prepared,
  serviceState,
  UP_WAIT_SECONDS,
} from "./docker";
import { AGENT_IMAGE } from "./helper";
import type {
  LongLivedInstallation,
  LongLivedProject,
  LongLivedVolume,
} from "./long-lived-planner";
import type { ImageDigests, ServiceState } from "./planner";
import { isRecord, parseJson } from "./parse";
import { run, type RunResult } from "./run";
import { type Injection, postgresServiceMount, render, writeRendered } from "./template";

// The Docker adapter of an app's long-lived installations (ADR-0017): finds
// their projects and data volumes, renders the app's long-lived template as
// template.ts checks it, and takes and restores its Snapshots with the
// strategy the deploy config picks (BAN-112): the Snapshot script in a
// one-off container, and, for `postgres`, `pg_dump` and `pg_restore` in the
// app's own Postgres service. The `docker compose` commands themselves are
// docker.ts's, on the rendered file.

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
    // The app's long-lived Newt, the one proxy in front of its installations.
    DOCKOLIN_PROXY: newtAddress(target.app.subnets.longLived),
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

/** The services of a rendered file, as its JSON has them. */
function renderedOf(
  prepared: Prepared,
): { services: Record<string, unknown> } & Record<string, unknown> {
  const rendered = parseJson(readFileSync(prepared.file, "utf8"), prepared.file);
  if (!isRecord(rendered) || !isRecord(rendered.services)) {
    throw new Error(`${prepared.file} has no services`);
  }
  return { ...rendered, services: rendered.services };
}

/**
 * Stops the installation's services, whichever images they run, but those
 * in `keepRunning` (a Postgres strategy's database, which its Snapshot is
 * taken from), and removes any one-off container a timed-out `run` left
 * behind. Fails when they didn't stop, so nothing touches the data while a
 * service may still write.
 */
export async function stop(prepared: Prepared, keepRunning: string[] = []): Promise<RunResult> {
  const services =
    keepRunning.length === 0
      ? []
      : Object.keys(renderedOf(prepared).services).filter(
          (service) => !keepRunning.includes(service),
        );
  const stopped = await compose(prepared, ["stop", ...services], {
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

/** What a deploy asks of its installation's Snapshots, whatever the strategy. */
export type SnapshotCommand = ["take" | "restore" | "clear", number] | ["prune"] | ["seeded"];

/** The Snapshot script's commands (snapshot.ts): a deploy's, and the two a `postgres` one adds. */
export type ScriptCommand = SnapshotCommand | ["commit", number] | ["restored"];

/** The installation's Snapshot strategy, from its app's deploy config. */
function strategyOf(installation: Installation): SnapshotStrategy {
  const strategy = installation.app.config.longLived?.snapshot;
  if (strategy === undefined) throw new Error(`${installation.app.name} has no snapshot strategy`);
  return strategy;
}

/**
 * The `docker run` of the Snapshot script: the agent's own image, with only
 * the installation's volume at /data, no network, a read-only root, every
 * capability dropped, as the volume's owner (the deploy config's snapshot
 * user). Pure, so it is unit-tested.
 */
export function snapshotInvocation(installation: Installation, command: ScriptCommand): string[] {
  const { app } = installation;
  const strategy = strategyOf(installation);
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
    strategy.user,
    "--volume",
    `${app.names.longLivedVolume(installation.environment)}:/data`,
    AGENT_IMAGE,
    "bun",
    "agent/snapshot.ts",
    ...(strategy.strategy === "sqlite" ? ["--database", strategy.database] : ["--postgres"]),
    ...command.map(String),
  ];
}

const SNAPSHOT_TIMEOUT_MS = 300_000;

const runScript = (installation: Installation, command: ScriptCommand) =>
  run(snapshotInvocation(installation, command), {
    timeoutMs: SNAPSHOT_TIMEOUT_MS,
    logAs: logName(installation, `snapshot ${command[0]}`),
  });

/**
 * Takes, restores, clears or prunes the installation's Snapshots, or ends a
 * Reset, with its strategy. `prepared` is the rendered file a `postgres`
 * strategy runs its database's commands in: the one whose database the data
 * is restored for. A take refused while a restore is unfinished exits
 * snapshot.ts's RESTORE_UNFINISHED_EXIT.
 */
export function snapshot(
  installation: Installation,
  prepared: Prepared,
  command: SnapshotCommand,
): Promise<RunResult> {
  const strategy = strategyOf(installation);
  if (strategy.strategy === "sqlite") return runScript(installation, command);
  const name = (step: string) => logName(installation, `snapshot ${command[0]} ${step}`);
  return postgresSnapshot(
    strategy,
    postgresServiceMount(renderedOf(prepared), strategy.service),
    command,
    {
      script: (scriptCommand) => runScript(installation, scriptCommand),
      compose: (args, step) =>
        compose(prepared, args, { timeoutMs: SNAPSHOT_TIMEOUT_MS, logAs: name(step) }),
    },
  );
}

/** Runs each step in turn: the first that fails is the result, or else the last. */
async function sequence(...steps: (() => Promise<RunResult>)[]): Promise<RunResult> {
  let result: RunResult | undefined;
  for (const step of steps) {
    result = await step();
    if (result.exitCode !== 0) return result;
  }
  if (result === undefined) throw new Error("an empty sequence");
  return result;
}

export type PostgresStrategy = Extract<SnapshotStrategy, { strategy: "postgres" }>;

/** What a `postgres` Snapshot runs through: the agent's adapters, or a test's. */
export type PostgresSteps = {
  /** The Snapshot script, in its one-off container on the installation's volume. */
  script: (command: ScriptCommand) => Promise<RunResult>;
  /** A `docker compose` command on the installation's rendered file. */
  compose: (args: string[], step: string) => Promise<RunResult>;
};

/**
 * A `postgres` strategy's Snapshot command. The Snapshot script keeps the
 * files and the marks, as it does for `sqlite`; the database's own work runs
 * in the template's Postgres service, with `docker compose exec`, over its
 * local socket, as `role`. So it is the database's own version of `pg_dump`
 * and `pg_restore`, and the agent never joins the installation's network. The
 * dumps are written to, and read from, `snapshots/` in the data volume, at
 * `mount`, where the service mounts it.
 *
 * - take: `pg_dump` in custom format into the Snapshot's partial file, then
 *   renamed into place, unless it is kept or the Reset's copy;
 * - restore: under the restore mark, the database dropped (its connections
 *   closed) and restored from the dump with `pg_restore --create`;
 * - clear: under the Reset mark, the database dropped and created empty.
 *
 * Each first starts the service, which needs a healthcheck so `--wait`
 * waits for it to accept connections: a take or a clear the container the
 * running version left, as it is, and a restore the one the rendered file
 * defines. The first step that fails is the result.
 */
export async function postgresSnapshot(
  strategy: PostgresStrategy,
  mount: string,
  command: SnapshotCommand,
  steps: PostgresSteps,
): Promise<RunResult> {
  const { service, database, role } = strategy;
  // Every option before the arguments, which getopt on any libc reads.
  const exec = (tool: string, args: string[]) =>
    steps.compose(
      ["exec", "-T", service, tool, "--username", role, "--no-password", ...args],
      tool,
    );
  const dumpAt = (id: number) => `${mount}/snapshots/${id}.dump`;
  const wait = ["--wait", "--wait-timeout", String(UP_WAIT_SECONDS)];
  // A take or a clear runs in the database the running version left, never
  // recreated from the new template: a new template that changed its
  // PGDATA or its mount would dump an empty cluster.
  const startRunning = () => steps.compose(["start", ...wait, service], "start");
  // A restore runs in the database the version it rolls back to defines,
  // which the previous images then start against.
  const startDatabase = () =>
    steps.compose(["up", "--detach", ...wait, "--no-deps", service], "up");
  const drop = () => exec("dropdb", ["--if-exists", "--force", database]);

  switch (command[0]) {
    case "take": {
      const id = command[1];
      const begun = await steps.script(["take", id]);
      // Kept, the Reset's copy, or refused: nothing to dump.
      if (begun.exitCode !== 0 || !/^dump /m.test(begun.stdout)) return begun;
      return sequence(
        startRunning,
        () =>
          exec("pg_dump", [
            "--format",
            "custom",
            "--file",
            `${dumpAt(id)}.partial`,
            "--dbname",
            database,
          ]),
        () => steps.script(["commit", id]),
      );
    }
    case "restore": {
      const id = command[1];
      return sequence(
        () => steps.script(["restore", id]),
        startDatabase,
        drop,
        () =>
          exec("pg_restore", ["--create", "--exit-on-error", "--dbname", "postgres", dumpAt(id)]),
        () => steps.script(["restored"]),
      );
    }
    case "clear": {
      const id = command[1];
      return sequence(
        () => steps.script(["clear", id]),
        startRunning,
        drop,
        () => exec("createdb", [database]),
      );
    }
    case "prune":
    case "seeded":
    default:
      return steps.script(command);
  }
}

/** Removes a local image by digest. One a container still uses, or already gone, fails harmlessly. */
export const removeImage = (ref: string) =>
  run(["docker", "image", "rm", ref], { timeoutMs: 60_000 });
