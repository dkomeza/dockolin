import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { App } from "./app";
import type { Phases } from "./app-config";
import { ConfigError } from "./config";
import { HEALTH_ATTEMPTS } from "./deploy";
import type { Invocation, Prepared } from "./docker";
import { deployLongLived, type LongLivedDeployAction } from "./long-lived-deploy";
import type { Installation, LongLivedTarget, SnapshotCommand } from "./long-lived-docker";
import type { RunResult } from "./run";
import { SecretsLockError } from "./secrets-lock";
import { RESTORE_UNFINISHED_EXIT } from "./snapshot";
import { exampleApp } from "./test-app";

const APP = exampleApp();

/** banki as if it kept its data in a Postgres service `db`, with the `postgres` strategy. */
function postgresApp(): App {
  const longLived = APP.config.longLived;
  if (longLived === undefined) throw new Error("banki's example has no longLived");
  return exampleApp({
    config: {
      ...APP.config,
      longLived: {
        ...longLived,
        snapshot: {
          strategy: "postgres",
          service: "db",
          database: "banki",
          role: "banki",
          user: "999:999",
        },
      },
    },
  });
}

/** banki with Edge's lifecycle phases changed. */
function withEdgePhases(phases: Partial<Phases>): App {
  const app = exampleApp();
  const longLived = app.config.longLived;
  if (longLived === undefined) throw new Error("banki's example has no longLived");
  app.config.longLived = {
    ...longLived,
    environments: longLived.environments.map((environment) =>
      environment.name === "edge" ? { ...environment, ...phases } : environment,
    ),
  };
  return app;
}

/** An afterHealthy of two commands, `warm` then `notify`. */
const AFTER_HEALTHY = withEdgePhases({
  afterHealthy: [
    { name: "warm", service: "api", command: ["bun", "run", "warm"], stdin: undefined, env: {} },
    {
      name: "notify",
      service: "api",
      command: ["bun", "run", "notify"],
      stdin: undefined,
      env: {},
    },
  ],
});

// A deploy of banki's Edge or Production against fakes of Docker and GitHub that record
// every call in one log, in order, so a test reads exactly what the agent did
// to the installation and its data, and what the Deployment ended up saying.

const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const NEW = { api: `sha256:${"1".repeat(64)}`, web: `sha256:${"2".repeat(64)}` };
const OLD = { api: `sha256:${"3".repeat(64)}`, web: `sha256:${"4".repeat(64)}` };
const STALE = `ghcr.io/dkomeza/banki-api@sha256:${"5".repeat(64)}`;
const EMAIL = "edge@example.com";
// A fake value, built at runtime so secret scanners don't flag it.
const PASSWORD = ["edge", "pass", "word"].join("-");
const NOW = new Date("2026-10-20T12:00:00Z");

const ok = (stdout = ""): RunResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const exited = (exitCode: number): RunResult => ({
  exitCode,
  stdout: "",
  stderr: "boom",
  timedOut: false,
});
const healthy = (commit: string) => ok(JSON.stringify({ status: "ok", database: "ok", commit }));

/** A Docker step, or a lifecycle phase's command by its name, such as `migrate` or `setup`. */
type Step = string;

const short = (target: LongLivedTarget) => `${target.environment} ${target.sha.slice(0, 7)}`;

/**
 * Fakes whose results each test picks per step, one after another (the last
 * repeats); every call lands in `log`. A health check reports the commit it
 * was asked about, unless a test says otherwise.
 */
