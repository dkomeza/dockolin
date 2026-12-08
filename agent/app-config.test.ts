import { describe, expect, test } from "bun:test";
import {
  AppConfigError,
  appNameOf,
  checkDeployConfig,
  DEFAULT_TEMPLATES,
  domainsOverlap,
  parseDeployConfig,
  secretNames,
} from "./app-config";
import { exampleFile } from "./test-app";

// An app's deploy config is written by the app's own developers. A wrong one
// stops only its app, with a message that says where and why, never a guess.
// The app's name comes from it, or from the app's repo (BAN-119).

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

/** A lifecycle phase of one command, named `name`, with a secret in its argv and its stdin. */
const phaseCommand = (name: string) => [
  { name, service: "web", command: ["x", { secret: "TOKEN" }], stdin: { secret: "PASSWORD" } },
];

/** A config whose one firstBoot command names `secret` in its argv. */
const withSecret = (secret: string) => ({
  ...minimal(),
  previews: {
    ...minimal().previews,
    firstBoot: [{ service: "web", command: ["x", { secret }], stdin: { secret: "PASSWORD" } }],
  },
});

/** A config whose one firstBoot command has `env` as its env. */
const withEnv = (env: unknown) => ({
  ...minimal(),
  previews: { ...minimal().previews, firstBoot: [{ service: "web", command: ["x"], env }] },
});

const refusal = (value: unknown) => {
  try {
    checkDeployConfig(value);
  } catch (error) {
    if (error instanceof AppConfigError) return error.message;
    throw error;
  }
  return "accepted";
};

