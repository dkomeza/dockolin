import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { AppConfigError } from "./app-config";
import {
  checkHardening,
  checkTemplateSource,
  inject,
  postgresServiceMount,
  render,
  servicesJoining,
  type Template,
  writeRendered,
} from "./template";

// An app's templates come from its repo, which people other than the
// server's owner can write to, and the agent renders them in its own
// container, which holds the Docker socket and every secret. So a template
// is refused before rendering when it would make Compose read a file there,
// and after rendering when it breaks the hardening every app's containers
// keep. These tests try each way out.

const hasDocker = Bun.which("docker") !== null;
setDefaultTimeout(30_000);

/** A service that keeps every rule; each test breaks one. */
const HARDENED = `
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    tmpfs: [/tmp]`;

const template = (services: string, rest = "") => `services:\n${services}\n${rest}`;
const api = (extra = "") => `  api:${HARDENED}${extra}`;

const check = (text: string, kind: "preview" | "long-lived" = "preview") =>
  checkTemplateSource(text, ".dockolin/preview.compose.yaml", kind, ["api"], ["api"]);

const refused = (text: string, kind: "preview" | "long-lived" = "preview") => {
  try {
    check(text, kind);
  } catch (error) {
    if (error instanceof AppConfigError) return error.message;
    throw error;
  }
  return "accepted";
};

/** A rendered service that keeps every rule; each test breaks one. */
const service = (overrides: Record<string, unknown> = {}) => ({
  read_only: true,
  cap_drop: ["ALL"],
  security_opt: ["no-new-privileges:true"],
  volumes: [{ type: "volume", source: "data", target: "/data" }],
  ...overrides,
});

/** A template of `text`, as the loader checked it, with the one built service `api`. */
const of = (text: string, networks: string[] = []): Template => ({
  kind: "preview",
  path: "t.yaml",
  text,
  services: ["api"],
  networks,
});

/** What the hardening check says of `service` with `overrides`. */
const hardening = (overrides: Record<string, unknown>) => {
  try {
    checkHardening({ services: { api: service(overrides) } }, "t.yaml");
    return "accepted";
  } catch (error) {
    return error instanceof AppConfigError ? error.message : String(error);
  }
};

/** What the hardening check says of a template joining the external network banki-edge_default. */
const networked = (networks: string[], joins = "banki-previews") => {
  try {
    checkHardening(
      {
        services: { api: service() },
        networks: { mine: { name: joins, external: true }, own: {} },
      },
      "t.yaml",
      networks,
    );
    return "accepted";
  } catch (error) {
    return String(error);
  }
};

describe("before rendering, a template", () => {
  test("is accepted when it keeps to services, networks and volumes", () => {
    expect(
      check(template(api(), "networks:\n  default: { internal: true }\nvolumes:\n  data: {}\n"))
        .services,
    ).toEqual(["api"]);
  });

  for (const [key, value] of [
    ["build", "build: ."],
    ["env_file", "env_file: [/run/secrets/github-app-key]"],
    ["label_file", "label_file: /run/secrets/github-app-key"],
    ["extends", "extends: { file: /etc/passwd, service: x }"],
    ["secrets", "secrets: [key]"],
    ["configs", "configs: [conf]"],
    ["container_name", "container_name: banki-production-api-1"],
    ["volumes_from", "volumes_from: [banki-production-api-1]"],
    ["privileged", "privileged: true"],
    ["cap_add", "cap_add: [SYS_ADMIN]"],
    ["devices", "devices: [/dev/sda]"],
    ["network_mode", "network_mode: host"],
    ["pid", "pid: host"],
    ["ipc", "ipc: host"],
    ["userns_mode", "userns_mode: host"],
    ["ports", "ports: ['8080:8080']"],
  ]) {
    test(`is refused for a service's ${key}`, () => {
      expect(refused(template(api(`\n    ${value}`)))).toContain(`services.api.${key} is refused`);
    });
  }

  test("is refused for a top-level include, secrets, configs or name", () => {
    for (const top of [
      "include: [/etc/x.yaml]",
      "secrets: { key: { file: /run/secrets/github-app-key } }",
      "configs: {}",
      "name: banki-production",
    ]) {
      expect(refused(template(api(), top))).toContain("is refused");
    }
  });

  test("is refused when it sets a built service's image: the agent pins that by digest", () => {
    expect(refused(template(api("\n    image: ghcr.io/someone/else")))).toContain(
      "services.api.image is refused",
    );
  });

  test("needs an image for a service CI doesn't build, such as a database", () => {
    expect(refused(template(`${api()}\n  db:${HARDENED}`))).toContain(
      "services.db isn't one of the built services",
    );
    expect(check(template(`${api()}\n  db:${HARDENED}\n    image: postgres:17`)).services).toEqual([
      "api",
      "db",
    ]);
  });

  test("needs every service the deploy config names", () => {
    expect(
      (() => {
        try {
          checkTemplateSource(template(api()), "t.yaml", "preview", ["api"], ["web"]);
          return "accepted";
        } catch (error) {
          return String(error);
        }
      })(),
    ).toContain("no service web");
  });

  test("is refused for a volume with a name, a driver or external: it could reach another project's data", () => {
    for (const volume of [
      "volumes:\n  data: { name: banki-production-data }",
      "volumes:\n  data: { external: true }",
      "volumes:\n  data: { driver_opts: { type: none, o: bind, device: / } }",
    ]) {
      expect(refused(template(api(), volume))).toContain("volumes.data.");
    }
  });

  test("is refused for a network of its own with another name or driver, but may join an external one", () => {
    expect(refused(template(api(), "networks:\n  default: { name: banki-long-lived }"))).toContain(
      "networks.default.name",
    );
    expect(refused(template(api(), "networks:\n  default: { driver: host }"))).toContain(
      "networks.default.driver",
    );
    expect(
      refused(template(api(), "networks:\n  shared: { external: true, name: banki-previews }")),
    ).toBe("accepted");
  });

  test("of a long-lived installation needs the volume `data`, which the agent makes external", () => {
    expect(refused(template(api()), "long-lived")).toContain("expected a volume named data");
    expect(refused(template(api(), "volumes:\n  data: {}"), "long-lived")).toBe("accepted");
  });

  test("that isn't YAML, or has no services, is refused", () => {
    expect(refused("services: [")).toContain("isn't YAML");
    expect(refused("networks: {}")).toContain("expected services");
  });
});