function fakes(results: Partial<Record<Step, RunResult[]>> = {}, app = APP) {
  const log: string[] = [];
  // Each Snapshot command, with the commit of the rendered file it ran in.
  const snapshotsIn: string[] = [];
  const setups: { email: string; password: string }[] = [];
  const invocations: Invocation[] = [];
  const queues = new Map<Step, RunResult[]>();
  // Each rendered file, by the target it was prepared from.
  const prepared = new Map<Prepared, LongLivedTarget>();
  const targetOf = (file: Prepared) => {
    const target = prepared.get(file);
    if (target === undefined) throw new Error("not a prepared target");
    return target;
  };
  const result = (step: Step, detail: string, fallback = ok()): Promise<RunResult> => {
    log.push(`docker ${step} ${detail}`.trim());
    const given = results[step];
    if (given === undefined) return Promise.resolve(fallback);
    if (!queues.has(step)) queues.set(step, [...given]);
    const queue = queues.get(step) ?? [];
    return Promise.resolve(queue.length > 1 ? (queue.shift() ?? ok()) : (queue[0] ?? ok()));
  };
  let secretError: Error | undefined;
  const services = {
    app,
    github: {
      setStatus: (id: number, state: string, description: string, url?: string) => {
        log.push(`status ${id} ${state} ${description}${url === undefined ? "" : ` ${url}`}`);
        return Promise.resolve();
      },
    },
    docker: {
      prepare: (target: LongLivedTarget) => {
        const file: Prepared = {
          project: APP.names.longLivedProject(target.environment),
          file: "",
        };
        prepared.set(file, target);
        return Promise.resolve(file);
      },
      down: (file: Prepared) => result("down", short(targetOf(file))),
      pull: (file: Prepared) => result("pull", short(targetOf(file))),
      runCommand: (file: Prepared, invocation: Invocation, name: string) => {
        invocations.push(invocation);
        if (name === "setup") {
          setups.push({
            email: invocation.args[invocation.args.indexOf("--email") + 1] ?? "",
            password: invocation.stdin?.trim() ?? "",
          });
        }
        return result(name, short(targetOf(file)));
      },
      removeContainer: (container: string) => result("rm", container),
      removeOneOffs: (file: Prepared) => result("one-offs rm", targetOf(file).environment),
      up: (file: Prepared) => result("up", short(targetOf(file))),
      health: (file: Prepared) => {
        const target = targetOf(file);
        return result("health", short(target), healthy(target.sha));
      },
      serviceStates: () =>
        Promise.resolve([
          { service: "api", state: "running", health: "unhealthy" },
          { service: "web", state: "created", health: "" },
        ]),
      stop: (file: Prepared, keepRunning: string[] = []) =>
        result(
          "stop",
          `${targetOf(file).environment}${keepRunning.length === 0 ? "" : ` but ${keepRunning.join(", ")}`}`,
        ),
      createVolume: (installation: Installation, deploymentId: number) =>
        result("volume create", `${installation.environment} ${deploymentId}`),
      removeVolume: (installation: Installation) => result("volume rm", installation.environment),
      snapshot: (installation: Installation, file: Prepared, command: SnapshotCommand) => {
        const [name, id] = command;
        snapshotsIn.push(`${name} ${short(targetOf(file))}`);
        return result(
          `snapshot ${name}`,
          `${installation.environment}${id === undefined ? "" : ` ${id}`}`,
        );
      },
      removeImage: (ref: string) => result("image rm", ref),
    },
    readSecret: (name: string) => {
      if (secretError !== undefined) return Promise.reject(secretError);
      return Promise.resolve(name === "BANKI_EDGE_PASSWORD" ? PASSWORD : EMAIL);
    },
    sleep: () => Promise.resolve(),
  };
  return {
    log,
    snapshotsIn,
    setups,
    invocations,
    services,
    failSecrets: (error: Error) => {
      secretError = error;
    },
  };
}

/** The `banki setup` invocation, which takes the Password on stdin. */
const setupOf = (invocations: { args: string[]; stdin?: string }[]) =>
  invocations.find((invocation) => invocation.args.includes("setup"));

const deployAction = (overrides: Partial<LongLivedDeployAction> = {}): LongLivedDeployAction => ({
  pool: "long-lived",
  environment: "edge",
  kind: "deploy",
  sha: SHA,
  deploymentId: 9,
  digests: NEW,
  volume: "kept",
  reset: false,
  rollbackTo: { deploymentId: 8, sha: OLD_SHA, digests: OLD },
  staleImages: [STALE],
  deployedAt: NOW,
  ...overrides,
});

const EDGE_URL = "https://edge.banki.dkomeza.com";

let quiet: { mockRestore: () => void }[] = [];
beforeEach(() => {
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const spy of quiet) spy.mockRestore();
});

describe("a deploy that keeps the data", () => {
  test("pulls, stops the api, takes the Snapshot, starts the new images, checks the commit, and tidies up", async () => {
    const { log, services } = fakes();

    await deployLongLived(deployAction(), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker stop edge",
      "docker snapshot take edge 9",
      "docker migrate edge aaaaaaa",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      `status 9 success deployed aaaaaaa ${EDGE_URL}`,
      "docker snapshot prune edge",
      `docker image rm ${STALE}`,
    ]);
  });

  test("Production's success links to banki.dkomeza.com", async () => {
    const { log, services } = fakes();

    await deployLongLived(deployAction({ environment: "production" }), services);

    expect(log).toContain("status 9 success deployed aaaaaaa https://banki.dkomeza.com");
  });

  test("never runs firstBoot on an installation that keeps its data, and never removes its volume", async () => {
    const { log, services } = fakes({ up: [exited(1)] });

    await deployLongLived(deployAction(), services);

    expect(log.filter((line) => /setup|seed|volume/.test(line))).toEqual([]);
  });

  test("an interrupted deploy's retry keeps its existing Snapshot, and restores that one on failure", async () => {
    const { log, services } = fakes({
      "snapshot take": [ok("kept snapshots/9.db")],
      health: [healthy(OLD_SHA)],
    });

    await deployLongLived(deployAction(), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker stop edge",
      "docker snapshot take edge 9",
      "docker migrate edge aaaaaaa",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure health reports wrong commit bbbbbbb, rolled back to bbbbbbb",
    ]);
  });
});

