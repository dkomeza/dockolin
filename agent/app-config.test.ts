import { describe, expect, test } from "bun:test";
import {
  AppConfigError,
  assignableRange,
  checkDeployConfig,
  DEFAULT_TEMPLATES,
  domainsOverlap,
  newtAddress,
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

/** A lifecycle phase of one command, named `name`, with a secret in its argv and its stdin. */
const phaseCommand = (name: string) => [
  { name, service: "web", command: ["x", { secret: "token" }], stdin: { secret: "password" } },
];

const refusal = (value: unknown) => {
  try {
    checkDeployConfig(value);
  } catch (error) {
    if (error instanceof AppConfigError) return error.message;
    throw error;
  }
  return "accepted";
};

/** A line of the server's list of apps. */
const appLine = (...fields: [string, string, string, string, string]) => fields.join(" ");

describe("the server's list of apps", () => {
  const BANKI = "banki dkomeza/banki banki-previews 172.31.255.0/24 172.31.254.0/24";
  const POP = "pop dkomeza/Pop pop-previews 10.20.1.0/24 10.20.2.0/24";

  test("is one app per line: its name, repo, Previews site and two subnets, with comments", () => {
    expect(
      parseAppList(`# name repo site previews long-lived
${BANKI}

pop   dkomeza/Pop   pop-previews   10.20.1.0/24   10.20.2.0/24   # a second app
`),
    ).toEqual([
      {
        name: "banki",
        repo: "dkomeza/banki",
        previewsSite: "banki-previews",
        subnets: { previews: "172.31.255.0/24", longLived: "172.31.254.0/24" },
        secretsDir: "/run/secrets/app-secrets/banki",
      },
      {
        name: "pop",
        repo: "dkomeza/Pop",
        previewsSite: "pop-previews",
        subnets: { previews: "10.20.1.0/24", longLived: "10.20.2.0/24" },
        secretsDir: "/run/secrets/app-secrets/pop",
      },
    ]);
  });

  test("gives each app a secrets directory of its own, named after it, so no two share one", () => {
    expect(
      parseAppList(`${BANKI}\n${POP}`, "/s/app-secrets/").map((app) => app.secretsDir),
    ).toEqual(["/s/app-secrets/banki", "/s/app-secrets/pop"]);
  });

  test("says how to fix a line from before each app had its own secrets and networks", () => {
    expect(() =>
      parseAppList("banki dkomeza/banki /run/secrets/apps/banki banki-previews,banki-long-lived"),
    ).toThrow("aren't listed any more, since each app has its own");
  });

  for (const [line, why] of [
    ["banki dkomeza/banki", "expected"],
    ["Banki dkomeza/banki s 10.0.1.0/24 10.0.2.0/24", "isn't lowercase"],
    ["my-app dkomeza/banki s 10.0.1.0/24 10.0.2.0/24", "isn't lowercase letters and digits"],
    ["my.app dkomeza/banki s 10.0.1.0/24 10.0.2.0/24", "isn't lowercase letters and digits"],
    ["banki banki s 10.0.1.0/24 10.0.2.0/24", "isn't an owner/name repo"],
    ["banki dkomeza/banki -s 10.0.1.0/24 10.0.2.0/24", "isn't a Pangolin site's niceId"],
    ["banki dkomeza/banki s 10.0.1.0/16 10.0.2.0/24", "isn't a private /24"],
    ["banki dkomeza/banki s 10.0.1.5/24 10.0.2.0/24", "isn't a private /24"],
    ["banki dkomeza/banki s 10.0.1.0/24 10.0.256.0/24", "isn't a private /24"],
    ["banki dkomeza/banki s 10.0.01.0/24 10.0.2.0/24", "isn't a private /24"],
    ["banki dkomeza/banki s 8.8.8.0/24 10.0.2.0/24", "isn't a private /24"],
    ["banki dkomeza/banki s 172.32.0.0/24 10.0.2.0/24", "isn't a private /24"],
    ["banki dkomeza/banki s 10.0.1.0/24 10.0.1.0/24", "two networks can't share"],
    ["banki dkomeza/banki s 10.0.1.0/24 10.0.2.0/24 extra", "expected"],
  ]) {
    test(`refuses ${JSON.stringify(line)}`, () => {
      expect(() => parseAppList(line ?? "")).toThrow(why);
    });
  }

  test("takes a /24 from any private range", () => {
    for (const subnet of ["10.0.0.0/24", "172.16.4.0/24", "172.31.255.0/24", "192.168.7.0/24"]) {
      expect(parseAppList(`a o/a s ${subnet} 10.9.9.0/24`)[0]?.subnets.previews).toBe(subnet);
    }
  });

  test("refuses a name, repo, Previews site or subnet listed twice", () => {
    const first = appLine("a", "o/a", "a-site", "10.0.1.0/24", "10.0.2.0/24");
    expect(() =>
      parseAppList(`${first}\n${appLine("a", "o/b", "b-site", "10.0.3.0/24", "10.0.4.0/24")}`),
    ).toThrow("is taken");
    expect(() =>
      parseAppList(`${first}\n${appLine("b", "O/A", "b-site", "10.0.3.0/24", "10.0.4.0/24")}`),
    ).toThrow("listed twice");
    expect(() =>
      parseAppList(`${first}\n${appLine("b", "o/b", "a-site", "10.0.3.0/24", "10.0.4.0/24")}`),
    ).toThrow("the Pangolin site a-site is a's");
    expect(() =>
      parseAppList(`${first}\n${appLine("b", "o/b", "b-site", "10.0.3.0/24", "10.0.1.0/24")}`),
    ).toThrow("the subnet 10.0.1.0/24 is a's");
    expect(() =>
      parseAppList(`${first}\n${appLine("b", "o/b", "b-site", "10.0.2.0/24", "10.0.3.0/24")}`),
    ).toThrow("the subnet 10.0.2.0/24 is a's");
  });

  test("puts each app's Newt at .2 of its subnet, outside the upper half Docker hands out", () => {
    expect(newtAddress("172.31.255.0/24")).toBe("172.31.255.2");
    expect(assignableRange("172.31.255.0/24")).toBe("172.31.255.128/25");
    expect(newtAddress("10.0.0.0/24")).toBe("10.0.0.2");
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
    expect(config.previews?.firstBoot.map((command) => command.name)).toEqual(["setup", "seed"]);
    expect(config.previews?.firstBoot[0]?.stdin).toEqual({ secret: "preview-password" });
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

  test("refuses a command whose secret is a path, so it names only its app's own files", () => {
    const firstBoot = [{ service: "web", command: ["x"], stdin: { secret: "../github-app-key" } }];
    expect(refusal({ ...minimal(), previews: { ...minimal().previews, firstBoot } })).toContain(
      "previews.firstBoot[0].stdin.secret",
    );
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
        command: ["x", { secret: "token" }],
        stdin: { secret: "password" },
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
      { name: "migrate", service: "web", command: ["app", "migrate"], stdin: undefined },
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
