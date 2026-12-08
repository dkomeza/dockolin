import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandInvocation, runCommand } from "./docker";
import { run } from "./run";

// A lifecycle phase's `env` secret, through a real `docker compose run`: the
// agent names it alone in argv, `-e NAME`, and Compose takes its value from
// its own environment into the one-off container's. Skipped without Docker.

const hasDocker =
  Bun.which("docker") !== null &&
  (await run(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 10_000 }))
    .exitCode === 0;

// Pulling the image can take a while on a fresh runner.
setDefaultTimeout(180_000);

const ALPINE =
  "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";

const dir = mkdtempSync(join(tmpdir(), "dockolin-command-env-"));
const project = `tenv${process.pid}${Date.now().toString(36)}`;
const file = join(dir, "compose.json");
writeFileSync(file, JSON.stringify({ services: { api: { image: ALPINE } } }));

afterAll(async () => {
  if (hasDocker) {
    await run(["docker", "compose", "--project-name", project, "--file", file, "down"], {
      timeoutMs: 60_000,
    });
  }
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!hasDocker)("a lifecycle phase's env secret", () => {
  test("reaches the command's environment, and only its name is in argv", async () => {
    const value = "postgres://app:not-in-argv@db/app";
    const invocation = await commandInvocation(
      {
        name: "print",
        service: "api",
        command: ["sh", "-c", 'printf %s "$DATABASE_URL"'],
        stdin: undefined,
        env: { DATABASE_URL: { secret: "DB_URL" } },
      },
      () => Promise.resolve(value),
      `${project}-beforestart-1-0`,
    );

    expect(invocation.args.join(" ")).not.toContain(value);
    const result = await runCommand({ project, file }, invocation, "print");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(value);
  });
});