describe("a failed deploy", () => {
  test("a failed up restores the Snapshot and the previous images, and says so", async () => {
    const { log, services } = fakes({ up: [exited(1), ok()] });

    await deployLongLived(deployAction(), services);

    expect(log.slice(5)).toEqual([
      "docker up edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure api not healthy after 60 s, rolled back to bbbbbbb",
    ]);
  });

  test("a failed health check is rolled back too, after every try", async () => {
    const { log, services } = fakes({
      health: [...Array.from({ length: HEALTH_ATTEMPTS }, () => exited(1)), healthy(OLD_SHA)],
    });

    await deployLongLived(deployAction(), services);

    expect(log.filter((line) => line === "docker health edge aaaaaaa")).toHaveLength(
      HEALTH_ATTEMPTS,
    );
    expect(log.slice(-4)).toEqual([
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure health check failed (exited 1), rolled back to bbbbbbb",
    ]);
  });

  test("keeps every Snapshot and image after a failure", async () => {
    const { log, services } = fakes({ up: [exited(1), ok()] });

    await deployLongLived(deployAction(), services);

    expect(log.filter((line) => /prune|image rm/.test(line))).toEqual([]);
  });

  test("a failed pull leaves the data untouched: no Snapshot to restore, the previous images up again", async () => {
    const { log, services } = fakes({ pull: [exited(1)] });

    await deployLongLived(deployAction(), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure couldn't pull the images, rolled back to bbbbbbb",
    ]);
  });

  test("a failed Snapshot never restores: the new images never ran on the data", async () => {
    const { log, services } = fakes({ "snapshot take": [exited(1)] });

    await deployLongLived(deployAction(), services);

    expect(log).not.toContain("docker snapshot restore edge 9");
    expect(log).not.toContain("docker up edge aaaaaaa");
    expect(log.at(-1)).toBe("status 9 failure couldn't take the Snapshot, rolled back to bbbbbbb");
  });

  test("a failed restore stops both services, and says it was the restore", async () => {
    const { log, services } = fakes({ up: [exited(1)], "snapshot restore": [exited(1)] });

    await deployLongLived(deployAction(), services);

    expect(log.slice(5)).toEqual([
      "docker up edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker one-offs rm edge",
      "docker stop edge",
      "status 9 failure api not healthy after 60 s, restore failed, stopped",
    ]);
  });

  test("previous images that fail too are stopped", async () => {
    const { log, services } = fakes({ up: [exited(1), ok()], health: [healthy(SHA)] });

    await deployLongLived(deployAction(), services);

    expect(log.slice(-5)).toEqual([
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "docker one-offs rm edge",
      "docker stop edge",
      "status 9 failure api not healthy after 60 s, rollback failed, stopped",
    ]);
  });

  test("with no success Deployment to roll back to, it restores the Snapshot and stops", async () => {
    const { log, services } = fakes({ up: [exited(1)] });

    await deployLongLived(deployAction({ rollbackTo: undefined }), services);

    expect(log.slice(5)).toEqual([
      "docker up edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker one-offs rm edge",
      "docker stop edge",
      "status 9 failure api not healthy after 60 s, rollback failed, stopped",
    ]);
  });

  test("a Docker step that throws is an agent error, rolled back like any failure", async () => {
    const { log, services } = fakes();
    let calls = 0;
    services.docker.up = () =>
      calls++ === 0 ? Promise.reject(new Error("socket gone")) : Promise.resolve(ok());

    await deployLongLived(deployAction(), services);

    expect(log.at(-1)).toBe(
      "status 9 failure agent error, see the agent's log, rolled back to bbbbbbb",
    );
  });
});

