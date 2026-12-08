import { describe, expect, test } from "bun:test";
import {
  commandInvocation,
  oneOffName,
  type Listed,
  previewInjection,
  previewVariables,
  projectsFrom as projectsOf,
  slugProjectsFrom as slugProjectsOf,
  targetOf,
} from "./docker";
import { exampleApp } from "./test-app";

// `docker ps`, `docker volume ls` and `docker network ls` print one line per
// object in the agent's format: the project, the Preview labels, and for a
// container its service, whether it is a one-off and its state.

const APP = exampleApp();
const projectsFrom = (listed: Listed) => projectsOf(listed, APP);
const slugProjectsFrom = (listed: Listed) => slugProjectsOf(listed, APP);

const SHA = "a".repeat(40);
const API = `sha256:${"1".repeat(64)}`;
const WEB = `sha256:${"2".repeat(64)}`;
const AT = "2026-10-20T11:00:00.000Z";

const labels = (project: string, sha = SHA) => [project, sha, AT, API, WEB].join("\t");
const container = (project: string, service: string, state: string, oneoff = "False") =>
  `${labels(project)}\t${service}\t${oneoff}\t${state}`;

describe("projectsFrom", () => {
  test("a running Preview, from its containers", () => {
    const projects = projectsFrom({
      containers: [
        container("banki-pr-5", "api", "running"),
        container("banki-pr-5", "web", "running"),
      ].join("\n"),
      volumes: labels("banki-pr-5"),
      networks: labels("banki-pr-5"),
    });

    expect(projects).toEqual([
      {
        pr: 5,
        sha: SHA,
        deployedAt: new Date(AT),
        digests: { api: API, web: WEB },
        services: { api: "running", web: "running" },
      },
    ]);
  });

  test("a project with only a volume and a network, as a failed firstBoot leaves it", () => {
    const projects = projectsFrom({
      containers: "",
      volumes: labels("banki-pr-5"),
      networks: labels("banki-pr-5"),
    });

    expect(projects).toEqual([
      expect.objectContaining({ pr: 5, sha: SHA, services: { api: "missing", web: "missing" } }),
    ]);
  });

  test("a project with only a network is still found", () => {
    const projects = projectsFrom({ containers: "", volumes: "", networks: labels("banki-pr-9") });

    expect(projects.map((project) => project.pr)).toEqual([9]);
  });

  test("a restarting or paused container keeps its state: it still holds its place", () => {
    const projects = projectsFrom({
      containers: [
        container("banki-pr-5", "api", "restarting"),
        container("banki-pr-5", "web", "paused"),
      ].join("\n"),
      volumes: "",
      networks: "",
    });

    expect(projects).toEqual([
      expect.objectContaining({ services: { api: "restarting", web: "paused" } }),
    ]);
  });

  test("every other state is stopped", () => {
    const projects = ["exited", "created", "dead", "removing"].map(
      (state) =>
        projectsFrom({
          containers: [
            container("banki-pr-5", "api", state),
            container("banki-pr-5", "web", state),
          ].join("\n"),
          volumes: "",
          networks: "",
        })[0],
    );

    for (const project of projects) {
      expect(project).toEqual(
        expect.objectContaining({ services: { api: "stopped", web: "stopped" } }),
      );
    }
  });

  test("a one-off container from a lifecycle phase's command finds the project, but isn't its api", () => {
    const projects = projectsFrom({
      containers: container("banki-pr-5", "api", "running", "True"),
      volumes: "",
      networks: "",
    });

    expect(projects).toEqual([
      expect.objectContaining({ pr: 5, services: { api: "missing", web: "missing" } }),
    ]);
  });

  test("the service containers' labels win over the volume's", () => {
    const newer = "b".repeat(40);
    const projects = projectsFrom({
      containers: `${labels("banki-pr-5", newer)}\tweb\tFalse\trunning`,
      volumes: labels("banki-pr-5"),
      networks: "",
    });

    expect(projects).toEqual([expect.objectContaining({ sha: newer })]);
  });

  test("objects with no Preview labels give a project with nothing known", () => {
    const projects = projectsFrom({ containers: "", volumes: "banki-pr-5\t\t\t\t", networks: "" });

    expect(projects).toEqual([
      {
        pr: 5,
        sha: undefined,
        deployedAt: undefined,
        digests: undefined,
        services: { api: "missing", web: "missing" },
      },
    ]);
  });

  test("every other Compose project is ignored", () => {
    const projects = projectsFrom({
      containers: [
        container("banki", "api", "running"),
        container("banki-pr-", "api", "running"),
        container("banki-pr-05", "api", "running"),
        container("banki-pr-5-x", "api", "running"),
        container("homelab", "web", "running"),
      ].join("\n"),
      volumes: labels("banki-smoke-1"),
      networks: labels("banki-preview"),
    });

    expect(projects).toEqual([]);
  });

  test("several projects, ordered by PR", () => {
    const projects = projectsFrom({
      containers: container("banki-pr-12", "web", "running"),
      volumes: [labels("banki-pr-3"), labels("banki-pr-12")].join("\n"),
      networks: "",
    });

    expect(projects.map((project) => project.pr)).toEqual([3, 12]);
  });
});

