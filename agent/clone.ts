import { existsSync } from "node:fs";
import { join } from "node:path";
import { failure } from "./docker";
import { run, type RunResult } from "./run";
import { isCommit } from "./self-update";

// The git adapter: the agent's own clone of the agent repo's `main`
// (ADR-0009, BAN-111), in the dockolin-src volume. Only that repo's
// `refs/heads/main` is ever fetched or checked out, so a pull request's
// branch, and any app repo's code, never reaches the server. A person's
// checkout is never written to.

/** Where agent.compose.yaml mounts the clone's volume. */
export const CLONE_DIR = "/src";

/** The one ref the clone keeps: `main` as last fetched. */
const MAIN = "refs/remotes/origin/main";

/**
 * The environment that has git send an installation token to github.com, as
 * actions/checkout does. Through the environment, so the token is never in a
 * process's arguments or written to the clone's config, which the helper
 * mounts.
 */
export function gitAuthEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

const git = (args: string[], timeoutMs = 30_000, env: Record<string, string> = {}) =>
  run(["git", "-C", CLONE_DIR, ...args], {
    timeoutMs,
    // Never wait for a password nobody will type.
    env: { GIT_TERMINAL_PROMPT: "0", ...env },
  });

function check(result: RunResult, step: string): void {
  if (result.exitCode !== 0) throw new Error(`git ${step} ${failure(result)}`);
}

/**
 * Fetches `repo`'s `main` into the clone with `token`, an installation token
 * for `repo`, checks it out detached for the helper to build, and returns its
 * commit. `repo` is the agent repo, DOCKOLIN_REPO (config.ts). The clone
 * starts empty on the first run. A clone of another repo is fetched over: only
 * `main` as fetched is ever checked out.
 */
export async function fetchMain(token: string, repo: string): Promise<string> {
  const url = `https://github.com/${repo}.git`;
  if (!existsSync(join(CLONE_DIR, ".git"))) {
    console.log(`Cloning ${url} (main only) into ${CLONE_DIR}`);
    check(
      await run(["git", "-c", "init.defaultBranch=main", "init", "--quiet", CLONE_DIR], {
        timeoutMs: 30_000,
      }),
      "init",
    );
  }
  check(
    await git(
      ["fetch", "--quiet", "--no-tags", url, `+refs/heads/main:${MAIN}`],
      300_000,
      gitAuthEnv(token),
    ),
    "fetch",
  );
  const main = (await git(["rev-parse", "--verify", `${MAIN}^{commit}`])).stdout.trim();
  if (!isCommit(main)) throw new Error(`git rev-parse main gave ${JSON.stringify(main)}`);
  check(
    await git([
      "-c",
      "advice.detachedHead=false",
      "checkout",
      "--quiet",
      "--force",
      "--detach",
      main,
    ]),
    "checkout",
  );
  return main;
}
