import { describe, expect, test } from "bun:test";
import {
  longLivedFrom as longLivedOf,
  longLivedInjection,
  longLivedVariables,
  postgresSnapshot,
  type PostgresStrategy,
  type ScriptCommand,
  snapshotInvocation,
} from "./long-lived-docker";
import type { RunResult } from "./run";
import { exampleApp } from "./test-app";

const APP = exampleApp();
const longLivedFrom = (listed: { containers: string; volumes: string }) => longLivedOf(listed, APP);
const edge = { app: APP, environment: "edge" };
const production = { app: APP, environment: "production" };

// `docker ps` prints one line per container in the agent's format: the
// project, the Long-lived labels, its service, whether it is a one-off and
// its state; `docker volume ls` prints each volume's name and the Deployment
// whose first boot made it.

const SHA = "a".repeat(40);
const API = `sha256:${"1".repeat(64)}`;
const WEB = `sha256:${"2".repeat(64)}`;
const AT = "2026-10-20T11:00:00.000Z";

const container = (project: string, service: string, state: string, oneoff = "False") =>
  [project, SHA, AT, API, WEB, service, oneoff, state].join("\t");

describe("longLivedFrom", () => {
  test("Edge running, from its containers and its labelled volume", () => {
    const found = longLivedFrom({
      containers: [
        container("banki-edge", "api", "running"),
        container("banki-edge", "web", "running"),
      ].join("\n"),
      volumes: "banki-edge-data\t41\n",
    });

    expect(found.edge).toEqual({
      project: {
        sha: SHA,
        deployedAt: new Date(AT),
        digests: { api: API, web: WEB },
        services: { api: "running", web: "running" },
      },
      volume: { exists: true, deploymentId: 41 },
    });
    expect(found.production).toEqual({ project: undefined, volume: { exists: false } });
  });

  test("a stopped installation, and a one-off container that isn't a service", () => {
    const found = longLivedFrom({
      containers: [
        container("banki-production", "api", "exited"),
        container("banki-production", "api", "running", "True"),
      ].join("\n"),
      volumes: "banki-production-data\t\n",
    });

    expect(found.production).toEqual({
      project: expect.objectContaining({ services: { api: "stopped", web: "missing" } }),
      volume: { exists: true, deploymentId: undefined },
    });
  });

  test("only exactly its project's containers and its volume's name", () => {
    const found = longLivedFrom({
      containers: [
        container("banki-edge-2", "api", "running"),
        container("banki-pr-5", "api", "running"),
        container("banki-slug-edge", "api", "running"),
      ].join("\n"),
      volumes: [
        "banki-edge-data-old\t1",
        "banki-pr-5_banki-data\t",
        "xbanki-production-data\t2",
      ].join("\n"),
    });

    expect(found).toEqual({
      edge: { project: undefined, volume: { exists: false } },
      production: { project: undefined, volume: { exists: false } },
    });
  });

  test("a volume label that isn't a Deployment ID names none", () => {
    for (const label of ["0", "-1", "abc", "1.5"]) {
      expect(
        longLivedFrom({ containers: "", volumes: `banki-edge-data\t${label}` }).edge?.volume,
      ).toEqual({ exists: true, deploymentId: undefined });
    }
  });
});

const target = (environment: string) => ({
  app: APP,
  environment,
  sha: SHA,
  deployedAt: new Date(AT),
  digests: { api: API, web: WEB },
});

describe("what the agent sets in an installation's template", () => {
  test("names the installation, its host and its commit, and the environment's own variables", () => {
    expect(longLivedVariables(target("production"))).toEqual({
      DOCKOLIN_ENVIRONMENT: "production",
      DOCKOLIN_HOST: "banki.dkomeza.com",
      DOCKOLIN_SHA: SHA,
      DOCKOLIN_DEPLOYED_AT: AT,
      // banki's long-lived Newt, at .2 of its long-lived subnet.
      DOCKOLIN_PROXY: "172.31.255.178",
      RELEASE: "true",
    });
    expect(longLivedVariables(target("edge"))).toMatchObject({
      DOCKOLIN_HOST: "edge.banki.dkomeza.com",
      RELEASE: "false",
    });
  });

  test("pins its images, labels it, limits it and gives it its external data volume", () => {
    expect(longLivedInjection(target("edge"))).toEqual({
      images: { api: `ghcr.io/dkomeza/banki-api@${API}`, web: `ghcr.io/dkomeza/banki-web@${WEB}` },
      labels: {
        "banki.long-lived.environment": "edge",
        "banki.long-lived.sha": SHA,
        "banki.long-lived.deployed-at": AT,
        "banki.long-lived.api-digest": API,
        "banki.long-lived.web-digest": WEB,
      },
      resources: { api: { memory: "512m", cpus: "1" }, web: { memory: "128m", cpus: "0.5" } },
      dataVolume: "banki-edge-data",
    });
  });

  test("never lets an environment's variable stand in for one of the agent's", () => {
    const app = exampleApp();
    const first = app.config.longLived?.environments[0];
    if (first !== undefined)
      first.variables = { ...first.variables, DOCKOLIN_HOST: "evil.example.com" };
    expect(longLivedVariables({ ...target("edge"), app }).DOCKOLIN_HOST).toBe(
      "edge.banki.dkomeza.com",
    );
  });
});

