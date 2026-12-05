import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ghcrToken } from "./config";

// The agent's credentials for GHCR, for private packages: the operator's
// personal access token (classic), read:packages, from the ghcr-token secret
// (config.ts). Without one, GHCR is read anonymously, which reaches only
// public packages. A GitHub App's installation token isn't enough: GHCR takes
// it but answers 403 for a private package's manifest.
//
// Both of the agent's reads of GHCR use it: its own lookup of each image's
// digest (ghcr.ts), as Basic auth on the registry's token endpoint, and
// `docker compose pull` (docker.ts), through a Docker config the agent
// writes on its tmpfs, never in an app's container or Compose file.

export const REGISTRY_HOST = "ghcr.io";

/** GHCR reads only the password: any user name will do. */
const USER = "dockolin";

/** `token` as Basic auth's credentials, as both the token endpoint and a Docker config take them. */
const credentials = (token: string) => Buffer.from(`${USER}:${token}`).toString("base64");

/** The Basic `Authorization` header of `token` for the registry's token endpoint. */
export const basicAuth = (token: string) => `Basic ${credentials(token)}`;

/** Where the Docker config with the token goes: the agent's tmpfs. */
export const DOCKER_CONFIG_DIR = "/tmp/dockolin-docker-config";

/**
 * The environment of a `docker` command that may pull from GHCR: with a
 * token, DOCKER_CONFIG naming a config, written now, that logs in to GHCR
 * with it, 0600 in a 0700 directory; without one, nothing, so the command
 * pulls anonymously. Written on every pull, so a token `bootstrap` rewrites
 * applies from the next one. The Docker CLI still finds its plugins, Compose
 * among them, in their system directory.
 */
export function pullEnv(
  token: string | undefined = ghcrToken(),
  dir: string = DOCKER_CONFIG_DIR,
): Record<string, string> {
  if (token === undefined) return {};
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "config.json"),
    `${JSON.stringify({ auths: { [REGISTRY_HOST]: { auth: credentials(token) } } })}\n`,
    { mode: 0o600 },
  );
  return { DOCKER_CONFIG: dir };
}
