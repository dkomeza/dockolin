import { describe, expect, test } from "bun:test";
import { gitAuthEnv } from "./clone";

// The agent repo is private, so the clone is fetched with an installation
// token (BAN-111), handed to git through its environment only.

const TOKEN = "ghs_secret";

describe("git's auth environment", () => {
  const env = gitAuthEnv(TOKEN);

  test("sends the token as actions/checkout does, to github.com only", () => {
    expect(env).toEqual({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${btoa(`x-access-token:${TOKEN}`)}`,
    });
  });

  // Skipped without git: the real git reads the setting from the environment.
  test.skipIf(Bun.which("git") === null)("is read by git as config, with no file", () => {
    const result = Bun.spawnSync(
      ["git", "config", "--get", "http.https://github.com/.extraheader"],
      { env: { PATH: process.env.PATH ?? "", HOME: "/nonexistent", ...env }, stdout: "pipe" },
    );

    expect(result.stdout.toString().trim()).toBe(env.GIT_CONFIG_VALUE_0 ?? "");
  });
});
