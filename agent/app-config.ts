import { isRecord } from "./parse";

// What the agent knows of an app (BAN-109). Its repo is one the agent's
// GitHub App is installed on (installed.ts, BAN-119): the App is private, so
// only its owner can install it on a repo, and the installation is the list
// of apps. Everything else comes from the app's deploy config,
// `.dockolin/deploy.yaml` on its `main`, with its Compose templates beside
// it, read on every loop. A PR branch's copy is never read, so a PR can't
// change how it is deployed. The app's name is its config's `name`, or its
// repo's name: two apps that claim one name are both refused (installed.ts),
// so no app's repo can take over another's containers.
//
// The config is checked here, field by field. Anything unexpected, an
// unknown key included, is refused with the path of what is wrong, so a typo
// fails loudly instead of being ignored.

/** A deploy config that can't be used; the message says where and why. */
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
// An app.

/** An app the agent deploys: its name and its repo. */
export type AppEntry = {
  /** The app's name, which every project, network, volume and label of it starts with. */
  name: string;
  /** `owner/name` on GitHub, as the installation last listed it. */
  repo: string;
  /** The repo's numeric ID on GitHub, which a rename or a transfer keeps: the app's key, and what its secrets are bound to (secrets-lock.ts). */
  repoId: number;
};

/**
 * Lowercase letters and digits, from a letter, at most 30: no hyphen, so one
 * app's `<name>-` prefix is never the start of another's (`a-slug-x` would
 * be both app `a`'s Slug Preview `slug-x` and app `a-slug`'s `x`), and no
 * dot, so its `<name>.` label prefix is its own.
 */
export const APP_NAME = /^[a-z][a-z0-9]{0,29}$/;

/** A GitHub repo, `owner/name`. */
export const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

const APP_NAME_SHAPE = "1 to 30 lowercase letters and digits, from a letter, with no hyphen";

/**
 * The agent's own name: its Compose project is `dockolin`, its volume
 * `dockolin-src` and its network `dockolin_default`, so an app of that name
 * would share their prefix. No app may take it.
 */
const AGENT_NAME = "dockolin";
const AGENT_NAME_TAKEN = `is the agent's own name, which its Compose project and its volume ${AGENT_NAME}-src start with`;

/**
 * The app's name: its config's `name`, or else its repo's name, lowercased.
 * A repo name that isn't an app's name, or is the agent's own, is refused,
 * saying to set `name`.
 */
export function appNameOf(config: Pick<DeployConfig, "name">, repo: string): string {
  if (config.name !== undefined) return config.name;
  const fromRepo = (repo.split("/")[1] ?? "").toLowerCase();
  if (!APP_NAME.test(fromRepo)) {
    throw new AppConfigError(
      `the repo's name ${JSON.stringify(fromRepo)} isn't an app's name (${APP_NAME_SHAPE}): set name in ${DEPLOY_CONFIG_PATH}`,
    );
  }
  if (fromRepo === AGENT_NAME) {
    throw new AppConfigError(
      `the repo's name ${JSON.stringify(fromRepo)} ${AGENT_NAME_TAKEN}: set another name in ${DEPLOY_CONFIG_PATH}`,
    );
  }
  return fromRepo;
}

// ---------------------------------------------------------------------------
// The deploy config.

/**
 * A GitHub Actions secret of the app's repo, by its name. The app's secrets
 * workflow encrypts it into the secrets lock on its `main`, and the agent
 * decrypts it from there when the command runs (secrets-lock.ts).
 */
export type SecretRef = { secret: string };

/** One command run in a one-off container of a service: a step of a lifecycle phase. */
export type Command = {
  /** What a failure is called in the Deployment's status: `<name> exited 1`. */
  name: string;
  service: string;
  command: (string | SecretRef)[];
  /** Written to the command's stdin, a place a real secret may go. */
  stdin: SecretRef | undefined;
  /**
   * Environment variables of the command's container, each a secret: another
   * place a real secret may go. Empty when the command sets none.
   */
  env: Record<string, SecretRef>;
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
  /** The app's name, when it isn't its repo's: see {@link appNameOf}. */
  name: string | undefined;
  /** Previews live at `pr-<N>.<domain>` and `<slug>.<domain>`. */
  domain: string;
  /** The images CI builds, by service: `ghcr.io/<owner>/<name>`, tagged per build. */
  services: Record<string, { image: string }>;
  /**
   * The service and port Pangolin routes a Preview's or installation's host
   * to, and the path Pangolin's health check asks for there, if any.
   */
  route: { service: string; port: number; health: string | undefined };
  /** A command run in a service; it must exit 0, and, with `commit`, print JSON whose `commit` field is the deployed commit. */
  health: { service: string; command: string[]; commit: string | undefined };
  previews: PreviewsConfig | undefined;
  longLived: LongLivedConfig | undefined;
};