describe("snapshotInvocation", () => {
  test("runs the agent's own image with only the volume, no network, a read-only root, as the config's user, on its database", () => {
    expect(snapshotInvocation(edge, ["take", 41])).toEqual([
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
      "1000:1000",
      "--volume",
      "banki-edge-data:/data",
      "banki-preview-agent",
      "bun",
      "agent/snapshot.ts",
      "--database",
      "banki.db",
      "take",
      "41",
    ]);
  });

  test("mounts nothing but the installation's volume", () => {
    const argv = snapshotInvocation(production, ["prune"]);

    expect(argv.filter((arg, index) => argv[index - 1] === "--volume")).toEqual([
      "banki-production-data:/data",
    ]);
    expect(argv).not.toContain("--mount");
    expect(argv).not.toContain("/var/run/docker.sock");
    expect(argv.slice(-5)).toEqual(["bun", "agent/snapshot.ts", "--database", "banki.db", "prune"]);
  });

  test("clears a Reset's database in the same one-off container", () => {
    const argv = snapshotInvocation(edge, ["clear", 41]);

    expect(argv).toEqual([...snapshotInvocation(edge, ["prune"]).slice(0, -1), "clear", "41"]);
    expect(snapshotInvocation(edge, ["seeded"]).at(-1)).toBe("seeded");
  });
});

describe("snapshotInvocation with the postgres strategy", () => {
  test("runs the same one-off container, as the Postgres service's user, keeping only files and marks", () => {
    const longLived = APP.config.longLived;
    if (longLived === undefined) throw new Error("banki's example has no longLived");
    const app = exampleApp({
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

    const argv = snapshotInvocation({ app, environment: "edge" }, ["commit", 41]);

    expect(argv).toEqual(
      snapshotInvocation(edge, ["take", 41])
        .slice(0, -5)
        .map((arg) => (arg === "1000:1000" ? "999:999" : arg))
        .concat(["agent/snapshot.ts", "--postgres", "commit", "41"]),
    );
  });
});

const ok = (stdout = ""): RunResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const failed: RunResult = { exitCode: 1, stdout: "", stderr: "boom", timedOut: false };

/** Steps that log every command; the script says `take`'s `took`, and `fail` fails. */
function postgresSteps(took = "dump snapshots/9.dump.partial", fail?: string) {
  const log: string[] = [];
  const result = (line: string) => {
    log.push(line);
    return Promise.resolve(fail !== undefined && line.includes(fail) ? failed : ok(took));
  };
  return {
    log,
    steps: {
      script: (command: ScriptCommand) => result(`script ${command.join(" ")}`),
      compose: (args: string[]) => result(`compose ${args.join(" ")}`),
    },
  };
}

describe("postgresSnapshot", () => {
  const STRATEGY: PostgresStrategy = {
    strategy: "postgres",
    service: "db",
    database: "banki",
    role: "banki",
    user: "999:999",
  };
  const MOUNT = "/var/lib/postgresql";

  const START = "compose start --wait --wait-timeout 60 db";
  const UP = "compose up --detach --wait --wait-timeout 60 --no-deps db";
  const AS = "--username banki --no-password";

  test("a take dumps the running database as it is, in custom format, into the partial file, then commits it", async () => {
    const { log, steps: run } = postgresSteps();

    expect((await postgresSnapshot(STRATEGY, MOUNT, ["take", 9], run)).exitCode).toBe(0);

    expect(log).toEqual([
      "script take 9",
      START,
      `compose exec -T db pg_dump ${AS} --format custom --file ${MOUNT}/snapshots/9.dump.partial --dbname banki`,
      "script commit 9",
    ]);
  });

  test("a take that is kept, the Reset's copy, or refused dumps nothing, and says what the script said", async () => {
    for (const took of ["kept snapshots/9.dump", "resetting snapshots/9.dump"]) {
      const { log, steps: run } = postgresSteps(took);

      expect((await postgresSnapshot(STRATEGY, MOUNT, ["take", 9], run)).stdout).toBe(took);
      expect(log).toEqual(["script take 9"]);
    }
    const { log, steps: run } = postgresSteps(undefined, "take");
    expect((await postgresSnapshot(STRATEGY, MOUNT, ["take", 9], run)).exitCode).toBe(1);
    expect(log).toEqual(["script take 9"]);
  });

  test("a restore marks itself, drops the database with its connections, restores the dump, and ends", async () => {
    const { log, steps: run } = postgresSteps();

    expect((await postgresSnapshot(STRATEGY, MOUNT, ["restore", 9], run)).exitCode).toBe(0);

    expect(log).toEqual([
      "script restore 9",
      UP,
      `compose exec -T db dropdb ${AS} --if-exists --force banki`,
      `compose exec -T db pg_restore ${AS} --create --exit-on-error --dbname postgres ${MOUNT}/snapshots/9.dump`,
      "script restored",
    ]);
  });

  test("a failed pg_restore ends there, leaving the restore mark", async () => {
    const { log, steps: run } = postgresSteps(undefined, "pg_restore");

    expect((await postgresSnapshot(STRATEGY, MOUNT, ["restore", 9], run)).exitCode).toBe(1);

    expect(log.at(-1)).toContain("pg_restore");
    expect(log).not.toContain("script restored");
  });

  test("a clear marks the Reset, then drops the database and creates it empty", async () => {
    const { log, steps: run } = postgresSteps();

    await postgresSnapshot(STRATEGY, MOUNT, ["clear", 9], run);

    expect(log).toEqual([
      "script clear 9",
      START,
      `compose exec -T db dropdb ${AS} --if-exists --force banki`,
      `compose exec -T db createdb ${AS} banki`,
    ]);
  });

  test("prune and the Reset's end are the script's alone", async () => {
    const { log, steps: run } = postgresSteps();

    await postgresSnapshot(STRATEGY, MOUNT, ["prune"], run);
    await postgresSnapshot(STRATEGY, MOUNT, ["seeded"], run);

    expect(log).toEqual(["script prune", "script seeded"]);
  });
});
