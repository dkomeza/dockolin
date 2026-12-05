import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppConfigError, type Resources } from "./app-config";
import { isRecord, parseJson } from "./parse";
import { run } from "./run";

// An app's Compose templates (BAN-109), read from its `main`. A template is
// plain Compose: the app's services, their environment, networks and
// volumes. The agent renders it with `docker compose config`, refuses it when
// it breaks the hardening every app's containers keep, and then sets what
// only it may set: each built service's image, pinned by digest, the labels it
// finds the project by, the memory and CPU limits, and a long-lived
// installation's data volume. The rendered file is what every `docker
// compose` command of a deploy then runs.
//
// The agent renders the template itself, in its own container, so a
// template must never make Compose read a file there: no env_file, no
// secrets or configs, no build, no extends or include. Those are refused
// before rendering. What Compose's render normalizes (ports, mounts,
// capabilities) is checked on the result.

export type TemplateKind = "preview" | "long-lived";

/** A template that passed the checks made before rendering. */
export type Template = {
  kind: TemplateKind;
  /** Its path in the app's repo, for errors. */
  path: string;
  text: string;
  /** Every service it defines, the built ones and any others, such as a database. */
  services: string[];
  /**
   * The external networks it may join: its app's own network of its kind,
   * `<app>-previews` or `<app>-long-lived` (BAN-113). An app's repo can't put
   * its containers on another app's network, on its other kind's, or on the
   * agent's.
   */
  networks: string[];
};

/** The volume a long-lived template must define: the agent makes it the installation's external one. */
export const DATA_VOLUME = "data";

const TOP_LEVEL = ["services", "networks", "volumes"];
/** Keys that make Compose read files in the agent's container, or that would reach outside the project. */
const REFUSED_SERVICE_KEYS: Record<string, string> = {
  build: "the agent never builds: CI pushes the images",
  env_file: "Compose would read that file in the agent's container",
  label_file: "Compose would read that file in the agent's container",
  extends: "Compose would read another file in the agent's container",
  secrets: "Compose would read that file in the agent's container",
  configs: "Compose would read that file in the agent's container",
  container_name: "two projects' containers would clash",
  volumes_from: "it would share another container's mounts",
  privileged: "no container is privileged",
  cap_add: "every capability stays dropped",
  devices: "no container gets a host device",
  device_cgroup_rules: "no container gets a host device",
  network_mode: "it would join another network namespace",
  pid: "it would join another PID namespace",
  ipc: "it would join another IPC namespace",
  uts: "it would join the host's UTS namespace",
  userns_mode: "it would leave the user namespace",
  cgroup: "it would join the host's cgroup namespace",
  cgroup_parent: "it would leave the project's cgroup",
  ports: "no container publishes a host port: Pangolin routes to it",
};

/**
 * The checks made before rendering: the YAML parses, and it holds nothing
 * that makes Compose read files in the agent's container or reach outside
 * the project. `built` are the services CI builds images of, whose image the
 * agent sets; any other service must name its own. `required` are the
 * services the deploy config runs commands in or routes to.
 */
