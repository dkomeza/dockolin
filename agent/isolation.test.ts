import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newtsNames } from "./naming";
import { NEWTS, newtsCompose, networksOnServer } from "./newts";
import { run } from "./run";
import { newtAddress, subnetsFor } from "./subnets";
import { checkTemplateSource, render, type TemplateKind, writeRendered } from "./template";

// Two apps on one Docker daemon, as the agent runs them (BAN-113): each
// app's networks and Newts from newts.ts, and a Preview and a long-lived
// installation of each, rendered from templates by template.ts with the
// network rule it enforces. Then a Preview of one app tries to reach every
// container of the other's, by address and by name. Skipped without Docker.
//
// Every container is a small TCP server, `nc` answering "ok" on 8080, in
// Alpine's image; the Newts are stand-ins, sleeping, on their real networks
// and addresses, so nothing reaches Pangolin.

const hasDocker =
  Bun.which("docker") !== null &&
  (await run(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 10_000 }))
    .exitCode === 0;

// Pulling the image can take a while on a fresh runner.
setDefaultTimeout(180_000);

const ALPINE =
  "alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf";
const SERVE = ["sh", "-c", "while true; do echo ok | nc -l -p 8080; done"];
const HARDENED = {
  read_only: true,
  tmpfs: ["/tmp"],
  cap_drop: ["ALL"],
  security_opt: ["no-new-privileges:true"],
};

const id = `${process.pid}${Date.now().toString(36)}`;
// Subnets no other network on the daemon is likely to hold, of the sizes the
// agent picks: a /26 and a /28 (subnets.ts).
const octet = 200 + (Number.parseInt(id.slice(-4), 36) % 50);
const appOf = (letter: string, first: number) => ({
  name: `t${id}${letter}`,
  repo: `dkomeza/t${id}${letter}`,
  repoId: first,
  subnets: { previews: `10.${octet}.${first}.192/26`, longLived: `10.${octet}.${first}.176/28` },
});
const A = appOf("a", 11);
const B = appOf("b", 21);

const dir = mkdtempSync(join(tmpdir(), "dockolin-isolation-"));
/** Every project brought up, in order, with its file: torn down in reverse. */
const projects: { project: string; file: string }[] = [];

async function up(project: string, file: string): Promise<void> {
  projects.push({ project, file });
  const result = await run(
    ["docker", "compose", "--project-name", project, "--file", file, "up", "--detach", "--wait"],
    { timeoutMs: 170_000 },
  );
  if (result.exitCode !== 0) throw new Error(`${project} up: ${result.stderr}`);
}

/** The app's Newts project, as newts.ts makes it, with stand-ins for the Newts. */
async function upNewts(app: typeof A): Promise<void> {
  for (const kind of NEWTS) writeFileSync(join(dir, `${app.name}-${kind}.env`), "NEWT_ID=x\n");
  const compose = newtsCompose(app, dir);
  for (const kind of NEWTS) {
    compose.services[kind] = { ...compose.services[kind], image: ALPINE, command: SERVE };
  }
  const { newtsProject } = newtsNames(app.name);
  await up(newtsProject, writeRendered(newtsProject, compose));
}

/** A one-service template on its app's network of its kind, rendered and checked as the agent does. */
async function upInstallation(app: typeof A, kind: TemplateKind, project: string) {
  const names = newtsNames(app.name);
  const network = kind === "preview" ? names.previewsNetwork : names.longLivedNetwork;
  // A Preview has no way out; an installation reaches the internet.
  const text = JSON.stringify({
    services: { web: { ...HARDENED, command: SERVE, networks: ["default", network] } },
    networks: {
      default: kind === "preview" ? { internal: true } : {},
      [network]: { external: true },
    },
    ...(kind === "long-lived" ? { volumes: { data: {} } } : {}),
  });
  const template = checkTemplateSource(text, `${kind}.yaml`, kind, ["web"], ["web"], [network]);
  const rendered = await render(
    template,
    project,
    {},
    {
      images: { web: ALPINE },
      labels: {},
      resources: { web: { memory: "16m", cpus: "0.1" } },
    },
  );
  await up(project, writeRendered(project, rendered));
}

const container = (project: string, service = "web") => `${project}-${service}-1`;
const preview = (app: typeof A) => `${app.name}-pr-12`;
const installation = (app: typeof A) => `${app.name}-edge`;

/** A container's address on each network it is on. */
async function addresses(name: string): Promise<string[]> {
  const result = await run(
    [
      "docker",
      "inspect",
      "--format",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
      name,
    ],
    { timeoutMs: 30_000 },
  );
  if (result.exitCode !== 0) throw new Error(`inspect ${name}: ${result.stderr}`);
  return result.stdout.trim().split(/\s+/);
}

/** Whether `from` gets "ok" from port 8080 at `target`, an address or a container's name. */
async function reaches(from: string, target: string, tries = 1): Promise<boolean> {
  for (let attempt = 1; attempt <= tries; attempt++) {
    const result = await run(
      ["docker", "exec", from, "sh", "-c", `nc -w 2 ${target} 8080 </dev/null`],
      { timeoutMs: 30_000 },
    );
    if (result.stdout.trim() === "ok") return true;
    if (attempt < tries) await Bun.sleep(500);
  }
  return false;
}