describe("a restore that didn't finish", () => {
  test("blocks the next deploy: nothing starts on the data, every Snapshot stays, and it says so", async () => {
    const { log, services } = fakes({
      "snapshot take": [
        { ...exited(RESTORE_UNFINISHED_EXIT), stderr: "restore of 8 didn't finish" },
      ],
    });

    await deployLongLived(deployAction(), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker stop edge",
      "docker snapshot take edge 9",
      "docker one-offs rm edge",
      "docker stop edge",
      "status 9 failure an earlier restore didn't finish, stopped",
    ]);
  });

  test("a take that times out isn't taken for one", async () => {
    const { log, services } = fakes({
      "snapshot take": [{ ...exited(RESTORE_UNFINISHED_EXIT), timedOut: true }],
    });

    await deployLongLived(deployAction(), services);

    expect(log.at(-1)).toBe("status 9 failure snapshot timed out, rolled back to bbbbbbb");
  });
});

// The same deploy with the `postgres` strategy: the database keeps running
// while the rest of the app stops, and a restore runs in the database of
// the version it rolls back to.
describe("with the postgres strategy", () => {
  const app = postgresApp();

  test("keeps the database running for its Snapshot, then starts the new images", async () => {
    const { log, snapshotsIn, services } = fakes({}, app);

    await deployLongLived(deployAction(), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker stop edge but db",
      "docker snapshot take edge 9",
      "docker migrate edge aaaaaaa",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      `status 9 success deployed aaaaaaa ${EDGE_URL}`,
      "docker snapshot prune edge",
      `docker image rm ${STALE}`,
    ]);
    expect(snapshotsIn).toEqual(["take edge aaaaaaa", "prune edge aaaaaaa"]);
  });

  test("a failed up restores the dump into the previous version's database, and starts the previous images", async () => {
    const { log, snapshotsIn, services } = fakes({ up: [exited(1), ok()] }, app);

    await deployLongLived(deployAction(), services);

    expect(log.slice(5)).toEqual([
      "docker up edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge but db",
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure api not healthy after 60 s, rolled back to bbbbbbb",
    ]);
    expect(snapshotsIn).toEqual(["take edge aaaaaaa", "restore edge bbbbbbb"]);
  });

  test("a failed health check is rolled back the same way", async () => {
    const { log, snapshotsIn, services } = fakes(
      { health: [...Array.from({ length: HEALTH_ATTEMPTS }, () => exited(1)), healthy(OLD_SHA)] },
      app,
    );

    await deployLongLived(deployAction(), services);

    expect(log.slice(-5)).toEqual([
      "docker stop edge but db",
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure health check failed (exited 1), rolled back to bbbbbbb",
    ]);
    expect(snapshotsIn.at(-1)).toBe("restore edge bbbbbbb");
  });

  test("a failed restore stops every service, the database included, and says so", async () => {
    const { log, services } = fakes({ up: [exited(1)], "snapshot restore": [exited(1)] }, app);

    await deployLongLived(deployAction(), services);

    expect(log.slice(-4)).toEqual([
      "docker snapshot restore edge 9",
      "docker one-offs rm edge",
      "docker stop edge",
      "status 9 failure api not healthy after 60 s, restore failed, stopped",
    ]);
    expect(log.filter((line) => /prune|image rm/.test(line))).toEqual([]);
  });

  test("with no success Deployment to roll back to, restores into its own database and stops", async () => {
    const { log, snapshotsIn, services } = fakes({ up: [exited(1)] }, app);

    await deployLongLived(deployAction({ rollbackTo: undefined }), services);

    expect(log.slice(-4)).toEqual([
      "docker snapshot restore edge 9",
      "docker one-offs rm edge",
      "docker stop edge",
      "status 9 failure api not healthy after 60 s, rollback failed, stopped",
    ]);
    expect(snapshotsIn.at(-1)).toBe("restore edge aaaaaaa");
  });

  test("a Reset clears the database with it running, then runs beforeStart and firstBoot", async () => {
    const { log, services } = fakes({}, app);

    await deployLongLived(deployAction({ reset: true }), services);

    expect(log.slice(1, 9)).toEqual([
      "docker pull edge aaaaaaa",
      "docker stop edge but db",
      "docker snapshot take edge 9",
      "docker snapshot clear edge 9",
      "docker migrate edge aaaaaaa",
      "docker setup edge aaaaaaa",
      "docker seed edge aaaaaaa",
      "docker snapshot seeded edge",
    ]);
  });
});

