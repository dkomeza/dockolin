import { isRecord } from "./parse";

// What the agent knows of an app (BAN-109). Two halves, from two places:
//
// - The server's list of apps (`apps`, written by `bootstrap`): each app's
//   name, its repo, its Previews' Pangolin site and its networks' subnets.
//   Only whoever runs the server writes it, so the name every Docker object
//   and label of the app carries, its site and its networks can't be claimed
//   by another app's repo (BAN-113).
// - The app's deploy config, `.dockolin/deploy.yaml` on its `main`, with its
//   Compose templates beside it: everything else, read on every loop. A PR
//   branch's copy is never read, so a PR can't change how it is deployed.
//
// Both are checked here, field by field. Anything unexpected, an unknown key
// included, is refused with the path of what is wrong, so a typo fails loudly
// instead of being ignored.

/** A deploy config or app list that can't be used; the message says where and why. */
export class AppConfigError extends Error {
  override name = "AppConfigError";
}

/** Where an app keeps its deploy config on `main`. */
export const DEPLOY_CONFIG_PATH = ".dockolin/deploy.yaml";

/** The templates' paths when the config names none. */
export const DEFAULT_TEMPLATES = {
  preview: ".dockolin/preview.compose.yaml",
  longLived: ".dockolin/long-lived.compose.yaml",
} as const;

// ---------------------------------------------------------------------------
// The server's list of apps.

/** One line of the server's list of apps. */
export type AppEntry = {
  /** The app's name, which every project, network, volume and label of it starts with. */
  name: string;
  /** `owner/name` on GitHub. */
  repo: string;
  /** The niceId of the app's Previews site in Pangolin: its Previews' resources are made there, and on no other site. */
  previewsSite: string;
  /**
   * The /24 of each of the app's two networks, `<app>-previews` and
   * `<app>-long-lived`. Its Newt on each is at `.2`, outside the upper half
   * that Docker hands out to the app's containers.
   */
  subnets: { previews: string; longLived: string };
  /**
   * The directory, inside the agent's container, of the app's own secret
   * files: `<app secrets root>/<name>`, so no two apps share one.
   */
  secretsDir: string;
};

/**
 * Lowercase letters and digits, from a letter: no hyphen, so one app's
 * `<name>-` prefix is never the start of another's (`a-slug-x` would be both
 * app `a`'s Slug Preview `slug-x` and app `a-slug`'s `x`), and no dot, so its
 * `<name>.` label prefix is its own.
 */
const APP_NAME = /^[a-z][a-z0-9]{0,29}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SITE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const SUBNET = /^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.0\/24$/;

/** Where the agent finds each app's secrets directory, by default: see agent.compose.yaml. */
export const APP_SECRETS_ROOT = "/run/secrets/app-secrets";

const LIST_FORMAT = "<name> <owner/repo> <previews site> <previews subnet> <long-lived subnet>";