describe("after rendering, the hardening", () => {
  test("accepts a service that keeps every rule", () => {
    expect(hardening({})).toBe("accepted");
  });

  test("refuses a published port", () => {
    expect(hardening({ ports: [{ target: 8080, published: "8080" }] })).toContain(
      "publishes a port",
    );
  });

  test("refuses a writable root", () => {
    expect(hardening({ read_only: false })).toContain("read_only: true");
    expect(hardening({ read_only: undefined })).toContain("read_only: true");
  });

  test("refuses one without no-new-privileges, or with a confinement turned off", () => {
    expect(hardening({ security_opt: [] })).toContain("no-new-privileges");
    expect(hardening({ security_opt: ["no-new-privileges:true", "seccomp=unconfined"] })).toContain(
      "turns a confinement off",
    );
  });

  test("refuses one that keeps a capability", () => {
    expect(hardening({ cap_drop: ["NET_RAW"] })).toContain("cap_drop: [ALL]");
    expect(hardening({ cap_add: ["NET_ADMIN"] })).toContain("adds capabilities");
  });

  test("refuses any external network but the app's own of the template's kind", () => {
    expect(networked(["banki-previews"])).toBe("accepted");
    // Another app's, its own of the other kind, an installation's, the agent's.
    for (const network of [
      "pop-previews",
      "banki-long-lived",
      "banki-edge_default",
      "banki-preview_default",
    ]) {
      expect(networked(["banki-previews"], network)).toContain(
        `the external network ${network} isn't banki-previews, the only one this template may join`,
      );
    }
    expect(networked([])).toContain("isn't one this template may join");
  });

  test("refuses a service scaled past one container, by deploy.replicas or scale", () => {
    expect(hardening({ deploy: { replicas: 2 } })).toContain(
      "services.api is refused: it runs 2 containers (deploy.replicas): a service runs one",
    );
    expect(hardening({ scale: 3 })).toContain("it runs 3 containers (scale)");
    expect(hardening({ deploy: { replicas: 1 } })).toBe("accepted");
    expect(hardening({ scale: 1 })).toBe("accepted");
  });

  test("refuses any mount but the project's volumes and tmpfs", () => {
    expect(
      hardening({ volumes: [{ type: "bind", source: "/var/run/docker.sock", target: "/s" }] }),
    ).toContain("mounts a bind");
    expect(hardening({ volumes: [{ type: "tmpfs", target: "/tmp" }] })).toBe("accepted");
  });
});