export function checkTemplateSource(
  text: string,
  path: string,
  kind: TemplateKind,
  built: string[],
  required: string[],
  networks: string[] = [],
): Template {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (error) {
    throw new AppConfigError(
      `${path} isn't YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(parsed)) throw new AppConfigError(`${path}: expected a Compose file`);
  const refuse = (at: string, why: string): never => {
    throw new AppConfigError(`${path}: ${at} is refused: ${why}`);
  };
  for (const key of Object.keys(parsed)) {
    if (!TOP_LEVEL.includes(key) && !key.startsWith("x-")) {
      refuse(key, `a template has only ${TOP_LEVEL.join(", ")} and x- extensions`);
    }
  }

  const services = parsed.services;
  if (!isRecord(services) || Object.keys(services).length === 0) {
    throw new AppConfigError(`${path}: expected services`);
  }
  for (const [name, service] of Object.entries(services)) {
    if (!isRecord(service))
      throw new AppConfigError(`${path}: services.${name}: expected a mapping`);
    for (const [key, why] of Object.entries(REFUSED_SERVICE_KEYS)) {
      if (key in service) refuse(`services.${name}.${key}`, why);
    }
    if (built.includes(name) && "image" in service) {
      refuse(`services.${name}.image`, "the agent sets a built service's image, pinned by digest");
    }
    if (!built.includes(name) && typeof service.image !== "string") {
      throw new AppConfigError(
        `${path}: services.${name} isn't one of the built services (${built.join(", ")}), so it needs an image of its own`,
      );
    }
  }
  const missing = [...built, ...required].filter((name) => !(name in services));
  if (missing.length > 0) {
    throw new AppConfigError(
      `${path}: no service ${[...new Set(missing)].join(", ")}, which the deploy config names`,
    );
  }

  const volumes = isRecord(parsed.volumes) ? parsed.volumes : {};
  for (const [name, volume] of Object.entries(volumes)) {
    for (const key of ["name", "external", "driver", "driver_opts"]) {
      if (isRecord(volume) && key in volume) {
        refuse(
          `volumes.${name}.${key}`,
          "a volume is the project's own: another name or driver could reach another project's data or a host path",
        );
      }
    }
  }
  if (kind === "long-lived" && !(DATA_VOLUME in volumes)) {
    throw new AppConfigError(
      `${path}: expected a volume named ${DATA_VOLUME}, which the agent makes the installation's data volume`,
    );
  }
  const declared = isRecord(parsed.networks) ? parsed.networks : {};
  for (const [name, network] of Object.entries(declared)) {
    if (!isRecord(network) || network.external === true) continue;
    for (const key of ["name", "driver", "driver_opts"]) {
      if (key in network) {
        refuse(`networks.${name}.${key}`, "a network that isn't external is the project's own");
      }
    }
  }

  return { kind, path, text, services: Object.keys(services), networks };
}

/** What only the agent sets in a rendered template. */
export type Injection = {
  /** Each built service's image, pinned: `ghcr.io/owner/app-api@sha256:…`. */
  images: Record<string, string>;
  /** On every service, and every network and volume the project makes. */
  labels: Record<string, string>;
  resources: Resources;
  /** A long-lived installation's data volume, which the agent creates. */
  dataVolume?: string;
};

type Rendered = Record<string, unknown> & {
  services: Record<string, Record<string, unknown>>;
};

const asRendered = (value: unknown, path: string): Rendered => {
  if (!isRecord(value) || !isRecord(value.services)) {
    throw new AppConfigError(`${path}: docker compose config gave no services`);
  }
  const services: Rendered["services"] = {};
  for (const [name, service] of Object.entries(value.services)) {
    if (!isRecord(service)) throw new AppConfigError(`${path}: a rendered service isn't a mapping`);
    services[name] = service;
  }
  return { ...value, services };
};

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/**
 * The hardening every service keeps, checked on the template as Compose
 * renders it: no published port, a read-only root, `no-new-privileges`, every
 * capability dropped, and no mount but the project's own volumes and tmpfs.
 * The first service that breaks one is refused, with what it broke.
 */
export function checkHardening(rendered: Rendered, path: string, networks: string[] = []): void {
  for (const [key, network] of Object.entries(
    isRecord(rendered.networks) ? rendered.networks : {},
  )) {
    if (!isRecord(network) || network.external !== true) continue;
    const name = typeof network.name === "string" ? network.name : key;
    if (!networks.includes(name)) {
      throw new AppConfigError(
        `${path}: networks.${key} is refused: the external network ${name} isn't ${networks.length === 0 ? "one this template may join" : `${networks.join(" or ")}, the only one this template may join`}: never another app's network, nor the agent's`,
      );
    }
  }
  for (const [name, service] of Object.entries(rendered.services)) {
    const refuse = (why: string): never => {
      throw new AppConfigError(`${path}: services.${name} is refused: ${why}`);
    };
    if (listOf(service.ports).length > 0) refuse("it publishes a port");
    if (service.read_only !== true) refuse("it needs read_only: true");
    const securityOpt = listOf(service.security_opt).map(String);
    if (!securityOpt.some((opt) => /^no-new-privileges(?:[:=]true)?$/.test(opt))) {
      refuse("it needs security_opt: [no-new-privileges:true]");
    }
    if (securityOpt.some((opt) => /unconfined|label[:=]disable/.test(opt))) {
      refuse("its security_opt turns a confinement off");
    }
    if (!listOf(service.cap_drop).map(String).includes("ALL")) refuse("it needs cap_drop: [ALL]");
    if (listOf(service.cap_add).length > 0) refuse("it adds capabilities");
    if (service.privileged === true) refuse("it is privileged");
    for (const key of Object.keys(REFUSED_SERVICE_KEYS)) {
      if (key === "ports" || key === "privileged" || key === "cap_add") continue;
      const value = service[key];
      if (value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0)) {
        refuse(`it sets ${key}`);
      }
    }
    // The agent routes to, snapshots and runs commands in `<service>-1` only,
    // and a network's room counts one container per service.
    const deploy = isRecord(service.deploy) ? service.deploy : {};
    for (const [key, value] of [
      ["deploy.replicas", deploy.replicas],
      ["scale", service.scale],
    ] as const) {
      const containers = typeof value === "number" || typeof value === "string" ? Number(value) : 1;
      if (containers > 1) {
        refuse(
          `it runs ${containers} containers (${key}): a service runs one, the only one the agent routes to and runs commands in`,
        );
      }
    }
    for (const mount of listOf(service.volumes)) {
      const type = isRecord(mount) ? mount.type : undefined;
      if (type !== "volume" && type !== "tmpfs") {
        refuse(`it mounts a ${String(type)}: only the project's own volumes and tmpfs`);
      }
    }
  }
}