describe("slugProjectsFrom", () => {
  test("a running Slug Preview, from its containers, volume and network", () => {
    const projects = slugProjectsFrom({
      containers: [
        container("banki-slug-blue", "api", "running"),
        container("banki-slug-blue", "web", "restarting"),
      ].join("\n"),
      volumes: labels("banki-slug-blue"),
      networks: labels("banki-slug-blue"),
    });

    expect(projects).toEqual([
      {
        slug: "blue",
        sha: SHA,
        deployedAt: new Date(AT),
        digests: { api: API, web: WEB },
        services: { api: "running", web: "restarting" },
      },
    ]);
  });

  test("the two pools never see each other's projects, ordered by Slug", () => {
    const listed = {
      containers: [
        container("banki-pr-5", "api", "running"),
        container("banki-slug-cyan", "api", "running"),
      ].join("\n"),
      volumes: [labels("banki-slug-blue"), labels("banki-pr-7")].join("\n"),
      networks: "",
    };

    expect(projectsFrom(listed).map((project) => project.pr)).toEqual([5, 7]);
    expect(slugProjectsFrom(listed).map((project) => project.slug)).toEqual(["blue", "cyan"]);
  });

  test("a project named for an invalid or reserved Slug is ignored", () => {
    const projects = slugProjectsFrom({
      containers: [
        container("banki-slug-", "api", "running"),
        container("banki-slug-www", "api", "running"),
        container("banki-slug-Blue", "api", "running"),
        container("banki-slug-pr-5", "api", "running"),
      ].join("\n"),
      volumes: "",
      networks: "",
    });

    expect(projects).toEqual([]);
  });
});

describe("a template's services", () => {
  test("each start missing, so one the template has but Docker doesn't is never up", () => {
    const app = exampleApp({
      previewTemplate: { ...exampleApp().previewTemplate!, services: ["api", "web", "db"] },
    });
    const projects = projectsOf(
      {
        containers: [
          container("banki-pr-5", "api", "running"),
          container("banki-pr-5", "web", "running"),
        ].join("\n"),
        volumes: "",
        networks: "",
      },
      app,
    );

    expect(projects[0]?.services).toEqual({ api: "running", web: "running", db: "missing" });
  });
});

describe("what the agent sets in a Preview's template", () => {
  const at = new Date(AT);
  const running = { api: "running", web: "running" } as const;

  test("for a PR Preview: its pool, host and commit, its images pinned, its labels and the PR pool's limits", () => {
    const target = targetOf(
      APP,
      { pr: 5, sha: SHA, deployedAt: at, digests: { api: API, web: WEB }, services: running },
      at,
    );

    expect(previewVariables(target)).toEqual({
      DOCKOLIN_POOL: "pr",
      DOCKOLIN_KEY: "5",
      DOCKOLIN_HOST: "pr-5.banki.dkomeza.com",
      DOCKOLIN_SHA: SHA,
      DOCKOLIN_DEPLOYED_AT: AT,
      // banki's Previews Newt, at .2 of its Previews subnet.
      DOCKOLIN_PROXY: "172.31.255.194",
    });
    expect(previewInjection(target)).toEqual({
      images: { api: `ghcr.io/dkomeza/banki-api@${API}`, web: `ghcr.io/dkomeza/banki-web@${WEB}` },
      labels: {
        "banki.preview.pr": "5",
        "banki.preview.sha": SHA,
        "banki.preview.deployed-at": AT,
        "banki.preview.api-digest": API,
        "banki.preview.web-digest": WEB,
      },
      resources: { api: { memory: "256m", cpus: "1" }, web: { memory: "128m", cpus: "0.5" } },
    });
  });

  test("for a Slug Preview: the Slug, and the slug pool's lower limits", () => {
    const target = targetOf(
      APP,
      { slug: "blue", sha: undefined, deployedAt: undefined, digests: undefined, services: {} },
      at,
    );

    expect(previewVariables(target)).toMatchObject({
      DOCKOLIN_POOL: "slug",
      DOCKOLIN_KEY: "blue",
      DOCKOLIN_HOST: "blue.banki.dkomeza.com",
      DOCKOLIN_SHA: "unknown",
    });
    const injection = previewInjection(target);
    expect(injection.labels).toMatchObject({ "banki.preview.slug": "blue" });
    expect(injection.resources).toEqual({
      api: { memory: "128m", cpus: "0.5" },
      web: { memory: "48m", cpus: "0.25" },
    });
    // Unknown images: a digest no image has, so `down --rmi all` skips them.
    expect(injection.images.api).toBe(`ghcr.io/dkomeza/banki-api@sha256:${"0".repeat(64)}`);
  });
});

