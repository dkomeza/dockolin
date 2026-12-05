import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_IMAGE, CLONE_VOLUME } from "./agent/helper";
import { isRecord } from "./agent/parse";

// Renders agent.compose.yaml with `docker compose config`, the way Compose
// itself reads it, and checks what it promises: hardening, networks, the
// secrets as files, and no host port anywhere. Skipped without a docker CLI;
// nothing is started. Each app's templates are its own, in its repo:
// example.test.ts checks banki's. Each app's networks and Newts are the
// agent's to keep up: newts.test.ts checks them.

const hasDocker = Bun.which("docker") !== null;

// A runner's first `docker compose` can take seconds to start, past bun's 5s default.
setDefaultTimeout(30_000);

const SECRET_FILES = ["github-app-key", "pangolin-api-key", "age-key", "ghcr-token"];

const secrets = mkdtempSync(join(tmpdir(), "dockolin-secrets-"));
for (const file of SECRET_FILES) {
  writeFileSync(join(secrets, file), "dummy\n", { mode: 0o600 });
}
writeFileSync(
  join(secrets, "agent.env"),
  "GITHUB_APP_ID=12345\nPANGOLIN_API_URL=https://api.example.com/v1\nPANGOLIN_ORG_ID=org\nNEWT_ENDPOINT=https://pangolin.example.com\n",
);
mkdirSync(join(secrets, "newts"), { mode: 0o700 });
afterAll(() => rmSync(secrets, { recursive: true, force: true }));

type Service = Record<string, unknown> & {
  environment?: Record<string, string>;
  networks?: Record<string, { ipv4_address?: string } | null>;
  labels?: Record<string, string>;
  volumes?: { type: string; source: string; target: string }[];
};
type Rendered = {
  name?: string;
  services: Record<string, Service>;
  networks: Record<string, Record<string, unknown>>;
  volumes?: Record<string, { name?: string; labels?: Record<string, string> }>;
};

function isRendered(value: unknown): value is Rendered {
  return isRecord(value) && isRecord(value.services) && isRecord(value.networks);
}

async function config(file: string, env: Record<string, string>): Promise<Rendered> {
  const proc = Bun.spawn(
    ["docker", "compose", "--file", join(import.meta.dir, file), "config", "--format", "json"],
    {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? tmpdir(), ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`docker compose config ${file} failed: ${stderr}`);
  const rendered: unknown = JSON.parse(stdout);
  if (!isRendered(rendered)) throw new Error(`docker compose config ${file}: unexpected output`);
  return rendered;
}

const render = (env: Record<string, string> = {}) =>
  config("agent.compose.yaml", { DOCKOLIN_SECRETS: secrets, ...env });

describe.skipIf(!hasDocker)("agent.compose.yaml", () => {
  test("runs the agent alone: no Newt and no app's network, which the agent keeps up per app", async () => {
    const { services, networks } = await render();

    expect(Object.keys(services)).toEqual(["agent"]);
    expect(Object.keys(networks)).toEqual(["default"]);
    expect(networks.default).not.toHaveProperty("internal");
  });

  test("gives the agent the socket, its clone, its secrets as files, and its Newts' settings read-write", async () => {
    const { services } = await render();
    const agent = services.agent;

    expect(agent).toMatchObject({ read_only: true, restart: "unless-stopped" });
    expect(agent?.volumes).toEqual([
      expect.objectContaining({ source: "/var/run/docker.sock", target: "/var/run/docker.sock" }),
      expect.objectContaining({ type: "volume", source: "dockolin-src", target: "/src" }),
      expect.objectContaining({
        type: "bind",
        source: join(secrets, "newts"),
        target: "/run/secrets/newts",
        bind: expect.objectContaining({ create_host_path: false }),
      }),
    ]);
    // The agent writes each app's Newts' settings; no app's phase reads them.
    expect(agent?.volumes?.[2]).not.toHaveProperty("read_only");
    // Root, kept to reading and writing files it doesn't own.
    expect(agent?.cap_drop).toEqual(["ALL"]);
    expect(agent?.cap_add).toEqual(["DAC_READ_SEARCH", "DAC_OVERRIDE"]);
    // The agent's own at /run/secrets, its age key among them. No app's
    // secrets are on the server: each comes from its app's secrets lock.
    expect(agent?.secrets).toEqual(
      SECRET_FILES.map((name) => ({ source: name, target: `/run/secrets/${name}` })),
    );
    expect(Object.keys(agent?.networks ?? {})).toEqual(["default"]);
    // The secrets never reach its environment.
    expect(Object.keys(agent?.environment ?? {}).toSorted()).toEqual([
      "DOCKOLIN_COMMIT",
      "DOCKOLIN_SECRETS",
      "GITHUB_APP_ID",
      "HOME",
      "NEWT_ENDPOINT",
      "PANGOLIN_API_URL",
      "PANGOLIN_ORG_ID",
    ]);
  });

  test("tells the agent the commit the helper built it from, and the secrets directory's host path", async () => {
    const commit = "b".repeat(40);
    const { services } = await render({ DOCKOLIN_COMMIT: commit });

    expect(services.agent?.environment).toMatchObject({
      DOCKOLIN_COMMIT: commit,
      DOCKOLIN_SECRETS: secrets,
    });
  });

  test("leaves the commit empty for an agent a person starts, so it moves onto main", async () => {
    const { services } = await render();

    expect(services.agent?.environment?.DOCKOLIN_COMMIT).toBe("");
  });

  test("names the clone's volume outside the project, so the helper can mount it", async () => {
    const { volumes } = await render();

    expect(volumes?.[CLONE_VOLUME]).toMatchObject({ name: CLONE_VOLUME });
  });

  test("is the project dockolin, its agent's image the one the helper runs", async () => {
    const rendered = await render();

    expect(rendered.name).toBe("dockolin");
    expect(rendered.services.agent?.image).toBe(AGENT_IMAGE);
  });

  test("publishes no host port", async () => {
    const { services } = await render();

    for (const service of Object.values(services)) expect(service).not.toHaveProperty("ports");
  });
});

describe("the agent's image", () => {
  test("holds only the agent's code and its locked dependencies: no app's template, which comes from the app's main", async () => {
    const ignore = await Bun.file(join(import.meta.dir, ".dockerignore")).text();
    const dockerfile = await Bun.file(join(import.meta.dir, "agent", "Dockerfile")).text();
    const allowed = ignore
      .split("\n")
      .filter((line) => line.startsWith("!"))
      .map((line) => line.slice(1).trim());

    expect(allowed).toEqual(["package.json", "bun.lock", "agent/*.ts"]);
    expect(dockerfile).not.toMatch(/compose\.yaml/);
    expect(dockerfile).toMatch(/^COPY agent\/\*\.ts \.\/agent\/$/m);
    expect(dockerfile).toMatch(/^COPY package\.json bun\.lock \.\/$/m);
    expect(dockerfile).toMatch(
      /^RUN bun install --frozen-lockfile --production --ignore-scripts$/m,
    );
  });
});
