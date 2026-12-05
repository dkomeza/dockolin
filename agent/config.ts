import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IDENTITY } from "./secrets-lock";

// What the agent reads from the server: compose secrets under /run/secrets
// (the GitHub App's private key, the Pangolin key and the server's age
// identity), so none is in its environment in `docker inspect`, and the
// GitHub App's ID and the Pangolin org, which aren't secret, from its
// environment. All of it is written by `bootstrap`, outside the clone. Each
// app's Newts' settings are `newts/<name>-….env`, which the agent writes
// itself (sites.ts, BAN-121). An app's own secrets aren't on the server: they
// are its GitHub Actions secrets, which its secrets workflow encrypts to the
// server's age key into the secrets lock on its `main` (secrets-lock.ts,
// BAN-122). Which apps there are is the GitHub App's installation
// (installed.ts, BAN-119), and everything else about an app comes from its
// deploy config, on its `main` (app-config.ts).

const SECRETS_DIR = (process.env.SECRETS_DIR ?? "/run/secrets").replace(/\/+$/, "");

/**
 * The env files of every app's Newts, which the agent writes: see sites.ts
 * and newts.ts. No app's lifecycle phase can read them.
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

export const SECRETS = {
  githubAppKey: "github-app-key",
  pangolinApiKey: "pangolin-api-key",
  ageKey: "age-key",
  ghcrToken: "ghcr-token",
} as const;

/**
 * One of the agent's own optional secret files: empty when it is empty or
 * isn't there. Read on every use, like {@link readSecret}.
 */
export function readOptionalSecret(name: string): string {
  try {
    return readFileSync(join(SECRETS_DIR, name), "utf8").trim();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw new ConfigError(
      `Can't read the secret ${name} in ${SECRETS_DIR}: ${error instanceof Error ? error.message : String(error)}. Run bootstrap.`,
    );
  }
}

/**
 * The token the agent reads private GHCR packages with, or undefined to read
 * them anonymously, as it does public ones. A GitHub App's installation token
 * can't read a private package (GHCR answers 403), so this is a personal
 * access token (classic) with `read:packages`, of a user who can read the
 * apps' packages. Optional: bootstrap writes the file empty when there is
 * none. Read on every use, so a token `bootstrap` rewrites applies without
 * a restart.
 */
export function ghcrToken(read: (name: string) => string = readOptionalSecret): string | undefined {
  const token = read(SECRETS.ghcrToken);
  if (token === "") return undefined;
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new ConfigError(
      `${SECRETS.ghcrToken} isn't a token: it has spaces or other characters no token has. Run bootstrap.`,
    );
  }
  return token;
}

/**
 * The server's age identity, `AGE-SECRET-KEY-1…`, which decrypts each app's
 * secrets lock. Read on every use, like the other secrets.
 */
export function ageIdentity(read: (name: string) => string = readSecret): string {
  const identity = read(SECRETS.ageKey);
  if (!IDENTITY.test(identity)) {
    throw new ConfigError(
      `${SECRETS.ageKey} isn't an age identity, AGE-SECRET-KEY-1…. Run bootstrap.`,
    );
  }
  return identity;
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

/** The agent repo when agent.env doesn't name one: upstream dockolin. */
export const DEFAULT_AGENT_REPO = "dkomeza/dockolin";

/**
 * The agent repo (DOCKOLIN_REPO, from agent.env), read on start: the
 * `owner/name` whose `main` the agent clones and updates itself from, which
 * the GitHub App must be installed on. An operator who isn't dkomeza names
 * their own fork, since their App can't be installed on upstream.
 */
export function agentRepo(env: Record<string, string | undefined> = process.env): string {
  const value = env.DOCKOLIN_REPO?.trim();
  if (value === undefined || value === "") return DEFAULT_AGENT_REPO;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/.test(value) || value.endsWith(".git")) {
    throw new ConfigError(
      `DOCKOLIN_REPO is ${JSON.stringify(value)}, not a GitHub repo's owner/name. Run bootstrap.`,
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
