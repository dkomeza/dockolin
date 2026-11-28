import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "./agent/parse";

// Renders agent.compose.yaml with `docker compose config`, the way Compose
// itself reads it, and checks what it promises: hardening, networks, the
// secrets as files, and no host port anywhere. Skipped without a docker CLI;
// nothing is started. Each app's templates are its own, in its repo:
// example.test.ts checks banki's.

const hasDocker = Bun.which("docker") !== null;

// A runner's first `docker compose` can take seconds to start, past bun's 5s default.
setDefaultTimeout(30_000);

// A fake value, built at runtime so secret scanners don't flag it.
const NEWT_SECRET = ["fake", "newt", "secret"].join("-");

const SECRET_FILES = [
  "github-app-key",
  "pangolin-api-key",
  "apps",
  "preview-email",
  "preview-password",
  "edge-email",
  "edge-password",
];

const secrets = mkdtempSync(join(tmpdir(), "banki-preview-secrets-"));
for (const file of SECRET_FILES) {
  writeFileSync(join(secrets, file), "dummy\n", { mode: 0o600 });
}
writeFileSync(
  join(secrets, "agent.env"),
  "GITHUB_APP_ID=12345\nPANGOLIN_API_URL=https://api.example.com/v1\nPANGOLIN_ORG_ID=org\nPANGOLIN_SITE=previews\n",
);
writeFileSync(
  join(secrets, "newt.env"),
  `PANGOLIN_ENDPOINT=https://pangolin.example.com\nNEWT_ID=id\nNEWT_SECRET=${NEWT_SECRET}\n`,
);
afterAll(() => rmSync(secrets, { recursive: true, force: true }));

type Service = Record<string, unknown> & {
  environment?: Record<string, string>;
  networks?: Record<string, { ipv4_address?: string } | null>;
  labels?: Record<string, string>;
  volumes?: { type: string; source: string; target: string }[];
};
type Rendered = {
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

const HARDENING = {
  read_only: true,
  cap_drop: ["ALL"],
  security_opt: ["no-new-privileges:true"],
  restart: "unless-stopped",
};

const render = (env: Record<string, string> = {}) =>
  config("agent.compose.yaml", { BANKI_PREVIEW_SECRETS: secrets, ...env });

describe.skipIf(!hasDocker)("agent.compose.yaml", () => {
  test("defines banki-previews as internal, on 172.31.255.0/24", async () => {
    const { networks } = await render();

    expect(networks["banki-previews"]).toMatchObject({ name: "banki-previews", internal: true });
  });

  test("hands out banki-previews addresses from the upper half only, so Newt's .2 is never taken", async () => {
    const { networks } = await render();

    expect(networks["banki-previews"]?.ipam).toEqual({
      config: [{ subnet: "172.31.255.0/24", ip_range: "172.31.255.128/25" }],
    });
  });

  test("puts a hardened, pinned Newt at 172.31.255.2, with no socket and only its settings in its env", async () => {
    const { services } = await render();
    const newt = services.newt;

    expect(newt).toMatchObject({ ...HARDENING, tmpfs: ["/tmp"] });
    expect(newt?.image).toMatch(/^fosrl\/newt:1\.18\.1@sha256:[0-9a-f]{64}$/);
    expect(newt?.networks?.["banki-previews"]?.ipv4_address).toBe("172.31.255.2");
    expect(Object.keys(newt?.networks ?? {}).toSorted()).toEqual(["banki-previews", "tunnel"]);
    expect(newt?.volumes ?? []).toEqual([]);
    expect(newt?.environment).toEqual({
      CONFIG_FILE: "/tmp/newt.json",
      DISABLE_SSH: "true",
      DISABLE_CLIENTS: "true",
      PANGOLIN_ENDPOINT: "https://pangolin.example.com",
      NEWT_ID: "id",
      NEWT_SECRET,
    });
  });

  test("gives the agent the socket, its clone and its secrets as files, and keeps it off banki-previews", async () => {
    const { services } = await render();
    const agent = services.agent;

    expect(agent).toMatchObject({ read_only: true, restart: "unless-stopped" });
    expect(agent?.volumes).toEqual([
      expect.objectContaining({ source: "/var/run/docker.sock", target: "/var/run/docker.sock" }),
      expect.objectContaining({ type: "volume", source: "banki-preview-src", target: "/src" }),
    ]);
    // The agent's own at /run/secrets, banki's in a directory of its own,
    // which holds none of the agent's.
    expect(agent?.secrets).toEqual(
      SECRET_FILES.map((name) => ({
        source: name,
        target: ["github-app-key", "pangolin-api-key", "apps"].includes(name)
          ? `/run/secrets/${name}`
          : `/run/secrets/apps/banki/${name}`,
      })),
    );
    expect(Object.keys(agent?.networks ?? {})).toEqual(["default"]);
    // The secrets never reach its environment.
    expect(Object.keys(agent?.environment ?? {}).toSorted()).toEqual([
      "BANKI_PREVIEW_COMMIT",
      "BANKI_PREVIEW_SECRETS",
      "GITHUB_APP_ID",
      "HOME",
      "PANGOLIN_API_URL",
      "PANGOLIN_ORG_ID",
      "PANGOLIN_SITE",
    ]);
  });

  test("tells the agent the commit the helper built it from, and the secrets directory's host path", async () => {
    const commit = "b".repeat(40);
    const { services } = await render({ BANKI_PREVIEW_COMMIT: commit });

    expect(services.agent?.environment).toMatchObject({
      BANKI_PREVIEW_COMMIT: commit,
      BANKI_PREVIEW_SECRETS: secrets,
    });
  });

  test("leaves the commit empty for an agent a person starts, so it moves onto main", async () => {
    const { services } = await render();

    expect(services.agent?.environment?.BANKI_PREVIEW_COMMIT).toBe("");
  });

  test("names the clone's volume outside the project, so the helper can mount it", async () => {
    const { volumes } = await render();

    expect(volumes?.["banki-preview-src"]).toMatchObject({ name: "banki-preview-src" });
  });

  test("publishes no host port", async () => {
    const { services } = await render();

    for (const service of Object.values(services)) expect(service).not.toHaveProperty("ports");
  });
});

describe("the agent's image", () => {
  test("holds only the agent's code: no app's template, which comes from the app's main", async () => {
    const ignore = await Bun.file(join(import.meta.dir, ".dockerignore")).text();
    const dockerfile = await Bun.file(join(import.meta.dir, "agent", "Dockerfile")).text();
    const allowed = ignore
      .split("\n")
      .filter((line) => line.startsWith("!"))
      .map((line) => line.slice(1).trim());

    expect(allowed).toEqual(["agent/*.ts"]);
    expect(dockerfile).not.toMatch(/compose\.yaml/);
    expect(dockerfile).toMatch(/^COPY agent\/\*\.ts \.\/agent\/$/m);
  });
});
