import { describe, expect, test } from "bun:test";
import {
  AppConfigError,
  checkDeployConfig,
  DEFAULT_TEMPLATES,
  domainsOverlap,
  parseAppList,
  parseDeployConfig,
} from "./app-config";
import { exampleFile } from "./test-app";

// An app's deploy config is written by the app's own developers, and the
// server's list of apps by whoever runs the server. Either one wrong stops
// only what it describes, with a message that says where and why, never a
// guess.

/** A small config that is valid; each test changes one thing. */
const minimal = () => ({
  domain: "app.example.com",
  services: { web: { image: "ghcr.io/someone/app-web" } },
  route: { service: "web", port: 3000 },
  health: { service: "web", command: ["wget", "-qO-", "http://localhost:3000/health"] },
  previews: {
    pr: { environment: "preview", cap: 3, idleDays: 2 },
  },
});

const withResources = (resources: unknown) => ({
  ...minimal(),
  previews: { pr: { ...minimal().previews.pr, resources } },
});

const longLived = (
  environment: Record<string, unknown>,
  snapshot: Record<string, unknown> = {},
) => ({
  ...minimal(),
  longLived: {
    snapshot: { strategy: "sqlite", database: "app.db", ...snapshot },
    environments: [{ name: "edge", host: "edge.app.example.com", ...environment }],
  },
});

const postgres = (snapshot: Record<string, unknown> = {}) =>
  longLived({}, { strategy: "postgres", service: "db", database: "app", ...snapshot });

const refusal = (value: unknown) => {
  try {
    checkDeployConfig(value);
  } catch (error) {
    if (error instanceof AppConfigError) return error.message;
    throw error;
  }
  return "accepted";
};

describe("the server's list of apps", () => {
  test("is one app per line: its name, its repo and its secrets directory, with comments", () => {
    expect(
      parseAppList(`# name repo secrets networks
banki dkomeza/banki /run/secrets/apps/banki banki-previews,banki-long-lived

pop   dkomeza/Pop   /run/secrets/apps/pop/   # no external network
`),
    ).toEqual([
      {
        name: "banki",
        repo: "dkomeza/banki",
        secretsDir: "/run/secrets/apps/banki",
        networks: ["banki-previews", "banki-long-lived"],
      },
      { name: "pop", repo: "dkomeza/Pop", secretsDir: "/run/secrets/apps/pop", networks: [] },
    ]);
  });

  for (const [line, why] of [
    ["banki dkomeza/banki", "expected"],
    ["Banki dkomeza/banki /s", "isn't lowercase"],
    ["my-app dkomeza/banki /s", "isn't lowercase letters and digits"],
    ["my.app dkomeza/banki /s", "isn't lowercase letters and digits"],
    ["banki banki /s", "isn't an owner/name repo"],
    ["banki dkomeza/banki secrets", "isn't absolute"],
    ["banki dkomeza/banki /s a,,b", "isn't a network's name"],
    ["banki dkomeza/banki /s a b", "expected"],
  ]) {
    test(`refuses ${JSON.stringify(line)}`, () => {
      expect(() => parseAppList(line ?? "")).toThrow(why);
    });
  }

  test("refuses a name or a repo listed twice", () => {
    expect(() => parseAppList("a o/a /s\na o/b /s")).toThrow("is taken");
    expect(() => parseAppList("a o/a /s\nb O/A /s")).toThrow("listed twice");
  });
});

