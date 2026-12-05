import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identityToRecipient } from "age-encryption";
import { IDENTITY } from "./agent/secrets-lock";

// Runs the real bootstrap script against a temporary directory, answering
// its questions on stdin, in the order it asks them. Its `docker` is a fake
// that runs age-keygen.ts with this Bun, and records how it was called; one
// test runs it with the real Docker.

const SCRIPT = join(import.meta.dir, "bootstrap");

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function secretsDir(): string {
  const parent = mkdtempSync(join(tmpdir(), "dockolin-bootstrap-"));
  dirs.push(parent);
  return join(parent, "secrets");
}

/** A file outside the secrets directory, as GitHub's download would be. */
function download(name: string, content: string): string {
  const parent = mkdtempSync(join(tmpdir(), "dockolin-download-"));
  dirs.push(parent);
  const path = join(parent, name);
  writeFileSync(path, `${content}\n`);
  return path;
}

// Fake values, built at runtime so secret scanners don't flag them.
const PEM_LINE = (edge: string) => ["-----", edge, " RSA ", "PRIVATE KEY", "-----"].join("");
const APP_KEY = [PEM_LINE("BEGIN"), "ZmFrZS1hcHAta2V5", PEM_LINE("END")].join("\n");
const OTHER_APP_KEY = [PEM_LINE("BEGIN"), "b3RoZXItYXBwLWtleQ==", PEM_LINE("END")].join("\n");
const PANGOLIN_KEY = ["fake", "pangolin", "key"].join("-");
const ENDPOINT = "https://pangolin.example.com";
const DOLLAR_KEY = ["key", "with", "dollars"].join("$");

// Made once, before any test, so FIRST_ANSWERS can hold its path, and the
// fake docker, and removed after the last.
const KEY_DIR = mkdtempSync(join(tmpdir(), "dockolin-download-"));
const KEY_PATH = join(KEY_DIR, "dockolin.private-key.pem");
writeFileSync(KEY_PATH, `${APP_KEY}\n`);
afterAll(() => rmSync(KEY_DIR, { recursive: true, force: true }));

// The fake docker: logs its arguments, one per line, then runs the script
// mounted at /age-keygen.ts with this Bun, or fails when DOCKER_FAILS is set.
const FAKE_BIN = join(KEY_DIR, "bin");
mkdirSync(FAKE_BIN);
writeFileSync(
  join(FAKE_BIN, "docker"),
  `#!/usr/bin/env bash
printf '%s\\n' "$@" >>"$DOCKER_LOG"
echo --- >>"$DOCKER_LOG"
[ -z "\${DOCKER_FAILS:-}" ] || exit 1
for arg in "$@"; do
  case "$arg" in type=bind,source=*) script="\${arg#type=bind,source=}"; script="\${script%%,*}" ;; esac
done
exec "${process.execPath}" "$script" "\${!#}"
`,
  { mode: 0o755 },
);

const FIRST_ANSWERS = [
  "12345",
  KEY_PATH,
  "https://api.pangolin.example.com/v1",
  PANGOLIN_KEY,
  "my-org",
  ENDPOINT,
  "you/dockolin",
  // No GHCR token: Enter.
  "",
];

/** The index of the Newts' endpoint in {@link FIRST_ANSWERS}. */
const ENDPOINT_AT = 5;

/** Enter for every question a re-run asks, keeping each value. */
const KEEP_ALL = FIRST_ANSWERS.map(() => "");

let runs = 0;

async function bootstrap(
  dir: string,
  answers: string[],
  options: { realDocker?: boolean; dockerFails?: boolean } = {},
) {
  const log = join(KEY_DIR, `docker-${runs++}.log`);
  const proc = Bun.spawn(["bash", SCRIPT], {
    env: {
      PATH: options.realDocker ? (process.env.PATH ?? "") : `${FAKE_BIN}:${process.env.PATH ?? ""}`,
      HOME: tmpdir(),
      DOCKOLIN_SECRETS: dir,
      DOCKER_LOG: log,
      ...(options.dockerFails ? { DOCKER_FAILS: "1" } : {}),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await proc.stdin.write(answers.map((answer) => `${answer}\n`).join(""));
  await proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const docker = existsSync(log)
    ? readFileSync(log, "utf8")
        .split("---\n")
        .filter((call) => call !== "")
        .map((call) => call.trimEnd().split("\n"))
    : [];
  return { stdout, stderr, exitCode, docker };
}

/** The recipient bootstrap printed. */
const printedRecipient = (stderr: string) => /^ {2}(age1\S+)$/m.exec(stderr)?.[1];

const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
const mode = (path: string) => statSync(path).mode & 0o777;

/** Every file and directory under `dir`, by its path from there, directories ending in /. */
const tree = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name).slice(dir.length + 1);
      return entry.isDirectory() ? `${path}/` : path;
    })
    .toSorted();

