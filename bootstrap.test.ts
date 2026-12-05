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
const ENDPOINT = "https://pangolin.example.com";
const DOLLAR_KEY = ["key", "with", "dollars"].join("$");
const OLD_PASSWORD = ["abcd", "efgh", "ijkl", "mnop", "qrst"].join("-");
const EDGE_PASSWORD = ["fake", "edge", "password"].join("-");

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
  ENDPOINT,
  // banki's Preview Email: Enter takes the default.
  "",
];

/** The index of the Newts' endpoint in {@link FIRST_ANSWERS}. */
const ENDPOINT_AT = 5;

/** Enter for every question a re-run asks, keeping each value, then the answer to rotating the Password. */
const keepAll = (rotate: string) => [...FIRST_ANSWERS.map(() => ""), rotate];

async function bootstrap(dir: string, answers: string[]) {
  const proc = Bun.spawn(["bash", SCRIPT], {
    env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), DOCKOLIN_SECRETS: dir },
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

/** Every file and directory under `dir`, by its path from there, directories ending in /. */
const tree = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name).slice(dir.length + 1);
      return entry.isDirectory() ? `${path}/` : path;
    })
    .toSorted();

const AGENT_ENV = `GITHUB_APP_ID=12345\nPANGOLIN_API_URL=https://api.pangolin.example.com/v1\nPANGOLIN_ORG_ID=my-org\nNEWT_ENDPOINT=${ENDPOINT}\n`;
const BANKI_LINE = "banki dkomeza/banki";
const BANKI_PASSWORD = "app-secrets/banki/preview-password";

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

  test("writes every setting, in 0600 files in 0700 directories", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS);

    expect(result.exitCode).toBe(0);
    expect(tree(dir)).toEqual([
      "agent.env",
      "app-secrets/",
      "app-secrets/banki/",
      "app-secrets/banki/preview-email",
      "app-secrets/banki/preview-password",
      "apps",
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
    expect(result.stderr).not.toContain("Newt ID");
    expect(read(dir, "app-secrets/banki/preview-email")).toBe("preview@banki.dkomeza.com\n");
  });

  test("writes the list of apps on its first run, with banki's entry, which the agent parses", async () => {
    const dir = secretsDir();

    const result = await bootstrap(dir, FIRST_ANSWERS);

    expect(result.stderr).toContain(`The agent deploys the apps in ${join(dir, "apps")}`);
    expect(parseAppList(read(dir, "apps"))).toEqual([
      { name: "banki", repo: "dkomeza/banki", secretsDir: "/run/secrets/app-secrets/banki" },
    ]);
  });

  test("keeps a list of apps edited by hand, and gives each app its own directory, asking nothing of its Newts", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const apps = `${BANKI_LINE}\npop dkomeza/Pop # a second app\n`;
    writeFileSync(join(dir, "apps"), apps, { mode: 0o600 });

    const result = await bootstrap(dir, keepAll("n"));

    expect(result.exitCode).toBe(0);
    expect(read(dir, "apps")).toBe(apps);
    expect(result.stderr).not.toContain("The agent deploys the apps in");
    expect(mode(join(dir, "app-secrets/pop"))).toBe(0o700);
    expect(readdirSync(join(dir, "app-secrets/pop"))).toEqual([]);
    expect(readdirSync(join(dir, "newts"))).toEqual([]);
  });

  test("asks for banki's Preview User only when banki is in the list", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    writeFileSync(join(dir, "apps"), "pop dkomeza/Pop\n");
    const answers = FIRST_ANSWERS.slice(0, ENDPOINT_AT + 1).map(() => "");

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("Preview Email");
    expect(result.stderr).not.toContain("Rotate");
  });

  test("refuses a list from before each app had its own secrets and networks, writing nothing", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const before = Object.fromEntries(
      tree(dir)
        .filter((path) => !path.endsWith("/"))
        .map((path) => [path, read(dir, path)]),
    );
    writeFileSync(
      join(dir, "apps"),
      "banki dkomeza/banki /run/secrets/apps/banki banki-previews,banki-long-lived\n",
    );
    before.apps = read(dir, "apps");

    const result = await bootstrap(dir, keepAll("n"));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`apps line 1 isn't "<name> <owner/repo>": fix it`);
    expect(
      Object.fromEntries(
        tree(dir)
          .filter((path) => !path.endsWith("/"))
          .map((path) => [path, read(dir, path)]),
      ),
    ).toEqual(before);
  });

  test("refuses a list from before the agent made each app's sites, writing nothing", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const line = "banki dkomeza/banki banki-previews\n";
    writeFileSync(join(dir, "apps"), line);
    const env = read(dir, "agent.env");

    const result = await bootstrap(dir, keepAll("n"));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `apps line 1 lists a Previews site, which the agent makes now: drop it, to "<name> <owner/repo>"`,
    );
    expect(read(dir, "apps")).toBe(line);
    expect(read(dir, "agent.env")).toBe(env);
  });

  test("refuses a list from before the agent picked each app's subnets, writing nothing", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const line = "banki dkomeza/banki banki-previews 172.31.255.0/24 172.31.254.0/24\n";
    writeFileSync(join(dir, "apps"), line);

    const result = await bootstrap(dir, keepAll("n"));

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(
      `apps line 1 lists a Previews site and two subnets, which the agent makes now: drop them, to "<name> <owner/repo>"`,
    );
    expect(read(dir, "apps")).toBe(line);
  });

  test("takes over from the agent before BAN-113: its site, its Newt and banki's secrets", async () => {
    const dir = secretsDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old = {
      "agent.env": `${AGENT_ENV.replace(/NEWT_ENDPOINT=.*\n/, "")}PANGOLIN_SITE=old-site\n`,
      "newt.env": `PANGOLIN_ENDPOINT=https://old.example.com\nNEWT_ID=old-newt\nNEWT_SECRET=${NEWT_SECRET}\n`,
      "preview-email": "old@example.com\n",
      "preview-password": `${OLD_PASSWORD}\n`,
      "edge-email": "edge@example.com\n",
      "edge-password": `${EDGE_PASSWORD}\n`,
    };
    for (const [file, content] of Object.entries(old)) {
      writeFileSync(join(dir, file), content, { mode: 0o600 });
    }
    // Enter for every value it has, the endpoint from newt.env included, and no rotation.
    const answers = ["12345", KEY_PATH, "", PANGOLIN_KEY, "", "", "", "n"];

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(read(dir, "apps")).toBe("# <name> <owner/repo>\nbanki dkomeza/banki\n");
    expect(read(dir, "agent.env")).not.toContain("PANGOLIN_SITE");
    expect(read(dir, "agent.env")).toContain("NEWT_ENDPOINT=https://old.example.com\n");
    expect(result.stderr).toContain("Dropped PANGOLIN_SITE from agent.env");
    expect(readdirSync(join(dir, "newts"))).toEqual([]);
    expect(read(dir, "app-secrets/banki/preview-email")).toBe(old["preview-email"]);
    expect(read(dir, BANKI_PASSWORD)).toBe(old["preview-password"]);
    expect(read(dir, "app-secrets/banki/edge-email")).toBe(old["edge-email"]);
    expect(read(dir, "app-secrets/banki/edge-password")).toBe(old["edge-password"]);
    expect(result.stderr).toContain("preview-password edge-email edge-password");
    // Copied, not moved: whatever still reads them there keeps working.
    for (const [file, content] of Object.entries(old)) {
      if (file !== "agent.env") expect(read(dir, file)).toBe(content);
    }
    expect(result.stderr).toContain(`The agent no longer reads ${join(dir, "newt.env")}`);
    expect(result.stderr).not.toContain(OLD_PASSWORD);
  });

  test("generates the Password and prints it once, never on stdout", async () => {
    const dir = secretsDir();

    const first = await bootstrap(dir, FIRST_ANSWERS);
    const password = read(dir, BANKI_PASSWORD).trim();
    const second = await bootstrap(dir, keepAll("n"));

    expect(password).toMatch(PASSWORD_SHAPE);
    expect(first.stderr).toContain(`Password: ${password}`);
    expect(first.stdout).not.toContain(password);
    expect(second.stderr).not.toContain(password);
  });

  test("keeps every value on a re-run where Enter is the answer", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const contents = () =>
      Object.fromEntries(
        tree(dir).map((path) => [path, path.endsWith("/") ? "" : read(dir, path)]),
      );
    const before = contents();

    const result = await bootstrap(dir, keepAll(""));

    expect(result.exitCode).toBe(0);
    expect(contents()).toEqual(before);
  });

  test("changes only the value given a new answer", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const answers = keepAll("n");
    answers[4] = "other-org";

    await bootstrap(dir, answers);

    expect(read(dir, "agent.env")).toBe(AGENT_ENV.replace("my-org", "other-org"));
    expect(read(dir, "github-app-key")).toBe(`${APP_KEY}\n`);
  });

  test("drops the Preview limits once set by hand in agent.env, which each app's config holds now, and says so", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const env = join(dir, "agent.env");
    writeFileSync(env, `${read(dir, "agent.env")}PREVIEW_CAP=2\nSLUG_PREVIEW_API_MEMORY=96m\n`);

    const result = await bootstrap(dir, keepAll("n"));

    expect(result.exitCode).toBe(0);
    expect(read(dir, "agent.env")).toBe(AGENT_ENV);
    expect(result.stderr).toContain("Dropped from agent.env: PREVIEW_CAP SLUG_PREVIEW_API_MEMORY.");
    expect(mode(env)).toBe(0o600);
  });

  test("rotates the Password only when the answer is yes", async () => {
    const dir = secretsDir();
    await bootstrap(dir, FIRST_ANSWERS);
    const first = read(dir, BANKI_PASSWORD);

    await bootstrap(dir, keepAll("n"));
    expect(read(dir, BANKI_PASSWORD)).toBe(first);

    const rotated = await bootstrap(dir, keepAll("y"));
    const second = read(dir, BANKI_PASSWORD);
    expect(second).not.toBe(first);
    expect(second.trim()).toMatch(PASSWORD_SHAPE);
    expect(rotated.stderr).toContain(`Password: ${second.trim()}`);
    expect(mode(join(dir, BANKI_PASSWORD))).toBe(0o600);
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

  test("takes the Newts' endpoint from a Newt's env file it wrote before, skipping one it can't read", async () => {
    const dir = secretsDir();
    mkdirSync(join(dir, "newts"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "agent.env"), AGENT_ENV.replace(/NEWT_ENDPOINT=.*\n/, ""), {
      mode: 0o600,
    });
    // As the agent writes them, root's: this user can't read the first.
    writeFileSync(
      join(dir, "newts/a-previews.env"),
      "PANGOLIN_ENDPOINT=https://root.example.com\n",
      {
        mode: 0o000,
      },
    );
    writeFileSync(
      join(dir, "newts/banki-previews.env"),
      `PANGOLIN_ENDPOINT=https://before.example.com\nNEWT_ID=n\nNEWT_SECRET=${NEWT_SECRET}\n`,
      { mode: 0o600 },
    );
    const answers = [...FIRST_ANSWERS];
    answers[ENDPOINT_AT] = "";

    const result = await bootstrap(dir, answers);

    expect(result.exitCode).toBe(0);
    expect(read(dir, "agent.env")).toContain("NEWT_ENDPOINT=https://before.example.com\n");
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