describe("what the agent sets", () => {
  const rendered = {
    name: "banki-pr-5",
    services: {
      api: { read_only: true, labels: { "com.example": "kept", "banki.preview.pr": "99" } },
      db: { image: "postgres:17", mem_limit: "256m", cpus: 1 },
    },
    networks: { default: { internal: true }, shared: { external: true, name: "x" } },
    volumes: { data: {} },
  };
  const injection = {
    images: { api: "ghcr.io/o/app-api@sha256:1" },
    labels: { "banki.preview.pr": "5" },
    resources: { api: { memory: "128m", cpus: "0.5" } },
  };

  test("pins a built service's image, and limits it", () => {
    const { services } = inject(rendered, injection);

    expect(services.api).toMatchObject({
      image: "ghcr.io/o/app-api@sha256:1",
      mem_limit: "128m",
      cpus: 0.5,
    });
    expect(services.db).toMatchObject({ image: "postgres:17", mem_limit: "256m", cpus: 1 });
  });

  test("labels every service, and every network and volume the project makes, its labels winning", () => {
    const injected = inject(rendered, injection);

    expect(injected.services.api?.labels).toEqual({
      "com.example": "kept",
      "banki.preview.pr": "5",
    });
    expect(injected.services.db?.labels).toEqual({ "banki.preview.pr": "5" });
    expect(injected.networks).toEqual({
      default: { internal: true, labels: { "banki.preview.pr": "5" } },
      shared: { external: true, name: "x" },
    });
    expect(injected.volumes).toEqual({ data: { labels: { "banki.preview.pr": "5" } } });
  });

  test("makes a long-lived installation's `data` its external data volume", () => {
    const { volumes } = inject(rendered, { ...injection, dataVolume: "banki-edge-data" });

    expect(volumes).toEqual({ data: { name: "banki-edge-data", external: true } });
  });
});

