import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresSnapshot, type PostgresSteps, type SnapshotCommand } from "./long-lived-docker";
import { run } from "./run";

// The `postgres` strategy against a real Postgres, as an installation runs
// it: a hardened Compose service on its own data volume, its Snapshots taken
// and restored by the very commands the agent runs, and the Snapshot script
// in a one-off container on the same volume. Skipped without Docker.
//
// The script runs here in Bun's image with this checkout's agent/ mounted,
// where the agent runs it in its own image, built from the same files.

const hasDocker =
  Bun.which("docker") !== null &&
  (await run(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 10_000 }))
    .exitCode === 0;

// Pulling the images can take a while on a fresh runner.
setDefaultTimeout(180_000);

const POSTGRES_IMAGE =
  "postgres:17@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9";
// The agent image's base, as agent/Dockerfile pins it.
const BUN_IMAGE =
  "oven/bun:1.4.3-slim@sha256:14a223fa35747ec728bce300ef85888bc5f7958164d15bbba6a54b22b52a3288";

const id = `${process.pid}${Date.now().toString(36)}`;
const project = `dockolintest${id}`;
const volume = `${project}-data`;
const MOUNT = "/var/lib/postgresql/data";
const STRATEGY = {
  strategy: "postgres",
  service: "db",
  database: "banki",
  role: "banki",
  user: "999:999",
} as const;

const dir = mkdtempSync(join(tmpdir(), "dockolin-postgres-"));
const file = join(dir, "compose.json");

const compose = (args: string[]) =>
  run(["docker", "compose", "--project-name", project, "--file", file, ...args], {
    timeoutMs: 120_000,
  });

const steps: PostgresSteps = {
  script: (command) =>
    run(
      [
        "docker",
        "run",
        "--rm",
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
        STRATEGY.user,
        "--volume",
        `${volume}:/data`,
        "--volume",
        `${import.meta.dir}:/preview/agent:ro`,
        "--workdir",
        "/preview",
        BUN_IMAGE,
        "bun",
        "agent/snapshot.ts",
        "--postgres",
        ...command.map(String),
      ],
      { timeoutMs: 120_000 },
    ),
  compose: (args) => compose(args),
};

const snapshot = async (command: SnapshotCommand) => {
  const result = await postgresSnapshot(STRATEGY, MOUNT, command, steps);
  return { ...result, output: `${result.stdout}${result.stderr}`.trim() };
};

/** A query's rows, one line each. */
async function query(sql: string, database = "banki"): Promise<string[]> {
  const result = await compose([
    "exec",
    "-T",
    "db",
    "psql",
    "--username",
    "banki",
    "--dbname",
    database,
    "--tuples-only",
    "--no-align",
    "--set",
    "ON_ERROR_STOP=1",
    "--command",
    sql,
  ]);
  if (result.exitCode !== 0) throw new Error(`psql: ${result.stderr}`);
  return result.stdout.split("\n").filter((line) => line !== "");
}

const notes = () => query("SELECT value FROM notes ORDER BY id");