/** Every address and name of `app`'s containers: its Preview's, its installation's and its Newts'. */
async function everythingOf(app: typeof A): Promise<string[]> {
  const { newtsProject } = newtsNames(app.name);
  const containers = [
    container(preview(app)),
    container(installation(app)),
    ...NEWTS.map((kind) => container(newtsProject, kind)),
  ];
  const found = [...containers];
  for (const name of containers) found.push(...(await addresses(name)));
  return found;
}

/**
 * Whether the daemon keeps a container off an internal network it isn't on,
 * as Docker's own firewall rules do on Linux. OrbStack, for one, routes
 * between its networks, so there only a Preview's side can be tested.
 */
async function daemonIsolatesInternalNetworks(): Promise<boolean> {
  const inside = `t${id}inside`;
  const outside = `t${id}outside`;
  const server = `t${id}canary`;
  try {
    await run(["docker", "network", "create", "--internal", inside], { timeoutMs: 30_000 });
    await run(["docker", "network", "create", outside], { timeoutMs: 30_000 });
    await run(
      ["docker", "run", "--detach", "--name", server, "--network", inside, ALPINE, ...SERVE],
      {
        timeoutMs: 170_000,
      },
    );
    const [address = ""] = await addresses(server);
    const probe = await run(
      [
        "docker",
        "run",
        "--rm",
        "--network",
        outside,
        ALPINE,
        "sh",
        "-c",
        `nc -w 2 ${address} 8080 </dev/null`,
      ],
      { timeoutMs: 60_000 },
    );
    return probe.stdout.trim() !== "ok";
  } finally {
    await run(["docker", "rm", "--force", server], { timeoutMs: 30_000 });
    await run(["docker", "network", "rm", inside, outside], { timeoutMs: 30_000 });
  }
}

const isolates = hasDocker && (await daemonIsolatesInternalNetworks());

describe.skipIf(!hasDocker)("two apps on one daemon", () => {
  beforeAll(async () => {
    for (const app of [A, B]) {
      await upNewts(app);
      await upInstallation(app, "preview", preview(app));
      await upInstallation(app, "long-lived", installation(app));
    }
  }, 170_000);

  afterAll(async () => {
    for (const { project, file } of projects.toReversed()) {
      await run(
        [
          "docker",
          "compose",
          "--project-name",
          project,
          "--file",
          file,
          "down",
          "--volumes",
          "--timeout",
          "0",
        ],
        {
          timeoutMs: 120_000,
        },
      );
    }
    rmSync(dir, { recursive: true, force: true });
  }, 170_000);

  test("each have their own two internal networks, on their own subnets", async () => {
    for (const app of [A, B]) {
      const names = newtsNames(app.name);
      for (const [network, subnet] of [
        [names.previewsNetwork, app.subnets.previews],
        [names.longLivedNetwork, app.subnets.longLived],
      ] as const) {
        const result = await run(
          [
            "docker",
            "network",
            "inspect",
            "--format",
            "{{.Internal}} {{range .IPAM.Config}}{{.Subnet}}{{end}}",
            network,
          ],
          { timeoutMs: 30_000 },
        );
        expect(result.stdout.trim()).toBe(`true ${subnet}`);
      }
    }
  });

  test("each keep their subnets: the agent reads them back from their networks", async () => {
    const networks = await networksOnServer();
    for (const app of [A, B]) {
      expect(subnetsFor(app.name, networks, [])).toEqual({ subnets: app.subnets, picked: [] });
    }
  });

  test("each reach their own Previews and installations through their own Newts, at .2", async () => {
    for (const app of [A, B]) {
      const { newtsProject } = newtsNames(app.name);
      expect(await addresses(container(newtsProject, "previews"))).toContain(
        newtAddress(app.subnets.previews),
      );
      expect(await reaches(container(newtsProject, "previews"), container(preview(app)), 20)).toBe(
        true,
      );
      expect(
        await reaches(container(newtsProject, "long-lived"), container(installation(app)), 20),
      ).toBe(true);
    }
  });

  test("keep a Preview of one from reaching anything of the other's, by address or by name", async () => {
    for (const [from, to] of [
      [A, B],
      [B, A],
    ] as const) {
      // It reaches itself, so it is up and serving.
      expect(await reaches(container(preview(from)), container(preview(from)), 20)).toBe(true);
      const targets = await everythingOf(to);
      const reached = await Promise.all(
        targets.map((target) => reaches(container(preview(from)), target)),
      );
      expect(targets.filter((_, index) => reached[index])).toEqual([]);
    }
  });

  test.skipIf(!isolates)(
    "keep an installation of one, which reaches the internet, from reaching the other's Previews",
    async () => {
      for (const [from, to] of [
        [A, B],
        [B, A],
      ] as const) {
        const targets = [container(preview(to)), ...(await addresses(container(preview(to))))];
        const reached = await Promise.all(
          targets.map((target) => reaches(container(installation(from)), target)),
        );
        expect(targets.filter((_, index) => reached[index])).toEqual([]);
      }
    },
  );
});
