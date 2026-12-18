import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "./agent/parse";
import {
  formatSecretsLock,
  lockSecrets,
  parseSecretsLock,
  SECRETS_LOCK_PATH,
  sealSecret,
} from "./agent/secrets-lock";
import {
  OTHER_RECIPIENT,
  TEST_IDENTITY,
  TEST_RECIPIENT,
  TEST_REPO_ID,
  VECTOR,
} from "./agent/test-secrets";
import { type Answer, readWorkflow, workflowHarness, writes } from "./workflow-harness";

// The shared secrets workflow (BAN-122), read from .github/workflows the way
// GitHub reads it. Its steps' scripts run here under bash, the lock step with
// dockolin's own checkout being this repo, and the pull request step against
// a fake `gh`. What the lock step writes, the agent's own code decrypts with
// the test server's key (agent/test-secrets.ts). banki's caller, the worked
// example in docs/examples/banki/, is checked against it too.

const { workflow, job, step, runStep } = workflowHarness("secrets.yml");

const CONFIG = readFileSync(
  join(import.meta.dir, "docs", "examples", "banki", ".dockolin", "deploy.yaml"),
  "utf8",
);
const NAMES = [
  "BANKI_EDGE_EMAIL",
  "BANKI_EDGE_PASSWORD",
  "BANKI_PREVIEW_EMAIL",
  "BANKI_PREVIEW_PASSWORD",
] as const;
// Fake values, built at runtime so secret scanners don't flag them.
const VALUES: Record<string, string> = {
  BANKI_EDGE_EMAIL: "edge@example.com",
  BANKI_EDGE_PASSWORD: ["edge", "pass", "word"].join("-"),
  BANKI_PREVIEW_EMAIL: VECTOR.value,
  BANKI_PREVIEW_PASSWORD: ["preview", "pass", "word"].join("-"),
};
/** banki's config, with no command naming a secret. */
const NO_SECRETS = CONFIG.replaceAll(/^ *stdin: \{ secret: \w+ \}\n/gm, "").replaceAll(
  /\{ secret: \w+ \}/g,
  "plain",
);
/** As `toJSON(secrets)` gives them to the step: every secret the caller inherits. */
const SECRETS = { ...VALUES, GITHUB_TOKEN: "ghs_token", UNRELATED: "not-named" };