const SERVICE = /^[a-z][a-z0-9_-]{0,30}$/;
/** A GitHub Actions secret's name, as GitHub takes one: never from a digit, nor GITHUB_. */
export const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;
const SECRET_NAME_SHAPE = "uppercase letters, digits and _, not from a digit";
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
/** A URL path from `/`, of printable ASCII with no spaces. */
const HEALTH_PATH = /^\/[\x21-\x7e]*$/;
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
    "name",
    "domain",
    "services",
    "route",
    "health",
    "previews",
    "longLived",
  ]);
  const appName = top.optionalString("name", APP_NAME, APP_NAME_SHAPE);
  if (appName === AGENT_NAME) {
    throw new AppConfigError(`name: ${appName} ${AGENT_NAME_TAKEN}: an app must take another`);
  }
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

  const routeFields = Fields.of(top.value.route, "route", ["service", "port", "health"]);
  const route = {
    service: routeFields.string("service", SERVICE, "a service name"),
    port: routeFields.positive("port", true),
    health: routeFields.optionalString("health", HEALTH_PATH, "a path, such as /api/health"),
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

  return { name: appName, domain, services, route, health, previews, longLived };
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
    const command = Fields.of(value, at, ["name", "service", "command", "stdin", "env"]);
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
      env: commandEnv(command),
    };
  });
}

/**
 * A command's `env`: each variable's name, as a container takes one, to a
 * secret. The agent hands these to `docker compose run`, so none may be a
 * name that steers Compose or Docker themselves.
 */
function commandEnv(command: Fields): Record<string, SecretRef> {
  const env: Record<string, SecretRef> = {};
  for (const [name, value] of Object.entries(command.mapping("env"))) {
    const at = `${command.path("env")}.${name}`;
    if (!VARIABLE.test(name) || RESERVED_VARIABLE.test(name)) {
      throw new AppConfigError(
        `${at}: a variable is uppercase letters, digits and _, and none of the agent's, Compose's or Docker's own (DOCKOLIN_…, COMPOSE_…, DOCKER_…, PATH, HOME…)`,
      );
    }
    env[name] = secretRef(value, at);
  }
  return env;
}

function secretRef(value: unknown, at: string): SecretRef {
  const fields = Fields.of(value, at, ["secret"]);
  const name = fields.value.secret;
  // A file name from before secrets came from GitHub, such as preview-email.
  if (typeof name === "string" && name !== "" && !SECRET_NAME.test(name)) {
    throw new AppConfigError(
      `${fields.path("secret")}: ${JSON.stringify(name)} isn't a GitHub Actions secret's name: use the name of the app repo's secret, ${SECRET_NAME_SHAPE}`,
    );
  }
  const secret = fields.string("secret", SECRET_NAME, `a GitHub Actions secret's name`);
  if (secret.startsWith("GITHUB_")) {
    throw new AppConfigError(
      `${fields.path("secret")}: ${secret} starts with GITHUB_, which GitHub keeps for its own`,
    );
  }
  return { secret };
}

/** Every GitHub Actions secret the config's commands name, once each, sorted. */
export function secretNames(config: DeployConfig): string[] {
  const all = [config.previews, ...(config.longLived?.environments ?? [])].flatMap((pool) =>
    pool === undefined
      ? []
      : PHASES.flatMap((phase) =>
          pool[phase].flatMap((command) => [
            ...command.command.filter((arg) => typeof arg !== "string"),
            ...(command.stdin === undefined ? [] : [command.stdin]),
            ...Object.values(command.env),
          ]),
        ),
  );
  return [...new Set(all.map((ref) => ref.secret))].toSorted();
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