describe("a first boot", () => {
  test("on Edge, creates the volume, migrates, sets up with the Password on stdin only, seeds, and starts", async () => {
    const { log, setups, invocations, services } = fakes();

    await deployLongLived(deployAction({ volume: "missing", rollbackTo: undefined }), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker volume create edge 9",
      "docker pull edge aaaaaaa",
      "docker migrate edge aaaaaaa",
      "docker setup edge aaaaaaa",
      "docker seed edge aaaaaaa",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      `status 9 success deployed aaaaaaa ${EDGE_URL}`,
      `docker image rm ${STALE}`,
    ]);
    expect(setups).toEqual([{ email: EMAIL, password: PASSWORD }]);
    // The real invocation, from Edge's firstBoot in the deploy config: the
    // Password goes in on stdin, never in argv.
    expect(invocations.every((invocation) => !invocation.args.includes(PASSWORD))).toBe(true);
    expect(setupOf(invocations)?.args).toContain("--password-stdin");
    expect(setupOf(invocations)?.stdin).toBe(`${PASSWORD}\n`);
  });

  test("on Production, migrates but has no firstBoot: it starts empty for the Maintainer's Setup", async () => {
    const { log, setups, services } = fakes();

    await deployLongLived(
      deployAction({ environment: "production", volume: "missing", rollbackTo: undefined }),
      services,
    );

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker volume create production 9",
      "docker pull production aaaaaaa",
      "docker migrate production aaaaaaa",
      "docker up production aaaaaaa",
      "docker health production aaaaaaa",
      "status 9 success deployed aaaaaaa https://banki.dkomeza.com",
      `docker image rm ${STALE}`,
    ]);
    expect(setups).toEqual([]);
  });

  test("an interrupted one starts over: its project and its own volume go first", async () => {
    const { log, services } = fakes();

    await deployLongLived(deployAction({ volume: "own", rollbackTo: undefined }), services);

    expect(log.slice(0, 5)).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker down edge aaaaaaa",
      "docker volume rm edge",
      "docker volume create edge 9",
      "docker pull edge aaaaaaa",
    ]);
    expect(log.at(-2)).toBe(`status 9 success deployed aaaaaaa ${EDGE_URL}`);
  });

  test("a failed one removes the project and the volume it created, and fails with the reason", async () => {
    const { log, services } = fakes({ seed: [exited(3)] });

    await deployLongLived(deployAction({ volume: "missing", rollbackTo: undefined }), services);

    expect(log.slice(-3)).toEqual([
      "docker down edge aaaaaaa",
      "docker volume rm edge",
      "status 9 failure seed exited 3",
    ]);
    expect(log).not.toContain("docker snapshot restore edge 9");
  });

  test("a failed one never rolls back, even with an older success", async () => {
    const { log, services } = fakes({ up: [exited(1)] });

    await deployLongLived(deployAction({ volume: "missing" }), services);

    expect(log).not.toContain("docker up edge bbbbbbb");
    expect(log.at(-1)).toBe("status 9 failure api not healthy after 60 s");
  });

  test("a volume it couldn't create is not removed", async () => {
    const { log, services } = fakes({ "volume create": [exited(1)] });

    await deployLongLived(deployAction({ volume: "missing" }), services);

    expect(log).not.toContain("docker volume rm edge");
    expect(log.at(-1)).toBe("status 9 failure couldn't create the data volume");
  });

  test("on Edge without its Email or Password, fails with a fixed reason and removes what it made", async () => {
    const { log, services, failSecrets } = fakes();
    failSecrets(new ConfigError("Can't read the secret age-key"));

    await deployLongLived(deployAction({ volume: "missing" }), services);

    expect(log.slice(-3)).toEqual([
      "docker down edge aaaaaaa",
      "docker volume rm edge",
      "status 9 failure setup: a secret is missing, see the agent's log",
    ]);
  });

  test("on Edge whose secret isn't in its secrets lock, says so in its status and removes what it made", async () => {
    const { log, services, failSecrets } = fakes();
    failSecrets(
      new SecretsLockError(
        "BANKI_EDGE_EMAIL isn't in .dockolin/secrets.lock.yaml: run the secrets workflow",
      ),
    );

    await deployLongLived(deployAction({ volume: "missing" }), services);

    expect(log.slice(-3)).toEqual([
      "docker down edge aaaaaaa",
      "docker volume rm edge",
      "status 9 failure setup: BANKI_EDGE_EMAIL isn't in .dockolin/secrets.lock.yaml: run the secrets workflow",
    ]);
  });
});

const reset = (overrides: Partial<LongLivedDeployAction> = {}) =>
  deployAction({ reset: true, ...overrides });