/** The outputs a step wrote to $GITHUB_OUTPUT, by name. */
const outputs = (output: string) =>
  Object.fromEntries(
    output
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

/** The lock step, in a checkout of the app with `files`, and this repo as dockolin's. */
async function lockStep(
  env: Record<string, string> = {},
  files: Record<string, string | undefined> = {},
) {
  const given = Object.entries({ "app/.dockolin/deploy.yaml": CONFIG, ...files }).filter(
    (entry): entry is [string, string] => entry[1] !== undefined,
  );
  let dir = "";
  const result = await runStep(
    "lock",
    "lock",
    {
      MODE: "update",
      RECIPIENT: TEST_RECIPIENT,
      REPO_ID: String(TEST_REPO_ID),
      SECRETS_JSON: JSON.stringify(SECRETS),
      ...env,
    },
    {},
    Object.fromEntries(given),
    (runDir) => {
      dir = runDir;
      symlinkSync(import.meta.dir, join(runDir, "dockolin"));
    },
  );
  const lockFile = join(dir, "app", SECRETS_LOCK_PATH);
  return {
    exitCode: result.exitCode,
    /** What it printed. */
    log: result.out,
    /** What it wrote to $GITHUB_OUTPUT. */
    out: outputs(result.output),
    /** The lock file after the step, if any. */
    lock: existsSync(lockFile) ? readFileSync(lockFile, "utf8") : undefined,
  };
}

/** What the test app's secret `name` is bound to. */
const binding = (name: string) => ({ repoId: TEST_REPO_ID, name });

/** The test app's lock of `secrets`, for the test server. */
const lockOf = (secrets: Record<string, string>) =>
  formatSecretsLock({ repoId: TEST_REPO_ID, recipient: TEST_RECIPIENT, secrets });

/** Every secret of `text`, as the agent decrypts it for the test app. */
async function decrypted(text: string | undefined): Promise<Record<string, string>> {
  if (text === undefined) throw new Error("no lock");
  const lock = parseSecretsLock(text);
  const read = lockSecrets({
    repoId: TEST_REPO_ID,
    lock: { kind: "lock", lock },
    identity: () => TEST_IDENTITY,
  });
  const found: Record<string, string> = {};
  for (const name of Object.keys(lock.secrets)) found[name] = await read(name);
  return found;
}

/** The mode the plan step picks for `env`. */
const modeOf = async (env: Record<string, string>) => {
  const result = await runStep("lock", "plan", env);
  expect(result.exitCode).toBe(0);
  return outputs(result.output).mode;
};

describe("what a run does", () => {
  test("a dispatch encrypts every secret again", async () => {
    expect(await modeOf({ EVENT: "workflow_dispatch", REF: "refs/heads/dev" })).toBe("rotate");
  });

  test("a push to main updates the lock", async () => {
    expect(await modeOf({ EVENT: "push", REF: "refs/heads/main" })).toBe("update");
  });

  test("anything else does nothing", async () => {
    expect(await modeOf({ EVENT: "push", REF: "refs/heads/dev" })).toBe("none");
    for (const EVENT of ["pull_request", "pull_request_target", "schedule"]) {
      expect(await modeOf({ EVENT, REF: "refs/heads/main" })).toBe("none");
    }
  });
});

describe("the lock", () => {
  test("holds every secret the config names, which the agent decrypts, and no other", async () => {
    const result = await lockStep();

    expect(result.exitCode).toBe(0);
    expect(result.out).toEqual({
      changed: "true",
      encrypted: NAMES.join(" "),
      kept: "",
      dropped: "",
    });
    expect(parseSecretsLock(result.lock ?? "").recipient).toBe(TEST_RECIPIENT);
    expect(await decrypted(result.lock)).toEqual(VALUES);
  });

  test("masks every value, each line of one too, before printing anything, and prints none otherwise", async () => {
    const multiLine = "first line\nsecond % line";
    const result = await lockStep({
      SECRETS_JSON: JSON.stringify({ ...SECRETS, BANKI_EDGE_PASSWORD: multiLine }),
    });

    expect(result.exitCode).toBe(0);
    const lines = result.log.split("\n").filter((line) => line !== "");
    const masks = lines.filter((line) => line.startsWith("::add-mask::"));
    expect(lines.slice(0, masks.length)).toEqual(masks);
    expect(masks).toEqual([
      `::add-mask::${VALUES.BANKI_EDGE_EMAIL}`,
      "::add-mask::first line%0Asecond %25 line",
      "::add-mask::first line",
      "::add-mask::second %25 line",
      `::add-mask::${VALUES.BANKI_PREVIEW_EMAIL}`,
      `::add-mask::${VALUES.BANKI_PREVIEW_PASSWORD}`,
    ]);
    const rest = lines.slice(masks.length).join("\n");
    for (const value of [...Object.values(SECRETS), "first line", "second % line"]) {
      expect(rest).not.toContain(value);
    }
    expect(result.lock).not.toContain("first line");
    expect((await decrypted(result.lock)).BANKI_EDGE_PASSWORD).toBe(multiLine);
  });

  test("fails, naming each secret the config names that the repo hasn't, and writes nothing", async () => {
    const some = Object.fromEntries(
      Object.entries(SECRETS).filter(([name]) => !name.startsWith("BANKI_EDGE_")),
    );
    const result = await lockStep({ SECRETS_JSON: JSON.stringify(some) });

    expect(result.exitCode).toBe(1);
    expect(result.lock).toBeUndefined();
    expect(result.out).toEqual({});
    expect(result.log).toContain(
      "::error::.dockolin/deploy.yaml names BANKI_EDGE_EMAIL, BANKI_EDGE_PASSWORD, which aren't secrets of this repo",
    );
  });

  test("fails on an empty secret, as on a missing one", async () => {
    const result = await lockStep({
      SECRETS_JSON: JSON.stringify({ ...SECRETS, BANKI_EDGE_EMAIL: "" }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("names BANKI_EDGE_EMAIL, which isn't a secret of this repo");
  });

  test("on a push, keeps each ciphertext still named, drops the rest and encrypts only new names", async () => {
    const old = await sealSecret(
      TEST_RECIPIENT,
      { repoId: TEST_REPO_ID, name: "OLD_SECRET" },
      "old",
    );
    const onMain = formatSecretsLock({
      repoId: TEST_REPO_ID,
      recipient: TEST_RECIPIENT,
      secrets: { [VECTOR.name]: VECTOR.armored, OLD_SECRET: old },
    });

    const result = await lockStep({}, { [`app/${SECRETS_LOCK_PATH}`]: onMain });

    expect(result.exitCode).toBe(0);
    expect(result.out).toEqual({
      changed: "true",
      encrypted: "BANKI_EDGE_EMAIL BANKI_EDGE_PASSWORD BANKI_PREVIEW_PASSWORD",
      kept: VECTOR.name,
      dropped: "OLD_SECRET",
    });
    const lock = parseSecretsLock(result.lock ?? "");
    // The fixed vector, kept byte for byte, still opens with the agent's code.
    expect(lock.secrets[VECTOR.name]).toBe(VECTOR.armored);
    expect(Object.keys(lock.secrets).toSorted()).toEqual([...NAMES]);
    expect(await decrypted(result.lock)).toEqual(VALUES);
  });

  test("on a push, does nothing when the lock wouldn't change", async () => {
    const first = await lockStep();
    const onMain = first.lock ?? "";

    const result = await lockStep({}, { [`app/${SECRETS_LOCK_PATH}`]: onMain });

    expect(result.exitCode).toBe(0);
    expect(result.out).toEqual({ changed: "false", encrypted: "", kept: "", dropped: "" });
    expect(result.lock).toBe(onMain);
    expect(result.log).toContain("wouldn't change");
  });

  test("by hand, encrypts every secret again", async () => {
    const first = await lockStep();
    const onMain = first.lock ?? "";

    const result = await lockStep({ MODE: "rotate" }, { [`app/${SECRETS_LOCK_PATH}`]: onMain });

    expect(result.out.encrypted).toBe(NAMES.join(" "));
    const before = parseSecretsLock(onMain).secrets;
    const after = parseSecretsLock(result.lock ?? "").secrets;
    for (const name of NAMES) expect(after[name]).not.toBe(before[name]);
    expect(await decrypted(result.lock)).toEqual(VALUES);
  });

  test("on a push, encrypts every secret again for a new recipient", async () => {
    const onMain = formatSecretsLock({
      repoId: TEST_REPO_ID,
      recipient: OTHER_RECIPIENT,
      secrets: { [VECTOR.name]: VECTOR.armored },
    });

    const result = await lockStep({}, { [`app/${SECRETS_LOCK_PATH}`]: onMain });

    expect(result.out.encrypted).toBe(NAMES.join(" "));
    expect(result.out.kept).toBe("");
    expect(parseSecretsLock(result.lock ?? "").recipient).toBe(TEST_RECIPIENT);
  });

  test("on a push, encrypts every secret again over another repo's lock", async () => {
    const onMain = formatSecretsLock({
      repoId: 42,
      recipient: TEST_RECIPIENT,
      secrets: { [VECTOR.name]: VECTOR.armored },
    });

    const result = await lockStep({}, { [`app/${SECRETS_LOCK_PATH}`]: onMain });

    expect(result.log).toContain(
      "The lock on main is another repo's, so every secret is encrypted again",
    );
    expect(result.out.encrypted).toBe(NAMES.join(" "));
    expect(result.out.kept).toBe("");
    expect(parseSecretsLock(result.lock ?? "").repoId).toBe(TEST_REPO_ID);
    expect(await decrypted(result.lock)).toEqual(VALUES);
  });

  test("encrypts every secret again over a lock with no repo ID, which it refuses", async () => {
    const onMain = formatSecretsLock({
      repoId: TEST_REPO_ID,
      recipient: TEST_RECIPIENT,
      secrets: { [VECTOR.name]: VECTOR.armored },
    }).replace(/^repoId: .*\n/m, "");

    const result = await lockStep({}, { [`app/${SECRETS_LOCK_PATH}`]: onMain });

    expect(result.log).toContain("::warning::.dockolin/secrets.lock.yaml on main is refused");
    expect(result.out.kept).toBe("");
    expect(await decrypted(result.lock)).toEqual(VALUES);
  });

  test("on a push with a secrets pull request open, starts from its branch's lock, keeping an unmerged rotation", async () => {
    // main has the vector and GONE; the open pull request rotated the vector,
    // and holds OLD_SECRET, which the config no longer names, besides.
    const onMain = formatSecretsLock({
      repoId: TEST_REPO_ID,
      recipient: TEST_RECIPIENT,
      secrets: {
        [VECTOR.name]: VECTOR.armored,
        GONE: await sealSecret(TEST_RECIPIENT, binding("GONE"), "gone"),
      },
    });
    const rotated = await sealSecret(TEST_RECIPIENT, binding(VECTOR.name), VECTOR.value);
    const onBranch = formatSecretsLock({
      repoId: TEST_REPO_ID,
      recipient: TEST_RECIPIENT,
      secrets: {
        [VECTOR.name]: rotated,
        OLD_SECRET: await sealSecret(TEST_RECIPIENT, binding("OLD_SECRET"), "old"),
      },
    });

    const result = await lockStep(
      { BASE_LOCK: "branch.lock.yaml" },
      { [`app/${SECRETS_LOCK_PATH}`]: onMain, "branch.lock.yaml": onBranch },
    );

    expect(result.exitCode).toBe(0);
    expect(result.log).toContain("Starting from the lock on the open pull request's branch");
    const lock = parseSecretsLock(result.lock ?? "");
    expect(lock.secrets[VECTOR.name]).toBe(rotated);
    expect(Object.keys(lock.secrets).toSorted()).toEqual([...NAMES]);
    expect(await decrypted(result.lock)).toEqual(VALUES);
    // Listed against main, as the pull request's diff shows it: the rotation stays in sight.
    expect(result.out).toEqual({
      changed: "true",
      encrypted: NAMES.join(" "),
      kept: "",
      dropped: "GONE",
    });
  });

  test("lists a rotation against main after a push that adds a name, not as kept", async () => {
    // A rotation of all but BANKI_EDGE_PASSWORD, whose pull request is open,
    // then a push that adds BANKI_EDGE_PASSWORD.
    const three = NAMES.filter((name) => name !== "BANKI_EDGE_PASSWORD");
    const sealed = async () =>
      Object.fromEntries(
        await Promise.all(
          three.map(
            async (name) =>
              [name, await sealSecret(TEST_RECIPIENT, binding(name), VALUES[name] ?? "")] as const,
          ),
        ),
      );
    const onMain = lockOf(await sealed());
    const rotation = await sealed();

    const result = await lockStep(
      { BASE_LOCK: "branch.lock.yaml" },
      { [`app/${SECRETS_LOCK_PATH}`]: onMain, "branch.lock.yaml": lockOf(rotation) },
    );

    expect(result.out).toEqual({
      changed: "true",
      encrypted: NAMES.join(" "),
      kept: "",
      dropped: "",
    });
    const lock = parseSecretsLock(result.lock ?? "");
    for (const name of three) expect(lock.secrets[name]).toBe(rotation[name]);
  });

  test("lists as kept what is still main's, with a pull request open", async () => {
    const onMain = (await lockStep()).lock ?? "";
    const onBranch = formatSecretsLock({
      ...parseSecretsLock(onMain),
      secrets: {
        ...parseSecretsLock(onMain).secrets,
        OLD_SECRET: await sealSecret(TEST_RECIPIENT, binding("OLD_SECRET"), "old"),
      },
    });

    const result = await lockStep(
      { BASE_LOCK: "branch.lock.yaml" },
      { [`app/${SECRETS_LOCK_PATH}`]: onMain, "branch.lock.yaml": onBranch },
    );

    // Dropping OLD_SECRET brings the lock back to main's.
    expect(result.out).toEqual({
      changed: "true",
      encrypted: "",
      kept: NAMES.join(" "),
      dropped: "",
    });
  });

  test("fails when the open pull request's lock it is told of isn't there", async () => {
    const result = await lockStep({ BASE_LOCK: "branch.lock.yaml" });

    expect(result.exitCode).toBe(1);
    expect(result.log).toContain(
      "::error::BASE_LOCK is \"branch.lock.yaml\", which doesn't exist: the open pull request's lock wasn't written",
    );
    expect(result.lock).toBeUndefined();
  });

  test("on a push with a secrets pull request open, does nothing when its branch's lock wouldn't change", async () => {
    const onBranch = (await lockStep()).lock ?? "";

    const result = await lockStep(
      { BASE_LOCK: "branch.lock.yaml" },
      { "branch.lock.yaml": onBranch },
    );

    expect(result.out.changed).toBe("false");
    expect(result.log).toContain("on the open pull request's branch wouldn't change");
    // main's checkout is left as it was: it had no lock.
    expect(result.lock).toBeUndefined();
  });

  test("encrypts every secret again over a lock it refuses, and warns", async () => {
    const result = await lockStep({}, { [`app/${SECRETS_LOCK_PATH}`]: "version: 9\n" });

    expect(result.exitCode).toBe(0);
    expect(result.log).toContain(
      "::warning::.dockolin/secrets.lock.yaml on main is refused (version 9 isn't 1",
    );
    expect(await decrypted(result.lock)).toEqual(VALUES);
  });

  test("writes nothing for a config that names no secret, when main has no lock", async () => {
    const config = NO_SECRETS;

    const result = await lockStep({}, { "app/.dockolin/deploy.yaml": config });

    expect(result.exitCode).toBe(0);
    expect(result.out.changed).toBe("false");
    expect(result.lock).toBeUndefined();
  });

  test("empties the lock of a config that names no secret any more", async () => {
    const config = NO_SECRETS;
    const onMain = formatSecretsLock({
      repoId: TEST_REPO_ID,
      recipient: TEST_RECIPIENT,
      secrets: { [VECTOR.name]: VECTOR.armored },
    });

    const result = await lockStep(
      {},
      { "app/.dockolin/deploy.yaml": config, [`app/${SECRETS_LOCK_PATH}`]: onMain },
    );

    expect(result.out).toMatchObject({ changed: "true", dropped: VECTOR.name });
    expect(parseSecretsLock(result.lock ?? "").secrets).toEqual({});
  });

  test("fails on a config the agent would refuse, or none", async () => {
    const refused = await lockStep(
      {},
      { "app/.dockolin/deploy.yaml": CONFIG.replace("BANKI_EDGE_EMAIL", "edge-email") },
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.log).toContain(
      "::error::.dockolin/deploy.yaml is refused: longLived.environments[0].firstBoot[0].command[5].secret: \"edge-email\" isn't a GitHub Actions secret's name",
    );
    expect(refused.lock).toBeUndefined();

    const none = await lockStep({}, { "app/.dockolin/deploy.yaml": undefined });
    expect(none.exitCode).toBe(1);
    expect(none.log).toContain("::error::main has no .dockolin/deploy.yaml");
    expect(none.lock).toBeUndefined();
    expect(none.out).toEqual({});
  });

  test("fails on a recipient that isn't age's", async () => {
    const result = await lockStep({ RECIPIENT: "ssh-ed25519 AAAA" });

    expect(result.exitCode).toBe(1);
    expect(result.log).toContain(
      `::error::the recipient "ssh-ed25519 AAAA" isn't an age recipient, age1…`,
    );
    expect(result.lock).toBeUndefined();
  });
});

const BRANCH_REF = "repos/dkomeza/banki/git/ref/heads/dockolin/secrets";
const OPEN_PRS = "repos/dkomeza/banki/pulls?head=DKomeza:dockolin/secrets&base=main&state=open";
const NEW_LOCK = formatSecretsLock({
  repoId: TEST_REPO_ID,
  recipient: TEST_RECIPIENT,
  secrets: { [VECTOR.name]: VECTOR.armored },
});

/** The pull request step, on a checkout of main with no lock, the new lock written beside it. */
async function prStep(fixtures: Record<string, Answer>) {
  let main = "";
  let tree = "";
  const result = await runStep(
    "lock",
    "pr",
    {
      GH_TOKEN: "ghs_token",
      ENCRYPTED: "BANKI_EDGE_EMAIL BANKI_PREVIEW_EMAIL",
      KEPT: "",
      DROPPED: "OLD_SECRET",
      RUN_URL: "https://github.com/dkomeza/banki/actions/runs/7",
    },
    {
      "POST repos/dkomeza/banki/git/trees": { sha: "tree-sha" },
      "POST repos/dkomeza/banki/git/commits": { sha: "commit-sha" },
      "POST repos/dkomeza/banki/pulls": { number: 12 },
      [`GET ${OPEN_PRS}`]: [],
      ...fixtures,
    },
    { "app/.dockolin/deploy.yaml": CONFIG },
    (dir) => {
      const git = (...args: string[]) => {
        const done = Bun.spawnSync(
          ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
          { cwd: join(dir, "app"), stdout: "pipe", stderr: "pipe" },
        );
        if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${String(done.stderr)}`);
        return String(done.stdout).trim();
      };
      git("init", "--quiet", "--initial-branch=main");
      git("add", ".");
      git("commit", "--quiet", "-m", "main");
      main = git("rev-parse", "HEAD");
      tree = git("rev-parse", "HEAD^{tree}");
      writeFileSync(join(dir, "app", SECRETS_LOCK_PATH), NEW_LOCK);
    },
  );
  return { ...result, main, tree };
}

describe("the pull request", () => {
  test("is one commit on main with the new lock, on a new branch, and a new pull request", async () => {
    const result = await prStep({});

    expect(result.exitCode).toBe(0);
    expect(writes(result.calls)).toEqual([
      {
        method: "POST",
        path: "repos/dkomeza/banki/git/trees",
        body: {
          base_tree: result.tree,
          tree: [
            {
              path: SECRETS_LOCK_PATH,
              mode: "100644",
              type: "blob",
              content: NEW_LOCK,
            },
          ],
        },
      },
      {
        method: "POST",
        path: "repos/dkomeza/banki/git/commits",
        body: {
          message: "chore: update dockolin secrets",
          tree: "tree-sha",
          parents: [result.main],
        },
      },
      {
        method: "POST",
        path: "repos/dkomeza/banki/git/refs",
        body: { ref: "refs/heads/dockolin/secrets", sha: "commit-sha" },
      },
      {
        method: "POST",
        path: "repos/dkomeza/banki/pulls",
        body: {
          title: "chore: update dockolin secrets",
          head: "dockolin/secrets",
          base: "main",
          body: [
            "dockolin's secrets workflow wrote .dockolin/secrets.lock.yaml in https://github.com/dkomeza/banki/actions/runs/7.",
            "",
            "- Encrypted: BANKI_EDGE_EMAIL, BANKI_PREVIEW_EMAIL",
            "- Dropped: OLD_SECRET",
            "",
            "The agent decrypts them from main once this is merged.",
          ].join("\n"),
        },
      },
    ]);
    expect(result.out).toContain("Opened pull request #12");
  });

  test("moves the branch of an open pull request to the new commit, and updates it", async () => {
    const result = await prStep({
      [`GET ${BRANCH_REF}`]: { ref: "refs/heads/dockolin/secrets" },
      [`GET ${OPEN_PRS}`]: [{ number: 9 }],
    });

    expect(result.exitCode).toBe(0);
    const made = writes(result.calls).slice(2);
    expect(made.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "PATCH repos/dkomeza/banki/git/refs/heads/dockolin/secrets",
      "PATCH repos/dkomeza/banki/pulls/9",
    ]);
    expect(made[0]?.body).toEqual({ sha: "commit-sha", force: true });
    expect(made[1]?.body).toMatchObject({ title: "chore: update dockolin secrets" });
    expect(result.out).toContain("Updated pull request #9");
  });

  test("fails, rather than make the branch, when GitHub can't say whether it exists", async () => {
    const result = await prStep({
      [`GET ${BRANCH_REF}`]: { stderr: "gh: Server Error (HTTP 502)", exit: 1 },
    });

    expect(result.exitCode).toBe(1);
    expect(writes(result.calls).map(({ path }) => path)).toEqual([
      "repos/dkomeza/banki/git/trees",
      "repos/dkomeza/banki/git/commits",
    ]);
  });
});

describe("which dockolin runs", () => {
  const SHA = "c".repeat(40);

  test("stops when GitHub gives no workflow repository or commit", async () => {
    for (const env of [
      { WORKFLOW_REPOSITORY: "", WORKFLOW_SHA: SHA },
      { WORKFLOW_REPOSITORY: "dkomeza/dockolin", WORKFLOW_SHA: "" },
    ]) {
      const result = await runStep("lock", "source", env);
      expect(result.exitCode).toBe(1);
      expect(result.out).toContain(
        "::error::GitHub gave no job.workflow_repository or job.workflow_sha",
      );
    }
  });

  test("stops on a workflow commit that isn't a full SHA", async () => {
    const result = await runStep("lock", "source", {
      WORKFLOW_REPOSITORY: "dkomeza/dockolin",
      WORKFLOW_SHA: "main",
    });
    expect(result.exitCode).toBe(1);
    expect(result.out).toContain("::error::job.workflow_sha is main, not a commit");
  });

  test("goes on with this workflow's repository and commit", async () => {
    const result = await runStep("lock", "source", {
      WORKFLOW_REPOSITORY: "dkomeza/dockolin",
      WORKFLOW_SHA: SHA,
    });
    expect(result.exitCode).toBe(0);
  });

  /** A git repo at one commit, made once, and its commit. */
  const checkout = (() => {
    const dir = mkdtempSync(join(tmpdir(), "dockolin-checkout-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => {
      const done = Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: dir, stdout: "pipe", stderr: "pipe" },
      );
      if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${String(done.stderr)}`);
      return String(done.stdout).trim();
    };
    writeFileSync(join(dir, "README.md"), "dockolin\n");
    git("init", "--quiet");
    git("add", ".");
    git("commit", "--quiet", "-m", "dockolin");
    return { dir, head: git("rev-parse", "HEAD") };
  })();

  /** The verify step, with that repo as dockolin/, told the workflow's commit is `sha`. */
  const verify = (sha: string) =>
    runStep("lock", "verify", { WORKFLOW_SHA: sha }, {}, {}, (dir) =>
      symlinkSync(checkout.dir, join(dir, "dockolin")),
    );

  test("goes on when dockolin/ is at the workflow's commit", async () => {
    const result = await verify(checkout.head);
    expect(result.exitCode).toBe(0);
  });

  test("stops when dockolin/ is at any other commit", async () => {
    const result = await verify(SHA);
    expect(result.exitCode).toBe(1);
    expect(result.out).toContain(
      `::error::dockolin/ is at ${checkout.head}, not ${SHA}, this workflow's commit`,
    );
  });
});

const CONTENTS = `GET repos/dkomeza/banki/contents/${SECRETS_LOCK_PATH}?ref=dockolin/secrets`;

/** The base step, and the lock it wrote, if any. */
async function baseStep(fixtures: Record<string, Answer>) {
  let dir = "";
  const result = await runStep(
    "lock",
    "base",
    { GH_TOKEN: "ghs_token" },
    fixtures,
    {},
    (runDir) => {
      dir = runDir;
    },
  );
  const file = join(dir, "branch.lock.yaml");
  return {
    ...result,
    lock: outputs(result.output).lock,
    written: existsSync(file) ? readFileSync(file, "utf8") : undefined,
  };
}

describe("the open pull request's lock", () => {
  test("is none without an open pull request: the run starts from main's", async () => {
    const result = await baseStep({ [`GET ${OPEN_PRS}`]: [] });

    expect(result.exitCode).toBe(0);
    expect(result.lock).toBeUndefined();
    expect(result.out).toContain("No open pull request from dockolin/secrets");
  });

  test("is its branch's lock when one is open", async () => {
    // As the contents API gives it: base64, in lines.
    const content = Buffer.from(NEW_LOCK)
      .toString("base64")
      .replace(/(.{60})/g, "$1\n");
    const result = await baseStep({
      [`GET ${OPEN_PRS}`]: [{ number: 9 }],
      [CONTENTS]: { content, encoding: "base64" },
    });

    expect(result.exitCode).toBe(0);
    expect(result.lock).toBe("branch.lock.yaml");
    expect(result.written).toBe(NEW_LOCK);
  });

  test("is none when the open pull request's branch has no lock", async () => {
    const result = await baseStep({ [`GET ${OPEN_PRS}`]: [{ number: 9 }] });

    expect(result.exitCode).toBe(0);
    expect(result.lock).toBeUndefined();
  });

  test("fails when GitHub can't give the branch's lock", async () => {
    const result = await baseStep({
      [`GET ${OPEN_PRS}`]: [{ number: 9 }],
      [CONTENTS]: { stderr: "gh: Server Error (HTTP 502)", exit: 1 },
    });

    expect(result.exitCode).toBe(1);
    expect(result.lock).toBeUndefined();
  });
});

describe("the workflow", () => {
  test("is only ever called by an app's workflow, with the server's recipient", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
    expect(workflow.on.workflow_call).toMatchObject({
      inputs: { recipient: { type: "string", required: true } },
    });
  });

  test("asks only for its branch's commit and its pull request", () => {
    expect(workflow.permissions).toBeUndefined();
    expect(Object.keys(workflow.jobs)).toEqual(["lock"]);
    expect(job("lock").permissions).toEqual({ contents: "write", "pull-requests": "write" });
  });

  test("runs on a GitHub-hosted runner unless the caller names its own", () => {
    expect(workflow.on.workflow_call).toMatchObject({
      inputs: { runner: { type: "string", default: "ubuntu-latest" } },
    });
    expect(job("lock")["runs-on"]).toBe("${{ inputs.runner }}");
  });

  test("reads main, and dockolin at this workflow's own commit, with no credentials left behind", () => {
    const checkouts = (job("lock").steps ?? []).filter((each) =>
      each.uses?.startsWith("actions/checkout@"),
    );
    expect(checkouts.map((each) => each.with)).toEqual([
      { ref: "main", path: "app", "persist-credentials": false },
      {
        repository: "${{ job.workflow_repository }}",
        ref: "${{ job.workflow_sha }}",
        path: "dockolin",
        "persist-credentials": false,
      },
    ]);
  });

  test("lets only the lock step see the secrets, after dockolin's checkout is checked and the pull request's lock is found", () => {
    const steps = job("lock").steps ?? [];
    const at = (predicate: (each: (typeof steps)[number]) => boolean) => steps.findIndex(predicate);
    // Every expression of each step's env, with and run that reads the secrets.
    const reading = steps.flatMap((each, index) =>
      (["env", "with", "run"] as const).flatMap((field) =>
        (JSON.stringify(each[field] ?? "").match(/\$\{\{[^}]*\}\}/g) ?? [])
          .filter((expression) => /\bsecrets\b/.test(expression))
          .map((expression) => `${each.id ?? index} ${field} ${expression}`),
      ),
    );
    expect(reading).toEqual(["lock env ${{ toJSON(secrets) }}"]);
    const order = [
      at((each) => each.id === "source"),
      at((each) => each.with?.path === "dockolin"),
      at((each) => each.id === "verify"),
      at((each) => each.id === "install"),
      at((each) => each.id === "base"),
      at((each) => each.id === "lock"),
    ];
    const [source = -1] = order;
    expect(order).not.toContain(-1);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(new Set(order).size).toBe(order.length);
    // A failed check skips every later step: none of them overrides it.
    for (const each of steps.slice(source + 1)) {
      expect(each.if ?? "").not.toMatch(/always\(\)|failure\(\)|cancelled\(\)/);
    }
  });

  test("installs only dockolin's locked dependencies, with no install scripts", () => {
    expect(step("lock", "install")).toMatchObject({
      "working-directory": "dockolin",
      run: "bun install --frozen-lockfile --production --ignore-scripts",
    });
  });

  test("hands the lock step the secrets, the recipient and the repo's ID through its environment", () => {
    expect(step("lock", "lock").env).toEqual({
      BASE_LOCK: "${{ steps.base.outputs.lock }}",
      MODE: "${{ steps.plan.outputs.mode }}",
      RECIPIENT: "${{ inputs.recipient }}",
      REPO_ID: "${{ github.repository_id }}",
      SECRETS_JSON: "${{ toJSON(secrets) }}",
    });
    expect(step("lock", "pr").if).toBe("steps.lock.outputs.changed == 'true'");
    expect(step("lock", "pr").env).toMatchObject({ GH_TOKEN: "${{ github.token }}" });
  });

  test("never puts an expression into a script", () => {
    for (const each of job("lock").steps ?? []) expect(each.run ?? "").not.toContain("${{");
  });

  test("pins every action by its full SHA", () => {
    for (const each of job("lock").steps ?? []) {
      if (each.uses !== undefined) expect(each.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
    }
  });
});

describe("banki's caller", () => {
  const path = join(import.meta.dir, "docs", "examples", "banki", ".github", "workflows");
  const caller = readWorkflow(join(path, "secrets.yml"));
  const secrets = caller.jobs.secrets;

  test("calls the shared workflow, pinned to a Release", () => {
    expect(secrets?.uses).toStartWith("dkomeza/dockolin/.github/workflows/secrets.yml@");
    expect(secrets?.uses).not.toMatch(/@(main|master)$/);
    expect(readFileSync(join(path, "secrets.yml"), "utf8")).toMatch(
      /uses: dkomeza\/dockolin\/.+@.+ # v/,
    );
  });

  test("passes the recipient, and inherits its secrets", () => {
    const call = workflow.on.workflow_call;
    const inputs = isRecord(call) && isRecord(call.inputs) ? Object.keys(call.inputs) : [];
    expect(Object.keys(secrets?.with ?? {})).toEqual(["recipient"]);
    for (const key of Object.keys(secrets?.with ?? {})) expect(inputs).toContain(key);
    expect(secrets?.secrets).toBe("inherit");
  });

  test("grants what the shared workflow's job asks for, and nothing at the top", () => {
    expect(secrets?.permissions).toEqual(job("lock").permissions);
    expect(caller.permissions).toEqual({});
  });

  test("runs by hand, and on a push to main that changes the deploy config", () => {
    expect(caller.on).toEqual({
      push: { branches: ["main"], paths: [".dockolin/deploy.yaml"] },
      workflow_dispatch: null,
    });
  });

  test("runs one at a time, never cancelled", () => {
    expect(caller.concurrency).toEqual({ group: "dockolin-secrets", "cancel-in-progress": false });
  });
});
