import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { asNumber, asObject, asString, parseJson } from "./parse";

// The agent authenticates as a GitHub App (BAN-108). Its private key signs a
// JWT, the JWT finds the App's installation on a repo and mints an
// installation token for that one repo, and the token, good for an hour, is
// what every API call sends. Tokens are cached per repo and minted again a
// while before they expire, so a long deploy never holds one that lapses
// partway.

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;
/** A token with less than this left is minted again. */
export const REFRESH_MARGIN_MS = 10 * 60_000;
/** GitHub accepts a JWT of at most 10 minutes; its `iat` is backdated for clock drift. */
const JWT_LIFETIME_S = 9 * 60;
const JWT_BACKDATE_S = 60;

export type App = {
  /** The App's numeric ID, from its settings page. */
  appId: string;
  /** The App's private key, PEM, as GitHub downloads it. Read on every mint. */
  privateKey: () => string;
};

export type InstallationTokens = {
  /** An installation token for `repo` (`owner/name`), from the cache while it has time left. */
  tokenFor(repo: string): Promise<string>;
};

type Dependencies = {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => Date;
};

/**
 * The App's installation tokens. The key is read on every mint, so a key
 * `bootstrap` rewrites applies from the next one without a restart.
 */
export function installationTokens(
  { appId, privateKey }: App,
  { fetch: fetchFn = fetch, now = () => new Date() }: Dependencies = {},
): InstallationTokens {
  const cache = new Map<string, { token: string; expiresAt: Date }>();
  /** Mints in flight, so concurrent reads of one repo share one. */
  const minting = new Map<string, Promise<string>>();

  async function call(method: string, path: string, jwt: string, body?: unknown) {
    const res = await fetchFn(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dockolin",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`GitHub App ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    return asObject(parseJson(text, `GitHub App ${method} ${path}`), path);
  }

  async function mint(repo: string): Promise<string> {
    const jwt = appJwt(appId, privateKey(), now());
    // Looked up on every mint, once an hour: an App installed again gets a new ID.
    const installation = await call("GET", `/repos/${repo}/installation`, jwt).catch(
      (error: unknown) => {
        throw new Error(
          `The GitHub App ${appId} isn't installed on ${repo}, or can't see it: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    const installationId = asNumber(installation.id, "installation.id");
    const [, name = ""] = repo.split("/");
    const created = await call("POST", `/app/installations/${installationId}/access_tokens`, jwt, {
      // Only this repo, whatever else the installation covers.
      repositories: [name],
    });
    const token = asString(created.token, "access_tokens.token");
    const expiresAt = new Date(asString(created.expires_at, "access_tokens.expires_at"));
    if (Number.isNaN(expiresAt.getTime())) {
      throw new Error(`GitHub App: an access token's expires_at isn't a date`);
    }
    cache.set(repo, { token, expiresAt });
    return token;
  }

  return {
    tokenFor(repo) {
      const cached = cache.get(repo);
      if (
        cached !== undefined &&
        cached.expiresAt.getTime() - now().getTime() > REFRESH_MARGIN_MS
      ) {
        return Promise.resolve(cached.token);
      }
      const inFlight = minting.get(repo);
      if (inFlight !== undefined) return inFlight;
      const minted = mint(repo).finally(() => minting.delete(repo));
      minting.set(repo, minted);
      return minted;
    },
  };
}

/** The RS256 JWT that authenticates as the App itself, good for 9 minutes from `now`. */
export function appJwt(appId: string, privateKey: string | KeyObject, now: Date): string {
  if (!/^[0-9]+$/.test(appId)) {
    throw new Error(`The GitHub App ID ${JSON.stringify(appId)} isn't a number`);
  }
  const iat = Math.floor(now.getTime() / 1000) - JWT_BACKDATE_S;
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat, exp: iat + JWT_LIFETIME_S, iss: appId }));
  const key = typeof privateKey === "string" ? createPrivateKey(privateKey) : privateKey;
  const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(key);
  return `${header}.${payload}.${base64url(signature)}`;
}

const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");
