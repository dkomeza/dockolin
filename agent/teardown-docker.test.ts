import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEWTS, newtEnvFile } from "./newts";
import { run } from "./run";
import { tearDown, teardownDocker } from "./teardown";

// A teardown on a real Docker daemon (BAN-119): a small app with a PR
// Preview, a long-lived installation on its external data volume, and its
// Newts' project with its two networks, torn down with the agent's own
// Docker steps and a fake Pangolin. Everything goes but the data volume.
// Skipped without Docker.

const hasDocker =
  Bun.which("docker") !== null &&
  (await run(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 10_000 }))
    .exitCode === 0;

// Pulling the image can take a while on a fresh runner.
setDefaultTimeout(180_000);

const ALPINE =
  "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";
const SLEEP = ["sleep", "3600"];

/** A test-only app name, of the agent's shape, that no real app has. */
const APP = `t${process.pid.toString(36)}${Date.now().toString(36)}`.slice(0, 30);
const DATA = `${APP}-edge-data`;

const dir = mkdtempSync(join(tmpdir(), "dockolin-teardown-docker-"));

async function docker(argv: string[]): Promise<string> {
  const result = await run(["docker", ...argv], { timeoutMs: 170_000 });
  if (result.exitCode !== 0) throw new Error(`docker ${argv.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

async function up(project: string, compose: Record<string, unknown>): Promise<void> {
  const file = join(dir, `${project}.json`);
  writeFileSync(file, JSON.stringify(compose));
  await docker(["compose", "--project-name", project, "--file", file, "up", "--detach"]);
}

/** The names a listing prints that are the test app's. */
const names = async (argv: string[]) =>
  (await docker(argv)).split("\n").filter((name) => name.startsWith(`${APP}-`));

/** Every container, network and volume of the test app, by name. */
async function leftOnDaemon() {
  return {
    containers: await names(["ps", "--all", "--format", "{{.Names}}"]),
    networks: await names(["network", "ls", "--format", "{{.Name}}"]),
    volumes: await names(["volume", "ls", "--format", "{{.Name}}"]),
  };
}

describe.skipIf(!hasDocker)("a teardown on a real daemon", () => {
  afterAll(async () => {
    const left = await leftOnDaemon().catch(() => ({ containers: [], networks: [], volumes: [] }));
    if (left.containers.length > 0) await docker(["rm", "--force", ...left.containers]);
    if (left.networks.length > 0) await docker(["network", "rm", ...left.networks]);
    if (left.volumes.length > 0) await docker(["volume", "rm", ...left.volumes]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("removes the app's projects, networks and Newt files, and keeps its data volume", async () => {
    const service = { image: ALPINE, command: SLEEP };
    await up(`${APP}-newts`, {
      services: Object.fromEntries(
        NEWTS.map((kind) => [
          kind,
          {
            ...service,
            labels: { "dockolin.app": APP, "dockolin.repo-id": "1", "dockolin.repo": `t/${APP}` },
            networks: [kind, "tunnel"],
          },
        ]),
      ),
      networks: {
        previews: { name: `${APP}-previews`, internal: true },
        "long-lived": { name: `${APP}-long-lived`, internal: true },
        tunnel: {},
      },
    });
    await up(`${APP}-pr-1`, {
      services: {
        web: { ...service, volumes: ["cache:/cache"], networks: ["default", "previews"] },
      },
      networks: { default: {}, previews: { name: `${APP}-previews`, external: true } },
      volumes: { cache: {} },
    });
    await docker([
      "volume",
      "create",
      "--label",
      `${APP}.long-lived.environment=edge`,
      "--label",
      `${APP}.long-lived.deployment=1`,
      DATA,
    ]);
    await up(`${APP}-edge`, {
      services: {
        web: {
          ...service,
          labels: { [`${APP}.long-lived.environment`]: "edge" },
          volumes: ["data:/data"],
          networks: ["default", "long-lived"],
        },
      },
      networks: { default: {}, "long-lived": { name: `${APP}-long-lived`, external: true } },
      volumes: { data: { name: DATA, external: true } },
    });
    for (const kind of NEWTS) writeFileSync(newtEnvFile(dir, APP, kind), "NEWT_ID=x\n");

    const done = await tearDown(APP, {
      docker: teardownDocker,
      pangolin: {
        site: () => Promise.resolve(undefined),
        resources: () => Promise.resolve([]),
        deleteResource: () => Promise.resolve(),
        deleteSite: () => Promise.resolve(),
      },
      newtsDir: dir,
    });

    expect(done).toEqual({ kept: [DATA] });
    expect(await leftOnDaemon()).toEqual({ containers: [], networks: [], volumes: [DATA] });
    for (const kind of NEWTS) expect(existsSync(newtEnvFile(dir, APP, kind))).toBe(false);
  });
});
