import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { asArray, asNumber, asObject, asString, parseJson } from "./parse";

// The agent authenticates as a GitHub App (BAN-108). Its private key signs a
// JWT, the JWT finds the App's installation on a repo and mints an
// installation token for that one repo, and the token, good for an hour, is
// what every API call sends. Tokens are cached per repo and minted again a
// while before they expire, so a long deploy never holds one that lapses
// partway.
//
// The App's installations are also the list of apps (BAN-119): every loop
// the agent lists the repos they cover, with a token of each installation's
// that can read only their metadata.

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;
/** A token with less than this left is minted again. */
export const REFRESH_MARGIN_MS = 10 * 60_000;
/** GitHub accepts a JWT of at most 10 minutes; its `iat` is backdated for clock drift. */
const JWT_LIFETIME_S = 9 * 60;
const JWT_BACKDATE_S = 60;
const PAGE_SIZE = 100;
/** A guard against a listing that never stops paging: 5000 of each. */
const MAX_PAGES = 50;

export type App = {
  /** The App's numeric ID, from its settings page. */
  appId: string;
  /** The App's private key, PEM, as GitHub downloads it. Read on every mint. */
  privateKey: () => string;
};

export type InstallationTokens = {
  /** An installation token for `repo` (`owner/name`), from the cache while it has time left. */
  tokenFor(repo: string): Promise<string>;
  /**
   * Every repo of every installation of the App, in GitHub's order. Throws
   * when any part of the listing fails: never a part of it.
   */
  installedRepos(): Promise<InstalledRepo[]>;
};

/**
 * A repo the App is installed on: its numeric ID, which a rename or a
 * transfer keeps, and its `owner/name` now.
 */
export type InstalledRepo = { id: number; repo: string };

type Cached = { token: string; expiresAt: Date };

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
  const cache = new Map<string, Cached>();
  /** Each installation's token for listing its repos, by its ID: Metadata only. */
  const listingTokens = new Map<number, Cached>();
  /** Mints in flight, so concurrent reads of one repo share one. */
  const minting = new Map<string, Promise<string>>();

  /** One call, with `bearer` (the App's JWT or an installation token), and its parsed answer. */
  async function call(method: string, path: string, bearer: string, body?: unknown) {
    const res = await fetchFn(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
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
    return parseJson(text, `GitHub App ${method} ${path}`);
  }

  /** Whether a cached token still has more than the margin left. */
  const fresh = (cached: { expiresAt: Date } | undefined): cached is Cached =>
    cached !== undefined && cached.expiresAt.getTime() - now().getTime() > REFRESH_MARGIN_MS;

  async function mint(repo: string): Promise<string> {
    const jwt = appJwt(appId, privateKey(), now());
    // Looked up on every mint, once an hour: an App installed again gets a new ID.
    const installation = await call("GET", `/repos/${repo}/installation`, jwt).then(
      (answer) => asObject(answer, "installation"),
      (error: unknown) => {
        throw new Error(
          `The GitHub App ${appId} isn't installed on ${repo}, or can't see it: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    const installationId = asNumber(installation.id, "installation.id");
    const [, name = ""] = repo.split("/");
    const minted = tokenFrom(
      await call("POST", `/app/installations/${installationId}/access_tokens`, jwt, {
        // Only this repo, whatever else the installation covers.
        repositories: [name],
      }),
    );
    cache.set(repo, minted);
    return minted.token;
  }

  /**
   * Each page of `path`'s list, `PAGE_SIZE` at a time, until a page is empty
   * or `done` says that was all of it.
   */
  async function pages(
    path: string,
    bearer: () => string,
    batchOf: (answer: unknown) => { batch: unknown[]; done: (read: number) => boolean },
  ): Promise<unknown[]> {
    const found: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { batch, done } = batchOf(
        await call("GET", `${path}?per_page=${PAGE_SIZE}&page=${page}`, bearer()),
      );
      found.push(...batch);
      if (batch.length === 0 || done(found.length)) return found;
    }
    throw new Error(`GitHub App: ${path} has more than ${MAX_PAGES} pages`);
  }

  /** A token that can list the installation's repos, and nothing more. */
  async function listingToken(installationId: number, jwt: () => string): Promise<string> {
    const cached = listingTokens.get(installationId);
    if (fresh(cached)) return cached.token;
    const minted = tokenFrom(
      await call("POST", `/app/installations/${installationId}/access_tokens`, jwt(), {
        permissions: { metadata: "read" },
      }),
    );
    listingTokens.set(installationId, minted);
    return minted.token;
  }

  async function installedRepos(): Promise<InstalledRepo[]> {
    let signed: string | undefined;
    // Signed only when a call needs it: a listing with every token cached needs one anyway.
    const jwt = () => (signed ??= appJwt(appId, privateKey(), now()));
    const installations = await pages("/app/installations", jwt, (answer) => {
      const batch = asArray(answer, "installations");
      // No total here: a page short of full is the last.
      return { batch, done: () => batch.length < PAGE_SIZE };
    });
    const repos: InstalledRepo[] = [];
    for (const installation of installations) {
      const id = asNumber(asObject(installation, "installation").id, "installation.id");
      const token = await listingToken(id, jwt);
      const listed = await pages(
        "/installation/repositories",
        () => token,
        (answer) => {
          const body = asObject(answer, "repositories");
          const total = asNumber(body.total_count, "repositories.total_count");
          return {
            batch: asArray(body.repositories, "repositories.repositories"),
            done: (read) => read >= total,
          };
        },
      );
      for (const repo of listed) {
        const fields = asObject(repo, "repository");
        repos.push({
          id: asNumber(fields.id, "repository.id"),
          repo: asString(fields.full_name, "repository.full_name"),
        });
      }
    }
    return repos;
  }

  return {
    tokenFor(repo) {
      const cached = cache.get(repo);
      if (fresh(cached)) return Promise.resolve(cached.token);
      const inFlight = minting.get(repo);
      if (inFlight !== undefined) return inFlight;
      const minted = mint(repo).finally(() => minting.delete(repo));
      minting.set(repo, minted);
      return minted;
    },
    installedRepos,
  };
}

/** An installation token, the time it expires, from POST access_tokens' answer. */
function tokenFrom(answer: unknown) {
  const created = asObject(answer, "access_tokens");
  const token = asString(created.token, "access_tokens.token");
  const expiresAt = new Date(asString(created.expires_at, "access_tokens.expires_at"));
  if (Number.isNaN(expiresAt.getTime())) {
    throw new Error(`GitHub App: an access token's expires_at isn't a date`);
  }
  return { token, expiresAt };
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
