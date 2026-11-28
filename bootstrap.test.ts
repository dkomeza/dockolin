import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAppList } from "./agent/app-config";

// Runs the real bootstrap script against a temporary directory, answering
// its questions on stdin, in the order it asks them.

const SCRIPT = join(import.meta.dir, "bootstrap");
const PASSWORD_SHAPE = /^[a-z0-9]{4}(-[a-z0-9]{4}){4}$/;

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function secretsDir(): string {
  const parent = mkdtempSync(join(tmpdir(), "banki-bootstrap-"));
  dirs.push(parent);
  return join(parent, "secrets");
}

/** A file outside the secrets directory, as GitHub's download would be. */
function download(name: string, content: string): string {
  const parent = mkdtempSync(join(tmpdir(), "banki-download-"));
  dirs.push(parent);
  const path = join(parent, name);
  writeFileSync(path, `${content}\n`);
  return path;
}

// Fake values, built at runtime so secret scanners don't flag them.
const PEM_LINE = (edge: string) => ["-----", edge, " RSA ", "PRIVATE KEY", "-----"].join("");
const APP_KEY = [PEM_LINE("BEGIN"), "ZmFrZS1hcHAta2V5", PEM_LINE("END")].join("\n");
const OTHER_APP_KEY = [PEM_LINE("BEGIN"), "b3RoZXItYXBwLWtleQ==", PEM_LINE("END")].join("\n");
const GITHUB_TOKEN = ["fake", "github", "token"].join("-");
const PANGOLIN_KEY = ["fake", "pangolin", "key"].join("-");
const NEWT_SECRET = ["fake", "newt", "secret"].join("-");
const DOLLAR_KEY = ["key", "with", "dollars"].join("$");

// Made once, before any test, so FIRST_ANSWERS can hold its path, and
// removed after the last.
const KEY_DIR = mkdtempSync(join(tmpdir(), "banki-download-"));
const KEY_PATH = join(KEY_DIR, "dockolin.private-key.pem");
writeFileSync(KEY_PATH, `${APP_KEY}\n`);
afterAll(() => rmSync(KEY_DIR, { recursive: true, force: true }));

const FIRST_ANSWERS = [
  "12345",
  KEY_PATH,
  "https://api.pangolin.example.com/v1",
  PANGOLIN_KEY,
  "my-org",
  "previews",
  "https://pangolin.example.com",
  "newt-id",
  NEWT_SECRET,
  // The Email: Enter takes the default.
  "",
];

/** Enter for every question, keeping each value, then the answer to rotating the Password. */
const keepAll = (rotate: string) => [...FIRST_ANSWERS.map(() => ""), rotate];

async function bootstrap(dir: string, answers: string[]) {
  const proc = Bun.spawn(["bash", SCRIPT], {
    env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), BANKI_PREVIEW_SECRETS: dir },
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
  return { stdout, stderr, exitCode };
}