/**
 * The rendered template with what only the agent sets: see {@link Injection}.
 * Pure, so it is unit-tested. The agent's labels win over the template's.
 */
export function inject(rendered: Rendered, injection: Injection): Rendered {
  const services: Rendered["services"] = {};
  for (const [name, service] of Object.entries(rendered.services)) {
    const limits = injection.resources[name];
    const image = injection.images[name];
    services[name] = {
      ...service,
      ...(image === undefined ? {} : { image }),
      ...(limits === undefined ? {} : { mem_limit: limits.memory, cpus: Number(limits.cpus) }),
      labels: { ...labelsOf(service.labels), ...injection.labels },
    };
  }
  const labelled = (objects: unknown) =>
    Object.fromEntries(
      Object.entries(isRecord(objects) ? objects : {}).map(([name, object]) => {
        const value = isRecord(object) ? object : {};
        if (value.external === true) return [name, value];
        return [name, { ...value, labels: { ...labelsOf(value.labels), ...injection.labels } }];
      }),
    );
  const volumes = labelled(rendered.volumes);
  if (injection.dataVolume !== undefined) {
    // Created by the agent, outside the project, so no `down` can remove it.
    volumes[DATA_VOLUME] = { name: injection.dataVolume, external: true };
  }
  return { ...rendered, services, networks: labelled(rendered.networks), volumes };
}

/** Labels as a mapping, from either of Compose's forms. */
function labelsOf(labels: unknown): Record<string, string> {
  if (isRecord(labels)) {
    return Object.fromEntries(Object.entries(labels).map(([key, value]) => [key, String(value)]));
  }
  return Object.fromEntries(
    listOf(labels).map((label) => {
      const [key = "", ...value] = String(label).split("=");
      return [key, value.join("=")];
    }),
  );
}

/**
 * Where a `postgres` Snapshot strategy's service mounts the data volume, in
 * the long-lived template as Compose renders it: the dumps go in
 * `snapshots/` there, beside the database's own directory. It must mount
 * `data`, and have a healthcheck, so `up --wait` waits until it takes
 * connections. Refused otherwise.
 */
export function postgresServiceMount(
  rendered: unknown,
  service: string,
  path = "the template",
): string {
  const services = isRecord(rendered) && isRecord(rendered.services) ? rendered.services : {};
  const found = services[service];
  if (!isRecord(found)) {
    throw new AppConfigError(`${path}: no service ${service}, which the Snapshot strategy names`);
  }
  const healthcheck = isRecord(found.healthcheck) ? found.healthcheck : undefined;
  if (
    healthcheck === undefined ||
    healthcheck.disable === true ||
    listOf(healthcheck.test).length === 0
  ) {
    throw new AppConfigError(
      `${path}: services.${service} needs a healthcheck, such as pg_isready, so the agent knows when its database takes connections`,
    );
  }
  const mount = listOf(found.volumes).find(
    (volume) => isRecord(volume) && volume.type === "volume" && volume.source === DATA_VOLUME,
  );
  const target = isRecord(mount) ? mount.target : undefined;
  if (typeof target !== "string" || !target.startsWith("/")) {
    throw new AppConfigError(
      `${path}: services.${service} doesn't mount the volume ${DATA_VOLUME}, where its database and its Snapshots live`,
    );
  }
  return target.replace(/\/+$/, "");
}