describe("a Reset of Edge", () => {
  test("on a kept volume, stops, takes the Snapshot, clears, migrates, sets up with the Password on stdin only, seeds, and starts", async () => {
    const { log, setups, invocations, services } = fakes();

    await deployLongLived(reset(), services);

    expect(log).toEqual([
      "status 9 in_progress resetting to aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker stop edge",
      "docker snapshot take edge 9",
      "docker snapshot clear edge 9",
      "docker migrate edge aaaaaaa",
      "docker setup edge aaaaaaa",
      "docker seed edge aaaaaaa",
      "docker snapshot seeded edge",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      `status 9 success reset to aaaaaaa ${EDGE_URL}`,
      "docker snapshot prune edge",
      `docker image rm ${STALE}`,
    ]);
    expect(setups).toEqual([{ email: EMAIL, password: PASSWORD }]);
    // The real invocation: the Password goes in on stdin, never in argv.
    expect(invocations.every((invocation) => !invocation.args.includes(PASSWORD))).toBe(true);
    expect(setupOf(invocations)?.stdin).toBe(`${PASSWORD}\n`);
  });

  test("an interrupted one is retried from its start, keeping its existing Snapshot", async () => {
    const { log, services } = fakes({ "snapshot take": [ok("resetting snapshots/9.db")] });

    await deployLongLived(reset(), services);

    expect(log.slice(0, 9)).toEqual([
      "status 9 in_progress resetting to aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker stop edge",
      "docker snapshot take edge 9",
      "docker snapshot clear edge 9",
      "docker migrate edge aaaaaaa",
      "docker setup edge aaaaaaa",
      "docker seed edge aaaaaaa",
      "docker snapshot seeded edge",
    ]);
    expect(log).toContain(`status 9 success reset to aaaaaaa ${EDGE_URL}`);
  });

  test("one a restart cut short is finished by the next deploy, a newer push's included, from the volume's Reset mark", async () => {
    const { log, setups, services } = fakes({
      "snapshot take": [ok("resetting snapshots/9.db")],
    });

    await deployLongLived(deployAction({ reset: false }), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker stop edge",
      "docker snapshot take edge 9",
      "docker snapshot clear edge 9",
      "docker migrate edge aaaaaaa",
      "docker setup edge aaaaaaa",
      "docker seed edge aaaaaaa",
      "docker snapshot seeded edge",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      `status 9 success reset to aaaaaaa ${EDGE_URL}`,
      "docker snapshot prune edge",
      `docker image rm ${STALE}`,
    ]);
    expect(setups).toEqual([{ email: EMAIL, password: PASSWORD }]);
  });

  test("an ordinary deploy whose take says nothing of a Reset never clears", async () => {
    const { log, services } = fakes({ "snapshot take": [ok("taken snapshots/9.db")] });

    await deployLongLived(deployAction(), services);

    expect(log.filter((line) => /clear|seeded|setup|seed /.test(line))).toEqual([]);
  });

  test("a failed end of the Reset is rolled back", async () => {
    const { log, services } = fakes({ "snapshot seeded": [exited(1)] });

    await deployLongLived(reset(), services);

    expect(log).not.toContain("docker up edge aaaaaaa");
    expect(log).toContain("docker snapshot restore edge 9");
    expect(log.at(-1)).toBe("status 9 failure couldn't end the Reset, rolled back to bbbbbbb");
  });

  test("a failed one restores the Snapshot over the cleared database and the previous images", async () => {
    const { log, services } = fakes({ seed: [exited(3)] });

    await deployLongLived(reset(), services);

    expect(log.slice(7)).toEqual([
      "docker seed edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure seed exited 3, rolled back to bbbbbbb",
    ]);
    expect(log.filter((line) => /prune|image rm|volume/.test(line))).toEqual([]);
  });

  test("a failed clear is rolled back too", async () => {
    const { log, services } = fakes({ "snapshot clear": [exited(1)] });

    await deployLongLived(reset(), services);

    expect(log).not.toContain("docker setup edge aaaaaaa");
    expect(log).toContain("docker snapshot restore edge 9");
    expect(log.at(-1)).toBe("status 9 failure couldn't clear the database, rolled back to bbbbbbb");
  });

  test("without Edge's Email or Password, is rolled back with a fixed reason", async () => {
    const { log, services, failSecrets } = fakes();
    failSecrets(new ConfigError("Can't read the secret age-key"));

    await deployLongLived(reset(), services);

    expect(log).toContain("docker snapshot restore edge 9");
    expect(log.at(-1)).toBe(
      "status 9 failure setup: a secret is missing, see the agent's log, rolled back to bbbbbbb",
    );
  });

  test("one whose restore fails too is stopped, and says so", async () => {
    const { log, services } = fakes({ up: [exited(1)], "snapshot restore": [exited(1)] });

    await deployLongLived(reset(), services);

    expect(log.slice(-5)).toEqual([
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker one-offs rm edge",
      "docker stop edge",
      "status 9 failure api not healthy after 60 s, restore failed, stopped",
    ]);
  });

  test("with no volume, is a first boot: no Snapshot to take, nothing to clear", async () => {
    const { log, services } = fakes();

    await deployLongLived(reset({ volume: "missing", rollbackTo: undefined }), services);

    expect(log).toEqual([
      "status 9 in_progress resetting to aaaaaaa",
      "docker volume create edge 9",
      "docker pull edge aaaaaaa",
      "docker migrate edge aaaaaaa",
      "docker setup edge aaaaaaa",
      "docker seed edge aaaaaaa",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      `status 9 success reset to aaaaaaa ${EDGE_URL}`,
      `docker image rm ${STALE}`,
    ]);
  });

  test("with its own interrupted first boot's volume, starts that first boot over", async () => {
    const { log, services } = fakes();

    await deployLongLived(reset({ volume: "own", rollbackTo: undefined }), services);

    expect(log.slice(1, 4)).toEqual([
      "docker down edge aaaaaaa",
      "docker volume rm edge",
      "docker volume create edge 9",
    ]);
    expect(log.filter((line) => /clear|seeded/.test(line))).toEqual([]);
  });
});