/** Whether `subnet` is a /24 in one of the private ranges: 10/8, 172.16/12 or 192.168/16. */
function isPrivateSlash24(subnet: string): boolean {
  const match = SUBNET.exec(subnet);
  if (match === null) return false;
  const [a = 0, b = 0, c = 0] = match.slice(1, 4).map(Number);
  if (a > 255 || b > 255 || c > 255) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** The first three octets of a /24, with their dot: `172.31.255.`. */
const prefixOf = (subnet: string) => subnet.slice(0, subnet.lastIndexOf(".") + 1);

/** The app's Newt's fixed address on a network of its: `.2` of the /24. */
export const newtAddress = (subnet: string) => `${prefixOf(subnet)}2`;

/** The addresses Docker hands out on a network of the app's: the upper half, so none is ever its Newt's. */
export const assignableRange = (subnet: string) => `${prefixOf(subnet)}128/25`;

/**
 * The server's list of apps: one app per line, `<name> <owner/repo>
 * <previews site> <previews subnet> <long-lived subnet>`, separated by
 * spaces. Blank lines and `#` comments are skipped. Names, repos, sites and
 * subnets must each be unique: two apps never share a Pangolin site or a
 * network. Each app's secrets directory is `<secretsRoot>/<name>`.
 */
export function parseAppList(text: string, secretsRoot = APP_SECRETS_ROOT): AppEntry[] {
  const apps: AppEntry[] = [];
  const root = secretsRoot.replace(/\/+$/, "");
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.replace(/#.*$/, "").trim();
    if (line === "") continue;
    const where = `apps line ${index + 1}`;
    const fields = line.split(/\s+/);
    if (fields.length !== 5) {
      // The list before BAN-113 named each app's secrets directory and networks.
      const old = (fields.length === 3 || fields.length === 4) && fields[2]?.startsWith("/");
      throw new AppConfigError(
        old
          ? `${where}: an app's secrets directory and networks aren't listed any more, since each app has its own: expected "${LIST_FORMAT}" (docs/deploy-config.md), got ${JSON.stringify(line)}`
          : `${where}: expected "${LIST_FORMAT}", got ${JSON.stringify(line)}`,
      );
    }
    const [name = "", repo = "", previewsSite = "", previews = "", longLived = ""] = fields;
    if (!APP_NAME.test(name)) {
      throw new AppConfigError(
        `${where}: the name ${JSON.stringify(name)} isn't lowercase letters and digits from a letter`,
      );
    }
    if (!REPO.test(repo)) {
      throw new AppConfigError(`${where}: ${JSON.stringify(repo)} isn't an owner/name repo`);
    }
    if (!SITE.test(previewsSite)) {
      throw new AppConfigError(
        `${where}: ${JSON.stringify(previewsSite)} isn't a Pangolin site's niceId`,
      );
    }
    for (const subnet of [previews, longLived]) {
      if (!isPrivateSlash24(subnet)) {
        throw new AppConfigError(
          `${where}: ${JSON.stringify(subnet)} isn't a private /24, such as 172.31.255.0/24`,
        );
      }
    }
    if (previews === longLived) {
      throw new AppConfigError(`${where}: ${name}'s two networks can't share ${previews}`);
    }
    if (apps.some((app) => app.name === name)) {
      throw new AppConfigError(`${where}: the name ${name} is taken by an earlier line`);
    }
    if (apps.some((app) => app.repo.toLowerCase() === repo.toLowerCase())) {
      throw new AppConfigError(`${where}: ${repo} is listed twice`);
    }
    const siteOwner = apps.find((app) => app.previewsSite === previewsSite);
    if (siteOwner !== undefined) {
      throw new AppConfigError(
        `${where}: the Pangolin site ${previewsSite} is ${siteOwner.name}'s: each app's Previews have a site of their own`,
      );
    }
    for (const subnet of [previews, longLived]) {
      const owner = apps.find(
        (app) => app.subnets.previews === subnet || app.subnets.longLived === subnet,
      );
      if (owner !== undefined) {
        throw new AppConfigError(
          `${where}: the subnet ${subnet} is ${owner.name}'s: each app's networks have subnets of their own`,
        );
      }
    }
    apps.push({
      name,
      repo,
      previewsSite,
      subnets: { previews, longLived },
      secretsDir: `${root}/${name}`,
    });
  }
  return apps;
}

// ---------------------------------------------------------------------------
// The deploy config.

/** A secret file of the app's, read from its secrets directory when the command runs. */
export type SecretRef = { secret: string };

/** One command run in a one-off container of a service: a step of a lifecycle phase. */
export type Command = {
  /** What a failure is called in the Deployment's status: `<name> exited 1`. */
  name: string;
  service: string;
  command: (string | SecretRef)[];
  /** Written to the command's stdin, the only place a real secret should go. */
  stdin: SecretRef | undefined;
};

/**
 * The points of a deploy where an app runs its own commands, each a list run
 * in order, which stops at its first failure:
 *
 * - `firstBoot`: on a fresh database, a first boot's or a Reset's, such as a first User and sample data;
 * - `beforeStart`: on every deploy, before `up`, such as migrations. A failure fails the deploy;
 * - `afterHealthy`: once the health check passes, such as warming a cache. A failure only logs.
 */
export const PHASES = ["firstBoot", "beforeStart", "afterHealthy"] as const;

export type Phase = (typeof PHASES)[number];

/** Each lifecycle phase's commands: see {@link PHASES}. */
export type Phases = Record<Phase, Command[]>;

/** Each service's memory and CPU limits, as Compose's `mem_limit` and `cpus` take them. */
export type Resources = Record<string, { memory: string; cpus: string }>;

export type PrPool = {
  /** The GitHub Deployments environment its Deployments report to. */
  environment: string;
  cap: number;
  idleDays: number;
  resources: Resources;
};

export type SlugPool = {
  environment: string;
  cap: number;
  /** Names no Slug may take, on top of the agent's own list. */
  reserved: string[];
  resources: Resources;
};

export type PreviewsConfig = Phases & {
  /** The template's path in the repo. */
  template: string;
  pr: PrPool | undefined;
  slug: SlugPool | undefined;
};

/** How a long-lived installation's data is saved before each deploy and put back on a failure. */
export type SnapshotStrategy =
  | {
      strategy: "sqlite";
      /** The database file, at the data volume's root. */
      database: string;
      /** The `uid:gid` that owns the data volume's files. */
      user: string;
    }
  | {
      strategy: "postgres";
      /** The template's Postgres service, which mounts the data volume. It isn't a built service. */
      service: string;
      /** The app's database, which a Snapshot dumps and a restore or a Reset recreates. */
      database: string;
      /** The role the agent connects as, over the service's local socket: the database's owner. */
      role: string;
      /** The `uid:gid` the Postgres service runs as, which owns the data volume's files. */
      user: string;
    };

/** The strategies the agent has, by the name a deploy config picks one by. */
export const SNAPSHOT_STRATEGIES = ["sqlite", "postgres"] as const;

/** Each strategy's default `user`: the app images' usual uid, and the official Postgres image's. */
const DEFAULT_SNAPSHOT_USER = { sqlite: "1000:1000", postgres: "999:999" } as const;

export type LongLivedEnvironment = Phases & {
  /** The GitHub Deployments environment, and the installation's name: `<app>-<name>`. */
  name: string;
  /** Its host: the app's domain, or one name under it. */
  host: string;
  /** Whether a Deployment with `reset: true` in its payload clears its data and runs its `firstBoot` again. */
  resettable: boolean;
  /** Interpolation variables its template may use, beside the agent's own. */
  variables: Record<string, string>;
};

export type LongLivedConfig = {
  template: string;
  snapshot: SnapshotStrategy;
  resources: Resources;
  /** In deploy order: when two have a deploy waiting, the first goes first. */
  environments: LongLivedEnvironment[];
};

export type DeployConfig = {
  /** Previews live at `pr-<N>.<domain>` and `<slug>.<domain>`. */
  domain: string;
  /** The images CI builds, by service: `ghcr.io/<owner>/<name>`, tagged per build. */
  services: Record<string, { image: string }>;
  /** The service and port Pangolin routes a Preview's host to. */
  route: { service: string; port: number };
  /** A command run in a service; it must exit 0, and, with `commit`, print JSON whose `commit` field is the deployed commit. */
  health: { service: string; command: string[]; commit: string | undefined };
  previews: PreviewsConfig | undefined;
  longLived: LongLivedConfig | undefined;
};

const SERVICE = /^[a-z][a-z0-9_-]{0,30}$/;
const SECRET = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENVIRONMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The environment name whose project, `<app>-newts`, is the app's Newts': see newts.ts. */
const NEWTS = "newts";
/** A long-lived environment names a Docker project and volume too, so it is stricter. */
const LONG_LIVED_NAME = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;
const DOMAIN = /^(?=.{1,200}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const GHCR_IMAGE = /^ghcr\.io\/[a-z0-9-]+\/[a-z0-9._/-]+$/;
const MEMORY = /^([1-9][0-9]*)([mg])$/;
const CPUS = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/;
const VARIABLE = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Variables that would steer the agent, Compose or Docker while it renders, rather than the template. */
const RESERVED_VARIABLE =
  /^(?:DOCKOLIN_|COMPOSE_|DOCKER_|BUILDKIT_|BUILDX_|XDG_)|^(?:PATH|HOME|TMPDIR|USER|SHELL|PWD)$/;
const DATABASE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const USER = /^[0-9]+:[0-9]+$/;
/** A Postgres database or role name that needs no quoting: lowercase, from a letter or `_`. */
const PG_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
/** Docker's smallest memory limit. */
const MIN_MEMORY_MB = 6;

/** Reads an object's fields, refusing any it doesn't know. */
class Fields {
  constructor(
    readonly value: Record<string, unknown>,
    readonly at: string,
  ) {}

  static of(value: unknown, at: string, known: string[]): Fields {
    if (!isRecord(value)) throw new AppConfigError(`${at}: expected a mapping`);
    const unknown = Object.keys(value).filter((key) => !known.includes(key));
    if (unknown.length > 0) {
      throw new AppConfigError(
        `${at}: unknown ${unknown.length === 1 ? "key" : "keys"} ${unknown.join(", ")} (expected ${known.join(", ")})`,
      );
    }
    return new Fields(value, at);
  }

  path = (key: string) => (this.at === "" ? key : `${this.at}.${key}`);

  has = (key: string) => this.value[key] !== undefined && this.value[key] !== null;

  string(key: string, pattern?: RegExp, expected?: string): string {
    const value = this.value[key];
    if (typeof value !== "string" || value === "") {
      throw new AppConfigError(`${this.path(key)}: expected ${expected ?? "a string"}`);
    }
    if (pattern !== undefined && !pattern.test(value)) {
      throw new AppConfigError(
        `${this.path(key)}: ${JSON.stringify(value)} isn't ${expected ?? `like ${String(pattern)}`}`,
      );
    }
    return value;
  }

  optionalString(key: string, pattern: RegExp, expected: string): string | undefined {
    return this.has(key) ? this.string(key, pattern, expected) : undefined;
  }

  positive(key: string, whole: boolean): number {
    const value = this.value[key];
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (whole && !Number.isInteger(value))
    ) {
      throw new AppConfigError(
        `${this.path(key)}: expected a positive ${whole ? "whole number" : "number"}`,
      );
    }
    return value;
  }

  boolean(key: string, fallback: boolean): boolean {
    if (!this.has(key)) return fallback;
    const value = this.value[key];
    if (typeof value !== "boolean")
      throw new AppConfigError(`${this.path(key)}: expected true or false`);
    return value;
  }

  list(key: string): unknown[] {
    if (!this.has(key)) return [];
    const value = this.value[key];
    if (!Array.isArray(value)) throw new AppConfigError(`${this.path(key)}: expected a list`);
    return value;
  }

  mapping(key: string): Record<string, unknown> {
    if (!this.has(key)) return {};
    const value = this.value[key];
    if (!isRecord(value)) throw new AppConfigError(`${this.path(key)}: expected a mapping`);
    return value;
  }
}

/** The app's deploy config, from the YAML text of {@link DEPLOY_CONFIG_PATH}. */
export function parseDeployConfig(text: string): DeployConfig {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (error) {
    throw new AppConfigError(
      `${DEPLOY_CONFIG_PATH} isn't YAML: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return checkDeployConfig(parsed);
}

/** The deploy config, checked: see {@link parseDeployConfig}. */
export function checkDeployConfig(value: unknown): DeployConfig {
  const top = Fields.of(value, "", [
    "domain",
    "services",
    "route",
    "health",
    "previews",
    "longLived",
  ]);
  const domain = top.string("domain", DOMAIN, "a lowercase domain, such as app.example.com");

  const servicesValue = top.mapping("services");
  const services: DeployConfig["services"] = {};
  for (const [name, service] of Object.entries(servicesValue)) {
    const at = `services.${name}`;
    if (!SERVICE.test(name)) {
      throw new AppConfigError(`${at}: a service name is lowercase letters, digits, - and _`);
    }
    const fields = Fields.of(service, at, ["image"]);
    services[name] = {
      image: fields.string(
        "image",
        GHCR_IMAGE,
        "an image on GHCR, such as ghcr.io/owner/app-api, with no tag",
      ),
    };
  }
  const serviceNames = Object.keys(services);
  if (serviceNames.length === 0) {
    throw new AppConfigError(
      "services: expected at least one service, with the image CI builds for it",
    );
  }

  const routeFields = Fields.of(top.value.route, "route", ["service", "port"]);
  const route = {
    service: routeFields.string("service", SERVICE, "a service name"),
    port: routeFields.positive("port", true),
  };
  if (route.port > 65_535) throw new AppConfigError("route.port: expected a port, 1 to 65535");

  const healthFields = Fields.of(top.value.health, "health", ["service", "command", "commit"]);
  const healthCommand = healthFields.list("command");
  if (healthCommand.length === 0 || !healthCommand.every((arg) => typeof arg === "string")) {
    throw new AppConfigError(
      "health.command: expected a list of strings, the command and its arguments",
    );
  }
  const health = {
    service: healthFields.string("service", SERVICE, "a service name"),
    command: healthCommand.filter((arg) => typeof arg === "string"),
    commit: healthFields.optionalString("commit", /^[A-Za-z_][A-Za-z0-9_]*$/, "a JSON field name"),
  };

  const previews = top.has("previews")
    ? checkPreviews(top.value.previews, serviceNames)
    : undefined;
  const longLived = top.has("longLived")
    ? checkLongLived(top.value.longLived, domain, serviceNames)
    : undefined;
  if (previews === undefined && longLived === undefined) {
    throw new AppConfigError("expected previews, longLived or both: there is nothing to deploy");
  }

  const environments = [
    previews?.pr?.environment,
    previews?.slug?.environment,
    ...(longLived?.environments.map((environment) => environment.name) ?? []),
  ].filter((name) => name !== undefined);
  const repeated = environments.find((name, index) => environments.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new AppConfigError(`the environment ${repeated} is used twice: each pool needs its own`);
  }

  return { domain, services, route, health, previews, longLived };
}

function checkPreviews(value: unknown, services: string[]): PreviewsConfig {
  refuseSeed(value, "previews");
  const fields = Fields.of(value, "previews", ["template", ...PHASES, "pr", "slug"]);
  const pr = fields.has("pr") ? checkPrPool(fields.value.pr, services) : undefined;
  const slug = fields.has("slug") ? checkSlugPool(fields.value.slug, services) : undefined;
  if (pr === undefined && slug === undefined) {
    throw new AppConfigError("previews: expected pr, slug or both");
  }
  return {
    template: templatePath(fields, DEFAULT_TEMPLATES.preview),
    ...phases(fields),
    pr,
    slug,
  };
}

function checkPrPool(value: unknown, services: string[]): PrPool {
  const fields = Fields.of(value, "previews.pr", ["environment", "cap", "idleDays", "resources"]);
  return {
    environment: fields.string("environment", ENVIRONMENT, "a GitHub environment name"),
    cap: fields.positive("cap", true),
    idleDays: fields.positive("idleDays", false),
    resources: resources(fields, services),
  };
}

function checkSlugPool(value: unknown, services: string[]): SlugPool {
  const fields = Fields.of(value, "previews.slug", ["environment", "cap", "reserved", "resources"]);
  const reserved = fields.list("reserved").map((name, index) => {
    if (typeof name !== "string" || !LABEL.test(name)) {
      throw new AppConfigError(`previews.slug.reserved[${index}]: expected a lowercase host name`);
    }
    return name;
  });
  return {
    environment: fields.string("environment", ENVIRONMENT, "a GitHub environment name"),
    cap: fields.positive("cap", true),
    reserved,
    resources: resources(fields, services),
  };
}

function checkLongLived(value: unknown, domain: string, services: string[]): LongLivedConfig {
  const fields = Fields.of(value, "longLived", [
    "template",
    "snapshot",
    "resources",
    "environments",
  ]);
  const snapshot = checkSnapshot(fields.value.snapshot, services);
  const environments = fields
    .list("environments")
    .map((environment, index) =>
      checkLongLivedEnvironment(environment, `longLived.environments[${index}]`, domain),
    );
  if (environments.length === 0) {
    throw new AppConfigError("longLived.environments: expected at least one environment");
  }
  const hosts = environments.map((environment) => environment.host);
  const sharedHost = hosts.find((host, index) => hosts.indexOf(host) !== index);
  if (sharedHost !== undefined) {
    throw new AppConfigError(`longLived.environments: two environments are at ${sharedHost}`);
  }
  return {
    template: templatePath(fields, DEFAULT_TEMPLATES.longLived),
    snapshot,
    resources: resources(fields, services),
    environments,
  };
}

function checkSnapshot(value: unknown, services: string[]): SnapshotStrategy {
  const at = "longLived.snapshot";
  if (!isRecord(value)) throw new AppConfigError(`${at}: expected a mapping`);
  const strategy = value.strategy;
  if (strategy !== "sqlite" && strategy !== "postgres") {
    throw new AppConfigError(
      `${at}.strategy: ${JSON.stringify(strategy)} isn't a strategy the agent has: ${SNAPSHOT_STRATEGIES.join(", ")}`,
    );
  }
  const user = (fields: Fields) =>
    fields.has("user")
      ? fields.string("user", USER, "a uid:gid, such as 1000:1000")
      : DEFAULT_SNAPSHOT_USER[strategy];
  if (strategy === "sqlite") {
    const fields = Fields.of(value, at, ["strategy", "database", "user"]);
    return {
      strategy,
      database: fields.string("database", DATABASE, "a file name, such as app.db"),
      user: user(fields),
    };
  }
  const fields = Fields.of(value, at, ["strategy", "service", "database", "role", "user"]);
  const service = fields.string("service", SERVICE, "a service name");
  // A restore must work whatever the new images do, so it never runs in one.
  if (services.includes(service)) {
    throw new AppConfigError(
      `${at}.service: ${service} is a built service: the database runs an image of its own, such as postgres:17`,
    );
  }
  return {
    strategy,
    service,
    database: fields.string("database", PG_NAME, "a Postgres database name, such as app"),
    role: fields.has("role")
      ? fields.string("role", PG_NAME, "a Postgres role name, such as app")
      : "postgres",
    user: user(fields),
  };
}

function checkLongLivedEnvironment(
  value: unknown,
  at: string,
  domain: string,
): LongLivedEnvironment {
  refuseSeed(value, at);
  const fields = Fields.of(value, at, ["name", "host", "resettable", ...PHASES, "variables"]);
  const name = fields.string(
    "name",
    LONG_LIVED_NAME,
    "lowercase letters, digits and -, such as edge",
  );
  // `<app>-pr-<N>` and `<app>-slug-<slug>` are the Previews' projects.
  if (name.startsWith("pr-") || name.startsWith("slug-")) {
    throw new AppConfigError(`${at}.name: ${name} would look like a Preview's project`);
  }
  // `<app>-newts` is the project of the app's Newts.
  if (name === NEWTS) {
    throw new AppConfigError(`${at}.name: ${name} is the project of the app's Newts`);
  }
  const host = fields.string("host", DOMAIN, "a lowercase host name");
  if (
    host !== domain &&
    !(host.endsWith(`.${domain}`) && LABEL.test(host.slice(0, -domain.length - 1)))
  ) {
    throw new AppConfigError(`${at}.host: ${host} is neither ${domain} nor one name under it`);
  }
  if (host.startsWith("pr-")) {
    throw new AppConfigError(`${at}.host: ${host} would look like a PR Preview's host`);
  }
  const variables: Record<string, string> = {};
  for (const [key, variable] of Object.entries(fields.mapping("variables"))) {
    if (!VARIABLE.test(key) || RESERVED_VARIABLE.test(key)) {
      throw new AppConfigError(
        `${at}.variables.${key}: a variable is uppercase letters, digits and _, and none of the agent's, Compose's or Docker's own (DOCKOLIN_…, COMPOSE_…, DOCKER_…, PATH, HOME…)`,
      );
    }
    if (
      typeof variable !== "string" &&
      typeof variable !== "number" &&
      typeof variable !== "boolean"
    ) {
      throw new AppConfigError(`${at}.variables.${key}: expected a string, number or true/false`);
    }
    variables[key] = String(variable);
  }
  const found = phases(fields);
  const resettable = fields.boolean("resettable", false);
  // A Reset leaves the database empty: a beforeStart's schema alone is no installation.
  if (resettable && found.firstBoot.length === 0) {
    throw new AppConfigError(
      `${at}: a resettable environment needs a firstBoot to run after a Reset`,
    );
  }
  return { name, host, resettable, ...found, variables };
}

/** `seed` became `firstBoot` (BAN-116): a config that still has it says so, rather than "unknown key". */
function refuseSeed(value: unknown, at: string): void {
  if (isRecord(value) && "seed" in value) {
    throw new AppConfigError(`${at}.seed: seed is now firstBoot`);
  }
}

function phases(fields: Fields): Phases {
  return {
    firstBoot: commands(fields, "firstBoot"),
    beforeStart: commands(fields, "beforeStart"),
    afterHealthy: commands(fields, "afterHealthy"),
  };
}

function templatePath(fields: Fields, fallback: string): string {
  const path = fields.has("template") ? fields.string("template") : fallback;
  if (
    path.startsWith("/") ||
    path.split("/").some((part) => part === ".." || part === "." || part === "") ||
    !/^[A-Za-z0-9._/-]+$/.test(path)
  ) {
    throw new AppConfigError(`${fields.path("template")}: ${path} isn't a plain path in the repo`);
  }
  return path;
}

function commands(fields: Fields, key: Phase): Command[] {
  return fields.list(key).map((value, index) => {
    const at = `${fields.path(key)}[${index}]`;
    const command = Fields.of(value, at, ["name", "service", "command", "stdin"]);
    const argv = command
      .list("command")
      .map((arg, argIndex) =>
        typeof arg === "string" ? arg : secretRef(arg, `${at}.command[${argIndex}]`),
      );
    if (argv.length === 0)
      throw new AppConfigError(`${at}.command: expected the command and its arguments`);
    return {
      name: command.has("name")
        ? command.string("name", /^[a-z][a-z0-9 -]{0,30}$/, "a short lowercase name")
        : `${key} ${index + 1}`,
      service: command.string("service", SERVICE, "a service name"),
      command: argv,
      stdin: command.has("stdin") ? secretRef(command.value.stdin, `${at}.stdin`) : undefined,
    };
  });
}

function secretRef(value: unknown, at: string): SecretRef {
  const fields = Fields.of(value, at, ["secret"]);
  return {
    secret: fields.string("secret", SECRET, "the name of a file in the app's secrets directory"),
  };
}

function resources(fields: Fields, services: string[]): Resources {
  const found: Resources = {};
  for (const [service, value] of Object.entries(fields.mapping("resources"))) {
    const at = `${fields.path("resources")}.${service}`;
    if (!services.includes(service)) {
      throw new AppConfigError(
        `${at}: ${service} isn't one of the services (${services.join(", ")})`,
      );
    }
    const limit = Fields.of(value, at, ["memory", "cpus"]);
    const memory = limit.string("memory", MEMORY, "a memory limit such as 128m or 1g");
    const match = MEMORY.exec(memory);
    const megabytes = Number(match?.[1]) * (match?.[2] === "g" ? 1024 : 1);
    if (megabytes < MIN_MEMORY_MB) {
      throw new AppConfigError(`${at}.memory: ${memory} is less than Docker's ${MIN_MEMORY_MB}m`);
    }
    const cpusValue = limit.value.cpus;
    const cpus = typeof cpusValue === "number" ? String(cpusValue) : cpusValue;
    if (typeof cpus !== "string" || !CPUS.test(cpus) || Number(cpus) <= 0) {
      throw new AppConfigError(`${at}.cpus: expected a positive number of CPUs, such as 0.5 or 2`);
    }
    found[service] = { memory, cpus };
  }
  return found;
}

/**
 * Whether two apps' domains overlap: the same, or one under the other. Two
 * such apps would each take the other's Pangolin resources for their own.
 */
export const domainsOverlap = (a: string, b: string) =>
  a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