const AGENT_ENV = `GITHUB_APP_ID=12345\nPANGOLIN_API_URL=https://api.pangolin.example.com/v1\nPANGOLIN_ORG_ID=my-org\nNEWT_ENDPOINT=${ENDPOINT}\nDOCKOLIN_REPO=you/dockolin\n`;

describe("bootstrap", () => {
  test("passes bash -n", async () => {
    const proc = Bun.spawn(["bash", "-n", SCRIPT], { stderr: "pipe" });
    expect(await proc.exited).toBe(0);
  });

  test.skipIf(Bun.which("shellcheck") === null)("passes shellcheck", async () => {
    const proc = Bun.spawn(["shellcheck", SCRIPT], { stdout: "pipe" });
    const output = await new Response(proc.stdout).text();
    expect(output).toBe("");
    expect(await proc.exited).toBe(0);
  });

  test("names no app", () => {
    const script = readFileSync(SCRIPT, "utf8").toLowerCase();
    for (const word of ["banki", "app-secrets", "preview", "edge"]) {
      expect(script).not.toContain(word);
    }
  });

  test("writes the agent's settings and age key, in 0600 files in 0700 directories, and an empty newts/", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS);

    expect(result.exitCode).toBe(0);
    expect(tree(dir)).toEqual([
      "age-key",
      "agent.env",
      // Empty: no GHCR token.
      "ghcr-token",
      "github-app-key",
      // Empty: the agent writes each app's Newts' settings.
      "newts/",
      "pangolin-api-key",
    ]);
    expect(mode(dir)).toBe(0o700);
    for (const path of tree(dir)) {
      expect(mode(join(dir, path))).toBe(path.endsWith("/") ? 0o700 : 0o600);
    }
    expect(read(dir, "github-app-key")).toBe(`${APP_KEY}\n`);
    expect(read(dir, "pangolin-api-key")).toBe(`${PANGOLIN_KEY}\n`);
    expect(read(dir, "agent.env")).toBe(AGENT_ENV);
    expect(read(dir, "ghcr-token")).toBe("");
  });

  test("keeps a GHCR token, never echoing it, keeps it on Enter, and removes it on -", async () => {
    const dir = secretsDir();
    const answers = [...FIRST_ANSWERS];
    answers[answers.length - 1] = "ghp_private";

    const first = await bootstrap(dir, answers);

    expect(first.exitCode).toBe(0);
    expect(read(dir, "ghcr-token")).toBe("ghp_private\n");
    expect(mode(join(dir, "ghcr-token"))).toBe(0o600);
    expect(first.stdout + first.stderr).not.toContain("ghp_private");

    await bootstrap(dir, KEEP_ALL);
    expect(read(dir, "ghcr-token")).toBe("ghp_private\n");

    const removing = [...KEEP_ALL];
    removing[removing.length - 1] = "-";
    await bootstrap(dir, removing);
    expect(read(dir, "ghcr-token")).toBe("");
  });

  test("makes the age key pair, keeps the identity, and prints only its recipient", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS);

    const identity = read(dir, "age-key").trim();
    expect(identity).toMatch(IDENTITY);
    const recipient = printedRecipient(result.stderr);
    expect(recipient).toBe(await identityToRecipient(identity));
    expect(result.stderr).toContain("Made the age key");
    expect(result.stdout + result.stderr).not.toContain(identity);
  });

  test("makes the key in the agent's pinned Bun image, as this user, with no network and only its script", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS);

    const dockerfile = readFileSync(join(import.meta.dir, "agent", "Dockerfile"), "utf8");
    const bunImage = /^FROM (oven\/bun:\S+@sha256:[0-9a-f]{64})$/m.exec(dockerfile)?.[1];
    expect(bunImage).toBeDefined();
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    expect(result.docker).toEqual([
      [
        "run",
        "--rm",
        "--interactive",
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
        `${uid}:${gid}`,
        "--env",
        "HOME=/tmp",
        "--mount",
        `type=bind,source=${join(import.meta.dir, "age-keygen.ts")},target=/age-keygen.ts,readonly`,
        bunImage ?? "",
        "bun",
        "/age-keygen.ts",
        "generate",
      ],
    ]);
  });

  test("keeps the age key on a re-run, and prints its recipient again", async () => {
    const dir = secretsDir();
    const first = await bootstrap(dir, FIRST_ANSWERS);
    const identity = read(dir, "age-key");
    const inode = statSync(join(dir, "age-key")).ino;

    const second = await bootstrap(dir, KEEP_ALL);

    expect(second.exitCode).toBe(0);
    expect(read(dir, "age-key")).toBe(identity);
    expect(statSync(join(dir, "age-key")).ino).toBe(inode);
    expect(printedRecipient(second.stderr)).toBe(printedRecipient(first.stderr));
    expect(second.stderr).toContain("Kept the age key");
    expect(second.docker.at(-1)?.at(-1)).toBe("recipient");
  });

  test("refuses an age key that isn't one, and leaves it", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    writeFileSync(join(dir, "age-key"), "not-a-key\n", { mode: 0o600 });

    const result = await bootstrap(dir, KEEP_ALL);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("age-key isn't an age identity");
    expect(read(dir, "age-key")).toBe("not-a-key\n");
  });

  test("writes nothing when the age key can't be made", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS, { dockerFails: true });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("couldn't make the age key");
    expect(readdirSync(dir)).toEqual([]);
  });

  test.skipIf(Bun.which("docker") === null)(
    "makes a key age reads, with the real Docker",
    async () => {
      const dir = secretsDir();

      const result = await bootstrap(dir, FIRST_ANSWERS, { realDocker: true });

      expect(result.exitCode).toBe(0);
      const identity = read(dir, "age-key").trim();
      expect(printedRecipient(result.stderr)).toBe(await identityToRecipient(identity));
    },
    120_000,
  );

  test("keeps every value on a re-run where Enter is the answer", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const contents = () =>
      Object.fromEntries(
        tree(dir).map((path) => [path, path.endsWith("/") ? "" : read(dir, path)]),
      );
    const before = contents();

    const result = await bootstrap(dir, KEEP_ALL);

    expect(result.exitCode).toBe(0);
    expect(contents()).toEqual(before);
  });

  test("changes only the value given a new answer", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const answers = [...KEEP_ALL];
    answers[4] = "other-org";

    await bootstrap(dir, answers);

    expect(read(dir, "agent.env")).toBe(AGENT_ENV.replace("my-org", "other-org"));
    expect(read(dir, "github-app-key")).toBe(`${APP_KEY}\n`);
  });

  test("refuses a $ in a value for agent.env, which Compose would interpolate, and asks again", async () => {
    const dir = secretsDir();
    const answers = [...FIRST_ANSWERS];
    // The org ID, then the Newts' endpoint, each asked again.
    answers.splice(4, 1, "org$HOME", "my-org");
    answers.splice(ENDPOINT_AT + 1, 1, "https://$HOST", ENDPOINT);

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(result.stderr.match(/No \$, please/g)).toHaveLength(2);
    expect(read(dir, "agent.env")).toBe(AGENT_ENV);
  });

  test("asks again for an agent repo that isn't owner/name", async () => {
    const dir = secretsDir();
    const answers = [...FIRST_ANSWERS];
    answers.splice(
      ENDPOINT_AT + 1,
      1,
      "dockolin",
      "https://github.com/you/dockolin",
      "you/dockolin",
    );

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(result.stderr.match(/owner\/name, please/g)).toHaveLength(2);
    expect(read(dir, "agent.env")).toBe(AGENT_ENV);
  });

  test("offers upstream dockolin as the agent repo when agent.env names none", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS.slice(0, ENDPOINT_AT + 1));

    expect(result.exitCode).toBe(0);
    expect(read(dir, "agent.env")).toEndWith("DOCKOLIN_REPO=dkomeza/dockolin\n");
  });

  test("allows a $ in a secret that isn't in an env file", async () => {
    const dir = secretsDir();
    const answers = [...FIRST_ANSWERS];
    answers[3] = DOLLAR_KEY;

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(read(dir, "pangolin-api-key")).toBe(`${DOLLAR_KEY}\n`);
  });

  test("copies in a new App key only when given its path, in place", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const inode = statSync(join(dir, "github-app-key")).ino;
    const answers = [...KEEP_ALL];
    answers[1] = download("rotated.private-key.pem", OTHER_APP_KEY);

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(read(dir, "github-app-key")).toBe(`${OTHER_APP_KEY}\n`);
    expect(statSync(join(dir, "github-app-key")).ino).toBe(inode);
    expect(mode(join(dir, "github-app-key"))).toBe(0o600);
  });

  test("asks again for an App ID that isn't a number, and a key path that isn't a PEM key", async () => {
    const dir = secretsDir();
    const answers = [...FIRST_ANSWERS];
    answers.splice(
      0,
      2,
      "my-app",
      "12345",
      "/no/such/key.pem",
      download("notes.txt", "hello"),
      KEY_PATH,
    );

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Digits only, please.");
    expect(result.stderr).toContain("Can't read /no/such/key.pem.");
    expect(result.stderr).toContain("is not a PEM private key.");
    expect(read(dir, "agent.env")).toStartWith("GITHUB_APP_ID=12345\n");
    expect(read(dir, "github-app-key")).toBe(`${APP_KEY}\n`);
  });

  test("exits 1 and writes nothing when stdin runs out before a needed value", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, ["12345", KEY_PATH]);

    expect(result.exitCode).toBe(1);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("refuses a directory inside a git work tree", async () => {
    const dir = join(import.meta.dir, ".bootstrap-test-secrets");
    dirs.push(dir);

    const result = await bootstrap(dir, FIRST_ANSWERS);

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("inside a git work tree");
    expect(existsSync(dir)).toBe(false);
  });
});