const read = (dir: string, file: string) => readFileSync(join(dir, file), "utf8");
const mode = (path: string) => statSync(path).mode & 0o777;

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

  test("writes every setting, in 0600 files in a 0700 directory", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS);

    expect(result.exitCode).toBe(0);
    expect(mode(dir)).toBe(0o700);
    expect(readdirSync(dir).toSorted()).toEqual([
      "agent.env",
      "apps",
      "github-app-key",
      "newt.env",
      "pangolin-api-key",
      "preview-email",
      "preview-password",
    ]);
    for (const file of readdirSync(dir)) expect(mode(join(dir, file))).toBe(0o600);
    expect(read(dir, "github-app-key")).toBe(`${APP_KEY}\n`);
    expect(read(dir, "pangolin-api-key")).toBe(`${PANGOLIN_KEY}\n`);
    expect(read(dir, "agent.env")).toBe(
      "GITHUB_APP_ID=12345\nPANGOLIN_API_URL=https://api.pangolin.example.com/v1\nPANGOLIN_ORG_ID=my-org\nPANGOLIN_SITE=previews\n",
    );
    expect(read(dir, "newt.env")).toBe(
      `PANGOLIN_ENDPOINT=https://pangolin.example.com\nNEWT_ID=newt-id\nNEWT_SECRET=${NEWT_SECRET}\n`,
    );
    expect(read(dir, "preview-email")).toBe("preview@banki.dkomeza.com\n");
  });

  test("writes the list of apps on its first run, with banki's entry, which the agent parses", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS);

    expect(result.stderr).toContain(`The agent deploys the apps in ${join(dir, "apps")}`);
    expect(parseAppList(read(dir, "apps"))).toEqual([
      {
        name: "banki",
        repo: "dkomeza/banki",
        secretsDir: "/run/secrets/apps/banki",
        networks: ["banki-previews", "banki-long-lived"],
      },
    ]);
  });

  test("keeps a list of apps edited by hand", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const apps = "banki dkomeza/banki /run/secrets\npop dkomeza/Pop /run/secrets/pop\n";
    writeFileSync(join(dir, "apps"), apps, { mode: 0o600 });

    const result = await bootstrap(dir, keepAll("n"));

    expect(result.exitCode).toBe(0);
    expect(read(dir, "apps")).toBe(apps);
    expect(result.stderr).not.toContain("The agent deploys the apps in");
  });

  test("generates the Password and prints it once, never on stdout", async () => {
    const dir = secretsDir();

    const first = await bootstrap(dir, FIRST_ANSWERS);
    const password = read(dir, "preview-password").trim();
    const second = await bootstrap(dir, keepAll("n"));

    expect(password).toMatch(PASSWORD_SHAPE);
    expect(first.stderr).toContain(`Password: ${password}`);
    expect(first.stdout).not.toContain(password);
    expect(second.stderr).not.toContain(password);
  });

  test("keeps every value on a re-run where Enter is the answer", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const before = Object.fromEntries(readdirSync(dir).map((file) => [file, read(dir, file)]));

    const result = await bootstrap(dir, keepAll(""));

    expect(result.exitCode).toBe(0);
    expect(Object.fromEntries(readdirSync(dir).map((file) => [file, read(dir, file)]))).toEqual(
      before,
    );
  });

  test("changes only the value given a new answer", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const answers = keepAll("n");
    answers[4] = "other-org";

    await bootstrap(dir, answers);

    expect(read(dir, "agent.env")).toBe(
      "GITHUB_APP_ID=12345\nPANGOLIN_API_URL=https://api.pangolin.example.com/v1\nPANGOLIN_ORG_ID=other-org\nPANGOLIN_SITE=previews\n",
    );
    expect(read(dir, "github-app-key")).toBe(`${APP_KEY}\n`);
  });

  test("drops the Preview limits once set by hand in agent.env, which each app's config holds now, and says so", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const env = join(dir, "agent.env");
    writeFileSync(env, `${read(dir, "agent.env")}PREVIEW_CAP=2\nSLUG_PREVIEW_API_MEMORY=96m\n`);

    const result = await bootstrap(dir, keepAll("n"));

    expect(result.exitCode).toBe(0);
    expect(read(dir, "agent.env")).toBe(
      "GITHUB_APP_ID=12345\nPANGOLIN_API_URL=https://api.pangolin.example.com/v1\nPANGOLIN_ORG_ID=my-org\nPANGOLIN_SITE=previews\n",
    );
    expect(result.stderr).toContain("Dropped from agent.env: PREVIEW_CAP SLUG_PREVIEW_API_MEMORY.");
    expect(mode(env)).toBe(0o600);
  });

  test("rotates the Password only when the answer is yes", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const first = read(dir, "preview-password");

    await bootstrap(dir, keepAll("n"));
    expect(read(dir, "preview-password")).toBe(first);

    const rotated = await bootstrap(dir, keepAll("y"));
    const second = read(dir, "preview-password");
    expect(second).not.toBe(first);
    expect(second.trim()).toMatch(PASSWORD_SHAPE);
    expect(rotated.stderr).toContain(`Password: ${second.trim()}`);
    expect(mode(join(dir, "preview-password"))).toBe(0o600);
  });

  test("refuses a $ in a value for agent.env or newt.env, which Compose would interpolate, and asks again", async () => {
    const dir = secretsDir();
    const answers = [...FIRST_ANSWERS];
    // The org ID (agent.env), then the Newt secret (newt.env), each asked again.
    answers.splice(4, 1, "org$HOME", "my-org");
    answers.splice(9, 1, `${NEWT_SECRET}\${X}`, NEWT_SECRET);

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(result.stderr.match(/No \$, please/g)).toHaveLength(2);
    expect(read(dir, "agent.env")).toContain("PANGOLIN_ORG_ID=my-org\n");
    expect(read(dir, "newt.env")).toContain(`NEWT_SECRET=${NEWT_SECRET}\n`);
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
    const answers = keepAll("n");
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

  test("says to delete and revoke a PAT left from before the App, and never reads it", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    writeFileSync(join(dir, "github-token"), `${GITHUB_TOKEN}\n`, { mode: 0o600 });

    const result = await bootstrap(dir, keepAll("n"));

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(`The agent no longer reads ${join(dir, "github-token")}`);
    expect(result.stderr).not.toContain(GITHUB_TOKEN);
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
