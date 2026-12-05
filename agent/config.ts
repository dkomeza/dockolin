import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AppEntry, AppConfigError, parseAppList } from "./app-config";

// What the agent reads from the server: compose secrets under /run/secrets
// (the GitHub App's private key, the Pangolin key, the list of apps), so none
// of them is in its environment in `docker inspect`, and the GitHub App's ID
// and the Pangolin org, which aren't secret, from its environment. All of it
// is written by `bootstrap`, outside the clone. Each app's own secrets (its
// firstBoot's Email and Password, say) are files in its own directory,
// `app-secrets/<name>`, and its Newts' settings are `newts/<name>-….env`,
// which the agent writes itself (sites.ts, BAN-121) and no app's lifecycle
// phase can read (BAN-113). Everything else about an app comes from its
// deploy config, on its `main` (app-config.ts).

const SECRETS_DIR = (process.env.SECRETS_DIR ?? "/run/secrets").replace(/\/+$/, "");

/** Each app's secrets directory is a directory of its own under this one. */
export const APP_SECRETS_DIR = join(SECRETS_DIR, "app-secrets");

/**
 * The env files of every app's Newts, which the agent writes: see sites.ts
 * and newts.ts. Never under an app's secrets directory.
 */
export const NEWTS_DIR = join(SECRETS_DIR, "newts");

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** One file's content, without surrounding whitespace, or a {@link ConfigError}. */
function readFileIn(dir: string, name: string, what: string): string {
  let value: string;
  try {
    value = readFileSync(join(dir, name), "utf8").trim();
  } catch (error) {
    throw new ConfigError(
      `Can't read ${what} ${name} in ${dir}: ${error instanceof Error ? error.message : String(error)}. Run bootstrap.`,
    );
  }
  if (value === "") throw new ConfigError(`${what} ${name} in ${dir} is empty. Run bootstrap.`);
  return value;
}

/**
 * One of the agent's own secret files. Read on every use, so a value
 * `bootstrap` rewrites in place applies without a restart.
 */
export const readSecret = (name: string): string => readFileIn(SECRETS_DIR, name, "the secret");

/**
 * One of an app's secret files, from its secrets directory, read on every
 * use like {@link readSecret}. A name with a path in it is refused, so a
 * deploy config can only name its own app's files.
 */
export function readAppSecret(app: Pick<AppEntry, "name" | "secretsDir">, name: string): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
    throw new ConfigError(`${app.name}: ${JSON.stringify(name)} isn't a secret's file name`);
  }
  // An app's directory is never the agent's own, nor above it: this is a second lock.
  if (holdsAgentSecrets(app.secretsDir) || AGENT_SECRETS.has(name)) {
    throw new ConfigError(`${app.name}: ${name} is one of the agent's own secrets, never an app's`);
  }
  return readFileIn(app.secretsDir, name, `${app.name}'s secret`);
}

export const SECRETS = {
  githubAppKey: "github-app-key",
  pangolinApiKey: "pangolin-api-key",
  /** The server's list of apps: see app-config.ts's parseAppList. */
  apps: "apps",
} as const;

const AGENT_SECRETS: ReadonlySet<string> = new Set(Object.values(SECRETS));

/** Whether `dir` is the agent's own secrets directory, or holds it. */
const holdsAgentSecrets = (dir: string) => {
  const own = SECRETS_DIR.replace(/\/+$/, "");
  return own === dir || own.startsWith(`${dir}/`) || dir === "/";
};

/**
 * The server's list of apps, read on start. A list that doesn't parse stops
 * the agent. Each app's secrets directory is its own, under
 * {@link APP_SECRETS_DIR}, which holds none of the agent's own secrets.
 */
export const readApps = (): AppEntry[] =>
  appsFrom(readFileIn(SECRETS_DIR, SECRETS.apps, "the list of apps"));

/** The list of apps in `text`, checked as {@link readApps} does. */
export function appsFrom(text: string): AppEntry[] {
  try {
    return parseAppList(text, APP_SECRETS_DIR);
  } catch (error) {
    if (error instanceof AppConfigError)
      throw new ConfigError(`${error.message}. Fix it, or run bootstrap.`);
    throw error;
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") {
    throw new ConfigError(`${name} is not set. Run bootstrap.`);
  }
  return value;
}

/** The GitHub App's ID (GITHUB_APP_ID), from agent.env, read on start. */
export function gitHubAppId(env: Record<string, string | undefined> = process.env): string {
  const value = env.GITHUB_APP_ID?.trim();
  if (value === undefined || value === "") {
    throw new ConfigError("GITHUB_APP_ID is not set. Run bootstrap.");
  }
  if (!/^[0-9]+$/.test(value)) {
    throw new ConfigError(
      `GITHUB_APP_ID is ${JSON.stringify(value)}, not the App's numeric ID. Run bootstrap.`,
    );
  }
  return value;
}

/** The Pangolin org. The agent makes each app's sites in it (sites.ts). */
export function pangolinSettings() {
  return {
    apiUrl: requiredEnv("PANGOLIN_API_URL"),
    orgId: requiredEnv("PANGOLIN_ORG_ID"),
  };
}

/**
 * The PANGOLIN_ENDPOINT every app's Newts reach Pangolin at (NEWT_ENDPOINT,
 * from agent.env), read on start. An http(s) URL with nothing Compose would
 * misread in a Newt's env file.
 */
export function newtEndpoint(env: Record<string, string | undefined> = process.env): string {
  const value = env.NEWT_ENDPOINT?.trim();
  if (value === undefined || value === "") {
    throw new ConfigError("NEWT_ENDPOINT is not set. Run bootstrap.");
  }
  if (!/^https?:\/\/[^\s"'`$\\]+$/.test(value)) {
    throw new ConfigError(
      `NEWT_ENDPOINT is ${JSON.stringify(value)}, not an http(s) URL with no spaces, quotes or $. Run bootstrap.`,
    );
  }
  return value;
}