describe("the lifecycle phases", () => {
  test("an upgrade runs beforeStart after the Snapshot, and afterHealthy once healthy, before its success", async () => {
    const { log, services } = fakes({}, AFTER_HEALTHY);

    await deployLongLived(deployAction(), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker pull edge aaaaaaa",
      "docker stop edge",
      "docker snapshot take edge 9",
      "docker migrate edge aaaaaaa",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      "docker warm edge aaaaaaa",
      "docker notify edge aaaaaaa",
      `status 9 success deployed aaaaaaa ${EDGE_URL}`,
      "docker snapshot prune edge",
      `docker image rm ${STALE}`,
    ]);
  });

  test("a first boot runs beforeStart, firstBoot, then afterHealthy once healthy", async () => {
    const { log, services } = fakes({}, AFTER_HEALTHY);

    await deployLongLived(deployAction({ volume: "missing", rollbackTo: undefined }), services);

    expect(log).toEqual([
      "status 9 in_progress starting aaaaaaa",
      "docker volume create edge 9",
      "docker pull edge aaaaaaa",
      "docker migrate edge aaaaaaa",
      "docker setup edge aaaaaaa",
      "docker seed edge aaaaaaa",
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      "docker warm edge aaaaaaa",
      "docker notify edge aaaaaaa",
      `status 9 success deployed aaaaaaa ${EDGE_URL}`,
      `docker image rm ${STALE}`,
    ]);
  });

  test("a failed beforeStart command rolls an upgrade back with its own reason, never a failed up", async () => {
    const { log, services } = fakes({ migrate: [exited(1)] }, AFTER_HEALTHY);

    await deployLongLived(deployAction(), services);

    expect(log.slice(4)).toEqual([
      "docker migrate edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure migrate exited 1, rolled back to bbbbbbb",
    ]);
  });

  test("a failed beforeStart command removes a first boot, before its firstBoot runs", async () => {
    const { log, services } = fakes({ migrate: [exited(1)] });

    await deployLongLived(deployAction({ volume: "missing", rollbackTo: undefined }), services);

    expect(log.slice(-5)).toEqual([
      "docker migrate edge aaaaaaa",
      "docker one-offs rm edge",
      "docker down edge aaaaaaa",
      "docker volume rm edge",
      "status 9 failure migrate exited 1",
    ]);
    expect(log).not.toContain("docker setup edge aaaaaaa");
  });

  test("a rollback runs no phase: only the Snapshot and the previous images go back", async () => {
    const { log, services } = fakes({ up: [exited(1), ok()] }, AFTER_HEALTHY);

    await deployLongLived(deployAction(), services);

    expect(log.slice(5)).toEqual([
      "docker up edge aaaaaaa",
      "docker one-offs rm edge",
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure api not healthy after 60 s, rolled back to bbbbbbb",
    ]);
  });

  test("a failed afterHealthy command leaves it a success that notes it, skips the rest, and stops or rolls back nothing", async () => {
    const { log, services } = fakes({ warm: [exited(1)] }, AFTER_HEALTHY);

    await deployLongLived(deployAction(), services);

    expect(log.slice(5)).toEqual([
      "docker up edge aaaaaaa",
      "docker health edge aaaaaaa",
      "docker warm edge aaaaaaa",
      `status 9 success deployed aaaaaaa, warm exited 1 ${EDGE_URL}`,
      "docker snapshot prune edge",
      `docker image rm ${STALE}`,
    ]);
    expect(quiet[1]).toHaveBeenCalledWith(expect.stringContaining("afterHealthy: warm exited 1"));
  });

  test("a Reset's afterHealthy that times out says so after reset to", async () => {
    const { log, services } = fakes(
      { notify: [{ ...exited(137), timedOut: true }] },
      AFTER_HEALTHY,
    );

    await deployLongLived(deployAction({ reset: true }), services);

    expect(log).toContain(`status 9 success reset to aaaaaaa, notify timed out ${EDGE_URL}`);
    expect(log).not.toContain("docker snapshot restore edge 9");
  });

  test("an afterHealthy command that throws is noted as an agent error, and the deploy stands", async () => {
    const { log, services } = fakes({}, AFTER_HEALTHY);
    const runCommand = services.docker.runCommand;
    services.docker.runCommand = (file, invocation, name) =>
      name === "warm"
        ? Promise.reject(new Error("socket gone"))
        : runCommand(file, invocation, name);

    await deployLongLived(deployAction(), services);

    expect(log).toContain(
      `status 9 success deployed aaaaaaa, agent error, see the agent's log ${EDGE_URL}`,
    );
    expect(log).not.toContain("docker snapshot restore edge 9");
  });
});