describe("the deploy config", () => {
  test("banki's worked example parses, with every pool and installation", () => {
    const config = parseDeployConfig(exampleFile(".dockolin/deploy.yaml"));

    expect(config.domain).toBe("banki.dkomeza.com");
    expect(config.services).toEqual({
      api: { image: "ghcr.io/dkomeza/banki-api" },
      web: { image: "ghcr.io/dkomeza/banki-web" },
    });
    expect(config.route).toEqual({ service: "web", port: 8080 });
    expect(config.health.commit).toBe("commit");
    expect(config.previews?.pr).toEqual({
      environment: "preview",
      cap: 5,
      idleDays: 7,
      resources: { api: { memory: "256m", cpus: "1" }, web: { memory: "128m", cpus: "0.5" } },
    });
    expect(config.previews?.slug).toMatchObject({
      environment: "slug-preview",
      cap: 9,
      reserved: ["runner"],
    });
    expect(config.previews?.seed.map((command) => command.name)).toEqual(["setup", "seed"]);
    expect(config.previews?.seed[0]?.stdin).toEqual({ secret: "preview-password" });
    expect(config.longLived?.snapshot).toEqual({
      strategy: "sqlite",
      database: "banki.db",
      user: "1000:1000",
    });
    expect(
      config.longLived?.environments.map((environment) => [
        environment.name,
        environment.resettable,
        environment.seed.length,
      ]),
    ).toEqual([
      ["edge", true, 2],
      ["production", false, 0],
    ]);
    expect(config.longLived?.environments[1]?.variables).toEqual({ RELEASE: "true" });
  });

  test("a minimal one is accepted, its defaults filled in", () => {
    const config = checkDeployConfig(minimal());

    expect(config.previews).toEqual({
      template: DEFAULT_TEMPLATES.preview,
      seed: [],
      pr: { environment: "preview", cap: 3, idleDays: 2, resources: {} },
      slug: undefined,
    });
    expect(config.longLived).toBeUndefined();
    expect(config.health.commit).toBeUndefined();
  });

  test("an unknown key anywhere is refused, so a typo fails loudly", () => {
    expect(refusal({ ...minimal(), domian: "x" })).toContain("unknown key domian");
    expect(
      refusal({ ...minimal(), previews: { pr: { ...minimal().previews.pr, idledays: 2 } } }),
    ).toContain("previews.pr: unknown key idledays");
  });

  test("needs something to deploy", () => {
    const { previews: _, ...none } = minimal();
    expect(refusal(none)).toContain("nothing to deploy");
    expect(refusal({ ...minimal(), previews: {} })).toContain("expected pr, slug or both");
  });

  for (const domain of ["App.example.com", "example", "app.example.com.", "-a.example.com", ""]) {
    test(`refuses the domain ${JSON.stringify(domain)}`, () => {
      expect(refusal({ ...minimal(), domain })).toContain("domain");
    });
  }

  for (const image of [
    "docker.io/someone/app",
    "ghcr.io/someone/app:latest",
    "ghcr.io/someone/app@sha256:1",
    "app",
  ]) {
    test(`refuses the image ${image}: only an untagged image on GHCR`, () => {
      expect(refusal({ ...minimal(), services: { web: { image } } })).toContain(
        "services.web.image",
      );
    });
  }

  test("refuses a route or health check without a port or command", () => {
    expect(refusal({ ...minimal(), route: { service: "web", port: 0 } })).toContain("route.port");
    expect(refusal({ ...minimal(), route: { service: "web", port: 70000 } })).toContain(
      "route.port",
    );
    expect(refusal({ ...minimal(), health: { service: "web", command: [] } })).toContain(
      "health.command",
    );
    expect(refusal({ ...minimal(), health: { service: "web", command: "wget x" } })).toContain(
      "health.command",
    );
  });

  for (const cap of [0, -1, 2.5, "5"]) {
    test(`refuses a cap of ${JSON.stringify(cap)}`, () => {
      expect(
        refusal({ ...minimal(), previews: { pr: { ...minimal().previews.pr, cap } } }),
      ).toContain("previews.pr.cap");
    });
  }

  test("takes decimal idle days, so 0.01 is about 15 minutes, but nothing that isn't positive", () => {
    const config = checkDeployConfig({
      ...minimal(),
      previews: { pr: { ...minimal().previews.pr, idleDays: 0.01 } },
    });
    expect(config.previews?.pr?.idleDays).toBe(0.01);
    for (const idleDays of [0, -7, "7"]) {
      expect(
        refusal({ ...minimal(), previews: { pr: { ...minimal().previews.pr, idleDays } } }),
      ).toContain("idleDays");
    }
  });

  test("reads memory in m or g and CPUs as numbers or strings", () => {
    const config = checkDeployConfig(withResources({ web: { memory: "1g", cpus: 0.25 } }));
    expect(config.previews?.pr?.resources).toEqual({ web: { memory: "1g", cpus: "0.25" } });
  });

  for (const memory of ["0m", "5m", "128", "128M", "128mb", "1.5g", "-128m", "lots"]) {
    test(`refuses a memory limit of ${memory}`, () => {
      expect(refusal(withResources({ web: { memory, cpus: 1 } }))).toContain(
        "resources.web.memory",
      );
    });
  }

  for (const cpus of [0, -1, "half", "1e2", "Infinity", "1."]) {
    test(`refuses ${JSON.stringify(cpus)} CPUs`, () => {
      expect(refusal(withResources({ web: { memory: "64m", cpus } }))).toContain(
        "resources.web.cpus",
      );
    });
  }

  test("refuses limits for a service it doesn't build", () => {
    expect(refusal(withResources({ db: { memory: "64m", cpus: 1 } }))).toContain(
      "db isn't one of the services",
    );
  });

  test("refuses a seed whose secret is a path, so it names only its app's own files", () => {
    const seed = [{ service: "web", command: ["x"], stdin: { secret: "../github-app-key" } }];
    expect(refusal({ ...minimal(), previews: { ...minimal().previews, seed } })).toContain(
      "previews.seed[0].stdin.secret",
    );
  });

  test("names an unnamed seed command by its place, for its failure's description", () => {
    const seed = [{ service: "web", command: ["x"] }];
    expect(
      checkDeployConfig({ ...minimal(), previews: { ...minimal().previews, seed } }).previews
        ?.seed[0]?.name,
    ).toBe("seed 1");
  });

  test("refuses a template path that leaves the repo", () => {
    for (const template of ["/etc/compose.yaml", "../x.yaml", "a/./b.yaml", "a//b.yaml"]) {
      expect(refusal({ ...minimal(), previews: { ...minimal().previews, template } })).toContain(
        "isn't a plain path",
      );
    }
  });

  test("refuses one environment used by two pools", () => {
    expect(
      refusal({
        ...minimal(),
        previews: { ...minimal().previews, slug: { environment: "preview", cap: 2 } },
      }),
    ).toContain("the environment preview is used twice");
  });

  test("reads a long-lived installation, at the domain or one name under it", () => {
    expect(refusal(longLived({}))).toBe("accepted");
    expect(refusal(longLived({ host: "app.example.com" }))).toBe("accepted");
    expect(refusal(longLived({ host: "a.b.app.example.com" }))).toContain("nor one name under it");
    expect(refusal(longLived({ host: "edge.other.com" }))).toContain("nor one name under it");
    expect(refusal(longLived({ host: "pr-5.app.example.com" }))).toContain("PR Preview's host");
  });

  test("refuses a long-lived name that would pass for a Preview's project, or a Docker name", () => {
    for (const name of ["pr-5", "slug-blue", "Edge", "edge_1", "e"]) {
      expect(refusal(longLived({ name }))).toContain(".name");
    }
  });

  test("refuses a Reset with nothing to seed after it", () => {
    expect(refusal(longLived({ resettable: true }))).toContain("needs a seed");
  });

  test("refuses a variable that would stand in for one of the agent's", () => {
    for (const name of [
      "DOCKOLIN_HOST",
      "COMPOSE_ENV_FILES",
      "COMPOSE_PROFILES",
      "DOCKER_HOST",
      "DOCKER_CONFIG",
      "PATH",
      "HOME",
    ]) {
      expect(refusal(longLived({ variables: { [name]: "x" } }))).toContain("none of the agent's");
    }
    expect(refusal(longLived({ variables: { release: "x" } }))).toContain("uppercase");
    expect(
      checkDeployConfig(longLived({ variables: { RELEASE: true } })).longLived?.environments[0]
        ?.variables,
    ).toEqual({ RELEASE: "true" });
  });

  test("takes only the snapshot strategies the agent has", () => {
    expect(refusal(longLived({}, { strategy: "mysql" }))).toContain(
      "isn't a strategy the agent has: sqlite, postgres",
    );
    expect(refusal(longLived({}, { database: "../app.db" }))).toContain("database");
    expect(refusal(longLived({}, { user: "root" }))).toContain("uid:gid");
    expect(refusal(longLived({}, { service: "db" }))).toContain("unknown key service");
  });

  test("takes postgres, with its service and database, connecting as postgres by default", () => {
    expect(checkDeployConfig(postgres()).longLived?.snapshot).toEqual({
      strategy: "postgres",
      service: "db",
      database: "app",
      role: "postgres",
      user: "999:999",
    });
    expect(
      checkDeployConfig(postgres({ role: "app", user: "70:70" })).longLived?.snapshot,
    ).toMatchObject({ role: "app", user: "70:70" });
  });

  test("refuses a postgres strategy whose database is a built service, or whose names need quoting", () => {
    expect(refusal(postgres({ service: "web" }))).toContain("web is a built service");
    expect(refusal(postgres({ service: undefined }))).toContain("service: expected a service name");
    expect(refusal(postgres({ database: "app.db" }))).toContain("a Postgres database name");
    expect(refusal(postgres({ database: "App" }))).toContain("a Postgres database name");
    expect(refusal(postgres({ role: "app; drop" }))).toContain("a Postgres role name");
    expect(refusal(postgres({ path: "/var/lib" }))).toContain("unknown key path");
  });

  test("that isn't YAML is refused", () => {
    expect(() => parseDeployConfig("domain: [")).toThrow("isn't YAML");
  });
});

describe("two apps' domains", () => {
  test("overlap when they are the same, or one is under the other", () => {
    expect(domainsOverlap("banki.dkomeza.com", "banki.dkomeza.com")).toBe(true);
    expect(domainsOverlap("dkomeza.com", "banki.dkomeza.com")).toBe(true);
    expect(domainsOverlap("banki.dkomeza.com", "dkomeza.com")).toBe(true);
    expect(domainsOverlap("banki.dkomeza.com", "pop.dkomeza.com")).toBe(false);
    expect(domainsOverlap("ki.dkomeza.com", "banki.dkomeza.com")).toBe(false);
  });
});