describe.skipIf(!hasDocker)("rendering a template", () => {
  const injection = {
    images: { api: `ghcr.io/o/app-api@sha256:${"1".repeat(64)}` },
    labels: { "app.preview.pr": "5" },
    resources: { api: { memory: "64m", cpus: "0.5" } },
  };
  const outcome = (text: string, variables: Record<string, string> = { DOCKOLIN_HOST: "x" }) =>
    render(of(text), "app-pr-5", variables, injection).then(
      () => "rendered",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

  test("succeeds with the agent's variables, and gives the agent's settings", async () => {
    const rendered = await render(
      of(template(api("\n    environment: { ORIGIN: 'https://${DOCKOLIN_HOST:?}' }"))),
      "app-pr-5",
      { DOCKOLIN_HOST: "pr-5.app.example.com" },
      injection,
    );

    expect(rendered.services.api).toMatchObject({
      image: injection.images.api,
      environment: { ORIGIN: "https://pr-5.app.example.com" },
      labels: { "app.preview.pr": "5" },
      mem_limit: "64m",
    });
  });

  test("sees none of the agent's own environment: only the variables it is given", async () => {
    process.env.DOCKOLIN_TEST_SECRET = "leaked";
    try {
      const rendered = await render(
        of(template(api("\n    environment: { X: '${DOCKOLIN_TEST_SECRET:-none}' }"))),
        "app-pr-5",
        {},
        injection,
      );
      expect(rendered.services.api?.environment).toEqual({ X: "none" });
    } finally {
      delete process.env.DOCKOLIN_TEST_SECRET;
    }
  });

  test("refuses a relative mount, which renders as a bind mount of the agent's files", async () => {
    expect(await outcome(template(api("\n    volumes: ['./:/agent']")))).toContain("mounts a bind");
  });

  test("refuses an external network the app may not join, after Compose resolves its name", async () => {
    const text = template(
      api("\n    networks: [shared]"),
      "networks:\n  shared: { external: true, name: banki-edge_default }\n",
    );
    expect(await outcome(text)).toContain("banki-edge_default isn't one");
    const allowed = await render(of(text, ["banki-edge_default"]), "app-pr-5", {}, injection).then(
      () => "rendered",
      (error: unknown) => String(error),
    );
    expect(allowed).toBe("rendered");
  });

  test("counts the services that join the app's network, in either of Compose's forms", async () => {
    const text = template(
      `${api("\n    networks: [default, edge]")}\n  web:${HARDENED}\n    image: nginx\n    networks:\n      edge: { aliases: [site] }\n  db:${HARDENED}\n    image: postgres:17`,
      "networks:\n  edge: { external: true, name: app-previews }\n",
    );
    const resources = { ...injection.resources, web: { memory: "64m", cpus: "0.5" } };
    const all = { ...resources, db: { memory: "64m", cpus: "0.5" } };
    const result = await render(
      { ...of(text, ["app-previews"]), services: ["api", "web", "db"] },
      "app-pr-5",
      {},
      { ...injection, resources: all },
    );

    expect(servicesJoining(result, "app-previews")).toBe(2);
    expect(servicesJoining(result, "app-long-lived")).toBe(0);
  });

  test("refuses a service scaled past one, however Compose renders it", async () => {
    expect(await outcome(template(api("\n    scale: 3")))).toContain(
      "it runs 3 containers (scale)",
    );
    expect(
      await outcome(template(api("\n    deploy: { replicas: '${N}' }")), { N: "2" }),
    ).toContain("it runs 2 containers (deploy.replicas)");
    expect(await outcome(template(api("\n    deploy: { replicas: 1 }")))).toBe("rendered");
  });

  test("refuses a host path mount", async () => {
    expect(
      await outcome(template(api("\n    volumes: ['/var/run/docker.sock:/var/run/docker.sock']"))),
    ).toContain("mounts a bind");
  });

  test("refuses a template Compose can't render, such as an undefined volume", async () => {
    expect(await outcome(template(api("\n    volumes: ['nope:/data']")))).toContain(
      "docker compose config failed",
    );
  });

  test("refuses one missing a variable it requires", async () => {
    expect(await outcome(template(api("\n    environment: { X: '${NEEDED:?}' }")), {})).toContain(
      "docker compose config failed",
    );
  });

  test("refuses a service with no memory or CPU limit from either the template or the config", async () => {
    const text = template(`${api()}\n  db:${HARDENED}\n    image: postgres:17`);
    const rendered = await render(
      { ...of(text), services: ["api", "db"] },
      "app-pr-5",
      {},
      injection,
    ).then(
      () => "rendered",
      (error: unknown) => String(error),
    );
    expect(rendered).toContain("services.db has no memory or CPU limit");
  });
});

const rendered = (digest: string) => ({ services: { api: { image: `x@${digest}` } } });

/** A rendered long-lived template with a Postgres service `db`. */
const withDb = (db: Record<string, unknown>) => ({ services: { api: {}, db } });

describe("the services that join a network, as rendered", () => {
  test("are those that list the key it goes by in the template", () => {
    const project = {
      services: {
        api: { networks: { default: null } },
        web: { networks: { default: null, edge: { aliases: ["site"] } } },
        worker: { networks: { edge: null } },
        cron: {},
      },
      networks: {
        default: { name: "app-pr-5_default" },
        edge: { name: "app-previews", external: true },
      },
    };

    expect(servicesJoining(project, "app-previews")).toBe(2);
    expect(servicesJoining(project, "app-pr-5_default")).toBe(2);
    expect(servicesJoining(project, "app-long-lived")).toBe(0);
  });

  test("are none in anything that isn't a rendered template", () => {
    expect(servicesJoining(undefined, "app-previews")).toBe(0);
    expect(servicesJoining({ networks: { x: {} } }, "x")).toBe(0);
  });
});

describe("a postgres strategy's service, as rendered", () => {
  const HEALTHY = { healthcheck: { test: ["CMD", "pg_isready"] } };
  const MOUNTED = {
    volumes: [
      { type: "tmpfs", target: "/var/run/postgresql" },
      { type: "volume", source: "data", target: "/var/lib/postgresql/" },
    ],
  };

  test("gives where it mounts the data volume", () => {
    expect(postgresServiceMount(withDb({ ...HEALTHY, ...MOUNTED }), "db")).toBe(
      "/var/lib/postgresql",
    );
  });

  test("is refused without the data volume, or without a healthcheck", () => {
    expect(() => postgresServiceMount(withDb(HEALTHY), "db")).toThrow(
      "doesn't mount the volume data",
    );
    expect(() => postgresServiceMount(withDb(MOUNTED), "db")).toThrow("needs a healthcheck");
    expect(() =>
      postgresServiceMount(withDb({ ...MOUNTED, healthcheck: { disable: true } }), "db"),
    ).toThrow("needs a healthcheck");
    expect(() => postgresServiceMount(withDb(MOUNTED), "postgres")).toThrow("no service postgres");
  });
});

describe("a rendered file", () => {
  test("is the project's and its content's, so a deploy's previous project never overwrites the new one's", () => {
    const previous = writeRendered("app-pr-5", rendered("sha256:old"));
    const next = writeRendered("app-pr-5", rendered("sha256:new"));

    expect(previous).not.toBe(next);
    expect(Bun.file(previous).size).toBeGreaterThan(0);
    expect(Bun.file(next).size).toBeGreaterThan(0);
    expect(writeRendered("app-pr-5", rendered("sha256:new"))).toBe(next);
  });
});