/** Edge's one-off container for the `place`th command of `phase`, in this deploy. */
const container = (phase: string, place: number) => `banki-edge-${phase}-${place}-${NOW.getTime()}`;

// A phase command killed for its timeout leaves its one-off container
// running, which neither `docker compose stop` nor `down` removes: it would
// write on while a rollback restores the Snapshot under it.
describe("a lifecycle phase's command that times out", () => {
  const timedOut = { ...exited(137), timedOut: true };

  test("on an upgrade, has its container removed, then every one-off, before the restore", async () => {
    const { log, services } = fakes({ migrate: [timedOut] });

    await deployLongLived(deployAction(), services);

    expect(log.slice(4)).toEqual([
      "docker migrate edge aaaaaaa",
      `docker rm ${container("beforestart", 1)}`,
      "docker one-offs rm edge",
      "docker stop edge",
      "docker snapshot restore edge 9",
      "docker up edge bbbbbbb",
      "docker health edge bbbbbbb",
      "status 9 failure migrate timed out, rolled back to bbbbbbb",
    ]);
  });

  test("on a first boot, has its container removed before the volume is", async () => {
    const { log, services } = fakes({ seed: [timedOut] });

    await deployLongLived(deployAction({ volume: "missing", rollbackTo: undefined }), services);

    expect(log.slice(-6)).toEqual([
      "docker seed edge aaaaaaa",
      `docker rm ${container("firstboot", 2)}`,
      "docker one-offs rm edge",
      "docker down edge aaaaaaa",
      "docker volume rm edge",
      "status 9 failure seed timed out",
    ]);
  });

  test("runs each command in a container named by its project, phase, place and the deploy's start", async () => {
    const { invocations, services } = fakes();

    await deployLongLived(deployAction({ volume: "missing", rollbackTo: undefined }), services);

    expect(invocations.map((invocation) => invocation.container)).toEqual([
      container("beforestart", 1),
      container("firstboot", 1),
      container("firstboot", 2),
    ]);
    expect(invocations[0]?.args.slice(0, 5)).toEqual([
      "run",
      "--rm",
      "-T",
      "--name",
      container("beforestart", 1),
    ]);
  });

  test("whose container can't be removed still fails with its own reason, and is rolled back", async () => {
    const { log, services } = fakes({ migrate: [timedOut], rm: [exited(1)] });

    await deployLongLived(deployAction(), services);

    expect(log.at(-1)).toBe("status 9 failure migrate timed out, rolled back to bbbbbbb");
    expect(quiet[1]).toHaveBeenCalledWith(expect.stringContaining("couldn't remove it"));
  });

  test("a sweep of one-off containers that fails or throws is logged, and the rollback goes on", async () => {
    const failing = fakes({ migrate: [exited(1)], "one-offs rm": [exited(1)] });
    const throwing = fakes({ migrate: [exited(1)] });
    throwing.services.docker.removeOneOffs = () => Promise.reject(new Error("socket gone"));

    await deployLongLived(deployAction(), failing.services);
    await deployLongLived(deployAction(), throwing.services);

    for (const { log } of [failing, throwing]) {
      expect(log.at(-1)).toBe("status 9 failure migrate exited 1, rolled back to bbbbbbb");
    }
    expect(quiet[1]).toHaveBeenCalledWith(
      expect.stringContaining("couldn't remove its one-off containers"),
    );
  });
});