describe("an app's name", () => {
  test("is its config's name when it has one", () => {
    const config = checkDeployConfig({ ...minimal(), name: "pop" });

    expect(config.name).toBe("pop");
    expect(appNameOf(config, "dkomeza/something-else")).toBe("pop");
  });

  test("is its repo's name, lowercased, when its config has none", () => {
    const config = checkDeployConfig(minimal());

    expect(config.name).toBeUndefined();
    expect(appNameOf(config, "dkomeza/banki")).toBe("banki");
    expect(appNameOf(config, "dkomeza/Pop")).toBe("pop");
  });

  test("is never dockolin, the agent's own project's name, from its config or its repo", () => {
    expect(refusal({ ...minimal(), name: "dockolin" })).toBe(
      "name: dockolin is the agent's own name, which its Compose project and its volume dockolin-src start with: an app must take another",
    );
    for (const repo of ["dkomeza/dockolin", "someone/Dockolin"]) {
      expect(() => appNameOf(checkDeployConfig(minimal()), repo)).toThrow(
        "the repo's name \"dockolin\" is the agent's own name, which its Compose project and its volume dockolin-src start with: set another name in .dockolin/deploy.yaml",
      );
    }
    expect(appNameOf(checkDeployConfig({ ...minimal(), name: "pop" }), "dkomeza/dockolin")).toBe(
      "pop",
    );
  });

  for (const repo of [
    "dkomeza/my-app",
    "dkomeza/my.app",
    "dkomeza/1app",
    `dkomeza/${"a".repeat(31)}`,
  ]) {
    test(`refuses the repo ${repo}'s name, which isn't one, and says to set name`, () => {
      expect(() => appNameOf(checkDeployConfig(minimal()), repo)).toThrow(AppConfigError);
      expect(() => appNameOf(checkDeployConfig(minimal()), repo)).toThrow(
        "set name in .dockolin/deploy.yaml",
      );
    });
  }

  for (const name of ["Pop", "my-app", "my.app", "1app", "a".repeat(31), ""]) {
    test(`refuses name: ${JSON.stringify(name)}`, () => {
      expect(refusal({ ...minimal(), name })).toContain("name:");
    });
  }

  test("takes 30 characters, from a letter", () => {
    expect(checkDeployConfig({ ...minimal(), name: `a${"1".repeat(29)}` }).name).toHaveLength(30);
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
    expect(config.route).toEqual({ service: "web", port: 8080, health: "/api/health" });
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
    expect(config.previews?.firstBoot.map((command) => command.name)).toEqual(["setup", "seed"]);
    expect(config.previews?.firstBoot[0]?.stdin).toEqual({ secret: "BANKI_PREVIEW_PASSWORD" });
    expect(config.previews?.beforeStart.map((command) => command.command)).toEqual([
      ["bun", "run", "banki", "migrate"],
    ]);
    expect(config.longLived?.snapshot).toEqual({
      strategy: "sqlite",
      database: "banki.db",
      user: "1000:1000",
    });
    expect(
      config.longLived?.environments.map((environment) => [
        environment.name,
        environment.resettable,
        environment.beforeStart.map((command) => command.name),
        environment.firstBoot.length,
      ]),
    ).toEqual([
      ["edge", true, ["migrate"], 2],
      ["production", false, ["migrate"], 0],
    ]);
    expect(config.longLived?.environments[1]?.variables).toEqual({ RELEASE: "true" });
  });

  test("a minimal one is accepted, its defaults filled in", () => {
    const config = checkDeployConfig(minimal());

    expect(config.previews).toEqual({
      template: DEFAULT_TEMPLATES.preview,
      firstBoot: [],
      beforeStart: [],
      afterHealthy: [],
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

  test("takes route.health, Pangolin's health check path, only as a path from /", () => {
    const route = (health: unknown) => ({
      ...minimal(),
      route: { service: "web", port: 3000, health },
    });

    expect(checkDeployConfig(minimal()).route.health).toBeUndefined();
    expect(checkDeployConfig(route("/api/health?full=1")).route.health).toBe("/api/health?full=1");
    for (const bad of ["api/health", "/api health", "", 200]) {
      expect(refusal(route(bad))).toContain("route.health");
    }
  });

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

  test("takes a GitHub Actions secret's name", () => {
    for (const name of ["PREVIEW_EMAIL", "_X", "A1", "BANKI_EDGE_PASSWORD"]) {
      expect(refusal(withSecret(name))).toBe("accepted");
    }
  });

  test("refuses a secret's file name from before, saying to use the GitHub secret's name", () => {
    expect(refusal(withSecret("preview-email"))).toBe(
      "previews.firstBoot[0].command[1].secret: \"preview-email\" isn't a GitHub Actions secret's name: use the name of the app repo's secret, uppercase letters, digits and _, not from a digit",
    );
  });

  test("refuses a name GitHub wouldn't take for a secret, or keeps for its own", () => {
    for (const name of ["../github-app-key", "1PASSWORD", "PREVIEW-EMAIL", "Preview_Email", ""]) {
      expect(refusal(withSecret(name))).toContain("previews.firstBoot[0].command[1].secret");
    }
    for (const name of ["GITHUB_TOKEN", "GITHUB_X"]) {
      expect(refusal(withSecret(name))).toBe(
        `previews.firstBoot[0].command[1].secret: ${name} starts with GITHUB_, which GitHub keeps for its own`,
      );
    }
  });

  test("takes a command's env, each variable a secret", () => {
    const config = checkDeployConfig({
      ...minimal(),
      previews: {
        ...minimal().previews,
        firstBoot: [
          {
            service: "web",
            command: ["x"],
            env: { DATABASE_URL: { secret: "DB_URL" }, API_KEY: { secret: "KEY" } },
          },
        ],
      },
    });
    expect(config.previews?.firstBoot[0]?.env).toEqual({
      DATABASE_URL: { secret: "DB_URL" },
      API_KEY: { secret: "KEY" },
    });
  });

  test("refuses an env variable that isn't a secret, or that would steer Compose or Docker", () => {
    expect(refusal(withEnv({ TOKEN: "plain" }))).toBe(
      "previews.firstBoot[0].env.TOKEN: expected a mapping",
    );
    expect(refusal(withEnv({ TOKEN: { secret: "GITHUB_TOKEN" } }))).toBe(
      "previews.firstBoot[0].env.TOKEN.secret: GITHUB_TOKEN starts with GITHUB_, which GitHub keeps for its own",
    );
    for (const name of [
      "DOCKER_HOST",
      "COMPOSE_FILE",
      "PATH",
      "HOME",
      "DOCKOLIN_X",
      "lower",
      "1X",
    ]) {
      expect(refusal(withEnv({ [name]: { secret: "S" } }))).toStartWith(
        `previews.firstBoot[0].env.${name}: a variable is uppercase letters`,
      );
    }
    expect(refusal(withEnv(["TOKEN"]))).toBe("previews.firstBoot[0].env: expected a mapping");
  });

  test("lists every secret its commands name, once each, sorted", () => {
    const phases = {
      firstBoot: [{ service: "web", command: ["x", { secret: "B" }], stdin: { secret: "A" } }],
      afterHealthy: [
        { service: "web", command: ["x"], stdin: { secret: "C" }, env: { D_URL: { secret: "D" } } },
      ],
    };
    const config = checkDeployConfig({
      ...longLived({ beforeStart: phases.firstBoot }),
      previews: { ...minimal().previews, ...phases },
    });
    expect(secretNames(config)).toEqual(["A", "B", "C", "D"]);
    expect(secretNames(checkDeployConfig(minimal()))).toEqual([]);
  });

  test("lists banki's four secrets", () => {
    expect(secretNames(parseDeployConfig(exampleFile(".dockolin/deploy.yaml")))).toEqual([
      "BANKI_EDGE_EMAIL",
      "BANKI_EDGE_PASSWORD",
      "BANKI_PREVIEW_EMAIL",
      "BANKI_PREVIEW_PASSWORD",
    ]);
  });

  test("takes each lifecycle phase under previews and under each long-lived environment", () => {
    const phases = {
      firstBoot: phaseCommand("seed"),
      beforeStart: phaseCommand("migrate"),
      afterHealthy: phaseCommand("warm"),
    };
    const config = checkDeployConfig({
      ...longLived(phases),
      previews: { ...minimal().previews, ...phases },
    });
    for (const found of [config.previews, config.longLived?.environments[0]]) {
      expect(found?.firstBoot.map((each) => each.name)).toEqual(["seed"]);
      expect(found?.beforeStart.map((each) => each.name)).toEqual(["migrate"]);
      expect(found?.afterHealthy.map((each) => each.name)).toEqual(["warm"]);
      expect(found?.afterHealthy[0]).toEqual({
        name: "warm",
        service: "web",
        command: ["x", { secret: "TOKEN" }],
        stdin: { secret: "PASSWORD" },
        env: {},
      });
    }
  });

  test("names an unnamed command by its phase and place, for its failure's description", () => {
    const unnamed = [
      { service: "web", command: ["x"] },
      { service: "web", command: ["y"] },
    ];
    const previews = checkDeployConfig({
      ...minimal(),
      previews: {
        ...minimal().previews,
        firstBoot: unnamed,
        beforeStart: unnamed,
        afterHealthy: unnamed,
      },
    }).previews;
    expect(previews?.firstBoot.map((command) => command.name)).toEqual([
      "firstBoot 1",
      "firstBoot 2",
    ]);
    expect(previews?.beforeStart.map((command) => command.name)).toEqual([
      "beforeStart 1",
      "beforeStart 2",
    ]);
    expect(previews?.afterHealthy.map((command) => command.name)).toEqual([
      "afterHealthy 1",
      "afterHealthy 2",
    ]);
  });

  test("refuses seed anywhere, naming the key that took its place", () => {
    const seed = [{ service: "web", command: ["x"] }];
    expect(refusal({ ...minimal(), previews: { ...minimal().previews, seed } })).toBe(
      "previews.seed: seed is now firstBoot",
    );
    expect(refusal(longLived({ seed }))).toBe(
      "longLived.environments[0].seed: seed is now firstBoot",
    );
  });

  test("takes commands shared between environments through a YAML anchor", () => {
    const config = parseDeployConfig(`
domain: app.example.com
services:
  web: { image: ghcr.io/someone/app-web }
route: { service: web, port: 3000 }
health: { service: web, command: [wget, -qO-, http://localhost:3000/health] }
previews:
  beforeStart: &migrate
    - name: migrate
      service: web
      command: [app, migrate]
  pr: { environment: preview, cap: 3, idleDays: 2 }
longLived:
  snapshot: { strategy: sqlite, database: app.db }
  environments:
    - name: edge
      host: edge.app.example.com
      beforeStart: *migrate
`);
    const migrate = [
      { name: "migrate", service: "web", command: ["app", "migrate"], stdin: undefined, env: {} },
    ];
    expect(config.previews?.beforeStart).toEqual(migrate);
    expect(config.longLived?.environments[0]?.beforeStart).toEqual(migrate);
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

  test("refuses newts, whose project <app>-newts is the app's Newts'", () => {
    expect(refusal(longLived({ name: "newts" }))).toContain("the project of the app's Newts");
    expect(refusal(longLived({ name: "newts-2" }))).toBe("accepted");
  });

  test("refuses a Reset with no firstBoot to run after it: a beforeStart alone doesn't count", () => {
    const beforeStart = [{ service: "web", command: ["migrate"] }];
    expect(refusal(longLived({ resettable: true }))).toContain("needs a firstBoot");
    expect(refusal(longLived({ resettable: true, beforeStart }))).toContain("needs a firstBoot");
    expect(
      refusal(longLived({ resettable: true, firstBoot: [{ service: "web", command: ["seed"] }] })),
    ).toBe("accepted");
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
