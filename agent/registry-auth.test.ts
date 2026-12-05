import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pullEnv } from "./registry-auth";

// `docker compose pull` logs in to GHCR through a Docker config the agent
// writes on its tmpfs, only when the operator set a GHCR token.

const root = mkdtempSync(join(tmpdir(), "dockolin-registry-auth-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("a pull's environment", () => {
  test("without a token is nothing, so the pull is anonymous, and writes no config", () => {
    const dir = join(root, "none");

    expect(pullEnv(undefined, dir)).toEqual({});
    expect(() => statSync(dir)).toThrow();
  });

  test("with a token names a Docker config that logs in to GHCR with it, 0600 in a 0700 directory", () => {
    const dir = join(root, "token");

    expect(pullEnv("ghp_secret", dir)).toEqual({ DOCKER_CONFIG: dir });

    const file = join(dir, "config.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      auths: { "ghcr.io": { auth: Buffer.from("dockolin:ghp_secret").toString("base64") } },
    });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("is written again on every pull, so a new token applies to the next", () => {
    const dir = join(root, "rotated");
    pullEnv("ghp_old", dir);

    pullEnv("ghp_new", dir);

    expect(readFileSync(join(dir, "config.json"), "utf8")).toContain(
      Buffer.from("dockolin:ghp_new").toString("base64"),
    );
  });
});