beforeAll(async () => {
  if (!hasDocker) return;
  writeFileSync(
    file,
    JSON.stringify({
      services: {
        db: {
          image: POSTGRES_IMAGE,
          user: STRATEGY.user,
          read_only: true,
          tmpfs: ["/var/run/postgresql", "/tmp"],
          cap_drop: ["ALL"],
          security_opt: ["no-new-privileges:true"],
          environment: {
            POSTGRES_USER: "banki",
            POSTGRES_DB: "banki",
            POSTGRES_PASSWORD: "only-on-this-network",
            // A directory of the volume, so `snapshots/` sits beside it.
            PGDATA: `${MOUNT}/pgdata`,
          },
          volumes: [{ type: "volume", source: "data", target: MOUNT }],
          healthcheck: {
            test: ["CMD", "pg_isready", "--username", "banki", "--dbname", "banki"],
            interval: "1s",
            retries: 60,
          },
        },
      },
      volumes: { data: { external: true, name: volume } },
    }),
  );
  for (const argv of [
    ["docker", "volume", "create", volume],
    ["docker", "pull", "--quiet", BUN_IMAGE],
  ]) {
    const result = await run(argv, { timeoutMs: 180_000 });
    if (result.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${result.stderr}`);
  }
  const up = await compose(["up", "--detach", "--wait", "--wait-timeout", "120"]);
  if (up.exitCode !== 0) throw new Error(`up: ${up.stderr}`);
  await query("CREATE TABLE notes (id serial PRIMARY KEY, value text)");
  await query("INSERT INTO notes (value) VALUES ('first'), ('second')");
});

afterAll(async () => {
  if (hasDocker) {
    await compose(["down", "--remove-orphans"]);
    await run(["docker", "volume", "rm", "--force", volume], { timeoutMs: 60_000 });
  }
  rmSync(dir, { recursive: true, force: true });
});

// One installation's life, in order: each test starts where the last left it.
describe.skipIf(!hasDocker)("the postgres strategy on a real Postgres", () => {
  test("a take dumps the database into snapshots/ in the volume, beside its data", async () => {
    const taken = await snapshot(["take", 7]);

    expect(taken.exitCode).toBe(0);
    expect(taken.output).toContain("taken snapshots/7.dump");
    const listed = await compose(["exec", "-T", "db", "ls", `${MOUNT}/snapshots`]);
    expect(listed.stdout.trim()).toBe("7.dump");
  });

  test("a retry keeps the dump it took before its first try", async () => {
    await query("INSERT INTO notes (value) VALUES ('after the take')");

    const again = await snapshot(["take", 7]);

    expect(again.output).toContain("kept snapshots/7.dump");
  });

  test("a failed migration's writes and schema are undone by a restore into a clean database", async () => {
    // The new version's migration, half done, and a connection still open,
    // which the restore's drop must close.
    await query("CREATE TABLE migrated (id int)");
    await query("ALTER TABLE notes ADD COLUMN migrated boolean");
    const stray = await compose([
      "exec",
      "--detach",
      "db",
      "psql",
      "--username",
      "banki",
      "--dbname",
      "banki",
      "--command",
      "SELECT pg_sleep(600)",
    ]);
    expect(stray.exitCode).toBe(0);

    const restored = await snapshot(["restore", 7]);

    expect(restored.exitCode).toBe(0);
    expect(await notes()).toEqual(["first", "second"]);
    expect(
      await query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
      ),
    ).toEqual(["notes"]);
    expect(await query("SELECT datdba::regrole FROM pg_database WHERE datname = 'banki'")).toEqual([
      "banki",
    ]);
  });

  test("leaves no restore mark once restored, so the next take goes ahead", async () => {
    const taken = await snapshot(["take", 8]);

    expect(taken.output).toContain("taken snapshots/8.dump");
  });

  test("a restore that fails leaves its mark, and the next take refuses", async () => {
    // The dump is unreadable: pg_restore fails after the database is dropped.
    const broken = await compose([
      "exec",
      "-T",
      "db",
      "sh",
      "-c",
      `printf broken > ${MOUNT}/snapshots/8.dump`,
    ]);
    expect(broken.exitCode).toBe(0);

    const restored = await snapshot(["restore", 8]);
    const taken = await snapshot(["take", 9]);

    expect(restored.exitCode).not.toBe(0);
    expect(taken.exitCode).toBe(3);
    expect(taken.output).toContain("restore of snapshots/8.dump didn't finish");
    // Every Snapshot stays.
    const listed = await compose(["exec", "-T", "db", "ls", `${MOUNT}/snapshots`]);
    expect(listed.stdout.split("\n").filter((line) => line.endsWith(".dump"))).toEqual([
      "7.dump",
      "8.dump",
    ]);
  });

  test("once the Maintainer removes the mark, the good Snapshot restores", async () => {
    await compose(["exec", "-T", "db", "rm", `${MOUNT}/snapshots/restoring`]);

    const restored = await snapshot(["restore", 7]);

    expect(restored.exitCode).toBe(0);
    expect(await notes()).toEqual(["first", "second"]);
  });

  test("a Reset's clear leaves the database empty, owned by its role, under the Reset mark", async () => {
    const cleared = await snapshot(["clear", 7]);

    expect(cleared.exitCode).toBe(0);
    expect(
      await query("SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'"),
    ).toEqual(["0"]);
    expect(await query("SELECT datdba::regrole FROM pg_database WHERE datname = 'banki'")).toEqual([
      "banki",
    ]);
    // Cut short here, the next take copies the Snapshot from before the Reset.
    expect((await snapshot(["take", 10])).output).toContain("resetting snapshots/10.dump");
    expect((await snapshot(["seeded"])).exitCode).toBe(0);
  });

  test("prune keeps the newest five dumps", async () => {
    await query("CREATE TABLE notes (id serial PRIMARY KEY, value text)");
    for (const next of [11, 12, 13, 14]) {
      await query(`INSERT INTO notes (value) VALUES ('${next}')`);
      expect((await snapshot(["take", next])).exitCode).toBe(0);
    }

    const pruned = await snapshot(["prune"]);

    // 10 to 14 stay: 10 is the Reset's copy of 7.
    expect(pruned.output).toBe("pruned 8, 7");
  });
});