describe("a lifecycle phase's command", () => {
  // What the secret reads as: a made-up value, which must reach stdin only.
  const piped = "stdin-only-value";
  const secrets: Record<string, string> = {
    BANKI_PREVIEW_EMAIL: "preview@banki.dkomeza.com",
    BANKI_PREVIEW_PASSWORD: piped,
  };
  const read = (name: string) => {
    const value = secrets[name];
    if (value === undefined) return Promise.reject(new Error(`no ${name}`));
    return Promise.resolve(value);
  };

  test("runs in a one-off container of its service, a secret in stdin going nowhere else", async () => {
    const [setup] = APP.config.previews?.firstBoot ?? [];
    const invocation = await commandInvocation(setup!, read, "banki-pr-5-firstboot-1-0");

    expect(invocation).toEqual({
      container: "banki-pr-5-firstboot-1-0",
      args: [
        "run",
        "--rm",
        "-T",
        "--name",
        "banki-pr-5-firstboot-1-0",
        "api",
        "bun",
        "run",
        "banki",
        "setup",
        "--email",
        "preview@banki.dkomeza.com",
        "--password-stdin",
      ],
      stdin: `${piped}\n`,
    });
    expect(invocation.args.join(" ")).not.toContain(piped);
  });

  test("hands an env secret to Compose's environment, naming it alone in argv", async () => {
    const value = "env-only-value";
    const invocation = await commandInvocation(
      {
        name: "migrate",
        service: "api",
        command: ["bun", "run", "migrate"],
        stdin: undefined,
        env: { DATABASE_URL: { secret: "DB_URL" } },
      },
      (name) => (name === "DB_URL" ? Promise.resolve(value) : Promise.reject(new Error(name))),
      "banki-pr-5-beforestart-1-0",
    );

    expect(invocation).toEqual({
      container: "banki-pr-5-beforestart-1-0",
      args: [
        "run",
        "--rm",
        "-T",
        "--name",
        "banki-pr-5-beforestart-1-0",
        "-e",
        "DATABASE_URL",
        "api",
        "bun",
        "run",
        "migrate",
      ],
      stdin: undefined,
      env: { DATABASE_URL: value },
    });
    expect(invocation.args.join(" ")).not.toContain(value);
  });

  test("with no stdin, gets none", async () => {
    const seed = APP.config.previews?.firstBoot[1];
    expect(await commandInvocation(seed!, read, "banki-pr-5-firstboot-2-0")).toEqual({
      container: "banki-pr-5-firstboot-2-0",
      args: [
        "run",
        "--rm",
        "-T",
        "--name",
        "banki-pr-5-firstboot-2-0",
        "api",
        "bun",
        "run",
        "banki",
        "seed",
      ],
      stdin: undefined,
    });
  });

  test("runs in a container named by its project, phase, place and the deploy's start, as Docker takes names", () => {
    const at = new Date("2026-10-20T12:00:00Z");
    const names = [
      oneOffName("banki-pr-5", "beforeStart", 0, at),
      oneOffName("banki-slug-blue", "firstBoot", 1, at),
      oneOffName("banki-edge", "afterHealthy", 0, at),
      oneOffName("banki-edge", "afterHealthy", 0, new Date(at.getTime() + 1)),
    ];

    expect(names).toEqual([
      `banki-pr-5-beforestart-1-${at.getTime()}`,
      `banki-slug-blue-firstboot-2-${at.getTime()}`,
      `banki-edge-afterhealthy-1-${at.getTime()}`,
      `banki-edge-afterhealthy-1-${at.getTime() + 1}`,
    ]);
    for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/);
  });
});