/**
 * How many of a rendered template's services join the network named
 * `network`: each one is a container on it, per project. A service names the
 * network by its key in the template's `networks`, whose `name` is the
 * network's, or by the name itself when it has no entry there. Nothing that
 * isn't a rendered template has any.
 */
export function servicesJoining(rendered: unknown, network: string): number {
  if (!isRecord(rendered) || !isRecord(rendered.services)) return 0;
  const declared = isRecord(rendered.networks) ? rendered.networks : {};
  const nameOf = (key: string) => {
    const found = declared[key];
    return isRecord(found) && typeof found.name === "string" ? found.name : key;
  };
  return Object.values(rendered.services).filter((service) => {
    const joined = isRecord(service) ? service.networks : undefined;
    const keys = isRecord(joined) ? Object.keys(joined) : listOf(joined).map(String);
    return keys.some((key) => nameOf(key) === network);
  }).length;
}

/** Every service has a memory and a CPU limit, from its template or the deploy config. */
export function checkLimits(rendered: Rendered, path: string): void {
  for (const [name, service] of Object.entries(rendered.services)) {
    if (service.mem_limit === undefined || service.cpus === undefined) {
      throw new AppConfigError(
        `${path}: services.${name} has no memory or CPU limit: set mem_limit and cpus in the template, or its resources in the deploy config`,
      );
    }
  }
}

/** A file a render writes, beside nothing else, under the agent's /tmp. */
const RENDER_DIR = join(tmpdir(), "dockolin");

/**
 * Renders the template for one project with `docker compose config`, checks
 * it, and injects the agent's settings: the rendered Compose file, ready to
 * write. `variables` are the only interpolation variables: the agent's own
 * environment never reaches a template.
 */
export async function render(
  template: Template,
  project: string,
  variables: Record<string, string>,
  injection: Injection,
): Promise<Rendered> {
  mkdirSync(RENDER_DIR, { recursive: true, mode: 0o700 });
  // A directory of its own, empty but for the template, so Compose finds no
  // .env and resolves no relative path to anything.
  const dir = mkdtempSync(join(RENDER_DIR, "render-"));
  try {
    writeFileSync(join(dir, "template.yaml"), template.text);
    // The built images, so Compose's consistency check sees every service
    // with an image; the rest is injected after the checks.
    writeFileSync(
      join(dir, "images.json"),
      JSON.stringify({
        services: Object.fromEntries(
          Object.entries(injection.images).map(([name, image]) => [name, { image }]),
        ),
      }),
    );
    const result = await run(
      [
        "docker",
        "compose",
        "--project-name",
        project,
        "--project-directory",
        dir,
        "--file",
        join(dir, "template.yaml"),
        "--file",
        join(dir, "images.json"),
        "config",
        "--format",
        "json",
      ],
      { timeoutMs: 30_000, env: variables },
    );
    // A timeout is the host's, not the template's: tried again next loop.
    if (result.timedOut) throw new Error(`${template.path}: docker compose config timed out`);
    if (result.exitCode !== 0) {
      const why = `${result.stderr}\n${result.stdout}`.trim().split("\n").at(-1) ?? "";
      throw new AppConfigError(`${template.path}: docker compose config failed: ${why}`);
    }
    const rendered = asRendered(
      parseJson(result.stdout, `${template.path} rendered`),
      template.path,
    );
    checkHardening(rendered, template.path, template.networks);
    const injected = inject(rendered, injection);
    checkLimits(injected, template.path);
    return injected;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** How long a rendered file is kept: longer than any one action runs. */
const RENDERED_KEEP_MS = 60 * 60_000;

/**
 * Writes a rendered file, named by its project and content: the path every
 * `docker compose` of it runs with. A deploy renders the previous project
 * and the new one under the same project name, so each keeps a file of its
 * own. Files older than an hour are removed.
 */
export function writeRendered(project: string, rendered: Rendered, now = Date.now()): string {
  mkdirSync(RENDER_DIR, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(RENDER_DIR)) {
    if (!name.endsWith(".json")) continue;
    const old = join(RENDER_DIR, name);
    if (now - statSync(old).mtimeMs > RENDERED_KEEP_MS) rmSync(old, { force: true });
  }
  const text = JSON.stringify(rendered, null, 2);
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const file = join(RENDER_DIR, `${project}.${hash}.json`);
  writeFileSync(file, text, { mode: 0o600 });
  return file;
}
