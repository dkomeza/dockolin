import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { appJwt, installationTokens, REFRESH_MARGIN_MS } from "./github-app";
import { asObject, parseJson } from "./parse";

// A key made for the tests, in the PKCS#1 PEM GitHub downloads.
const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const NOW = new Date("2026-11-28T12:00:00Z");
const HOUR_MS = 60 * 60_000;

const decode = (part: string) =>
  asObject(parseJson(Buffer.from(part, "base64url").toString("utf8"), "JWT part"), "JWT part");

/** What a promise rejected with, as text, or a failed test when it didn't. */
async function rejection(promise: Promise<unknown>): Promise<string> {
  const outcome = await promise.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  if (outcome === undefined) throw new Error("expected a rejection");
  return outcome;
}

describe("appJwt", () => {
  test("is an RS256 JWT for the App, signed with its key, backdated a minute and good for 9", () => {
    const jwt = appJwt("12345", privateKey, NOW);
    const [header = "", payload = "", signature = ""] = jwt.split(".");

    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
    const iat = NOW.getTime() / 1000 - 60;
    expect(decode(payload)).toEqual({ iat, exp: iat + 9 * 60, iss: "12345" });
    expect(
      createVerify("RSA-SHA256")
        .update(`${header}.${payload}`)
        .verify(publicKey, Buffer.from(signature, "base64url")),
    ).toBe(true);
  });

  test("refuses an App ID that isn't a number", () => {
    expect(() => appJwt("my-app", privateKey, NOW)).toThrow(/isn't a number/);
  });

  test("refuses a key that isn't one", () => {
    expect(() => appJwt("12345", "not a key", NOW)).toThrow();
  });
});

type Call = { method: string; url: string; authorization: string; body: unknown };

/** A fake GitHub: the App is installed on `installed` with ID 77, and each mint gives a new token. */
function fakeGitHub(installed: string[], expiresInMs = HOUR_MS) {
  const calls: Call[] = [];
  let clock = NOW;
  let minted = 0;
  const fetchFn = async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    calls.push({
      method,
      url,
      authorization: headers.get("authorization") ?? "",
      body: typeof init.body === "string" ? parseJson(init.body, "request body") : undefined,
    });
    const repo = /^https:\/\/api\.github\.com\/repos\/(.+)\/installation$/.exec(url)?.[1];
    if (method === "GET" && repo !== undefined) {
      return installed.includes(repo)
        ? Response.json({ id: 77 })
        : Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (method === "POST" && url === "https://api.github.com/app/installations/77/access_tokens") {
      minted++;
      return Response.json(
        {
          token: `ghs_token${minted}`,
          expires_at: new Date(clock.getTime() + expiresInMs).toISOString(),
        },
        { status: 201 },
      );
    }
    return Response.json({ message: "unexpected" }, { status: 500 });
  };
  return {
    calls,
    tokens: (readKey = () => privateKey) =>
      installationTokens(
        { appId: "12345", privateKey: readKey },
        { fetch: fetchFn, now: () => clock },
      ),
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

describe("installationTokens", () => {
  test("mints a token for just the one repo, authenticating as the App with a JWT", async () => {
    const github = fakeGitHub(["dkomeza/banki"]);

    expect(await github.tokens().tokenFor("dkomeza/banki")).toBe("ghs_token1");

    expect(github.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "GET https://api.github.com/repos/dkomeza/banki/installation",
      "POST https://api.github.com/app/installations/77/access_tokens",
    ]);
    for (const call of github.calls) {
      const jwt = call.authorization.replace(/^Bearer /, "");
      expect(decode(jwt.split(".")[1] ?? "")).toMatchObject({ iss: "12345" });
    }
    expect(github.calls[1]?.body).toEqual({ repositories: ["banki"] });
  });

  test("keeps a token while it has more than the margin left, then mints a new one", async () => {
    const github = fakeGitHub(["dkomeza/banki"]);
    const tokens = github.tokens();

    expect(await tokens.tokenFor("dkomeza/banki")).toBe("ghs_token1");
    github.advance(HOUR_MS - REFRESH_MARGIN_MS - 1000);
    expect(await tokens.tokenFor("dkomeza/banki")).toBe("ghs_token1");
    github.advance(2000);
    expect(await tokens.tokenFor("dkomeza/banki")).toBe("ghs_token2");
    expect(github.calls).toHaveLength(4);
  });

  test("keeps one token per repo", async () => {
    const github = fakeGitHub(["dkomeza/banki", "dkomeza/other"]);
    const tokens = github.tokens();

    expect(await tokens.tokenFor("dkomeza/banki")).toBe("ghs_token1");
    expect(await tokens.tokenFor("dkomeza/other")).toBe("ghs_token2");
    expect(await tokens.tokenFor("dkomeza/banki")).toBe("ghs_token1");
    expect(github.calls[3]?.body).toEqual({ repositories: ["other"] });
  });

  test("shares one mint between reads of a repo at once", async () => {
    const github = fakeGitHub(["dkomeza/banki"]);
    const tokens = github.tokens();

    const read = await Promise.all([
      tokens.tokenFor("dkomeza/banki"),
      tokens.tokenFor("dkomeza/banki"),
      tokens.tokenFor("dkomeza/banki"),
    ]);

    expect(read).toEqual(["ghs_token1", "ghs_token1", "ghs_token1"]);
    expect(github.calls).toHaveLength(2);
  });

  test("reads the key again for each mint, so a rewritten key applies", async () => {
    const github = fakeGitHub(["dkomeza/banki"]);
    let reads = 0;
    const tokens = github.tokens(() => {
      reads++;
      return privateKey;
    });

    await tokens.tokenFor("dkomeza/banki");
    await tokens.tokenFor("dkomeza/banki");
    github.advance(HOUR_MS);
    await tokens.tokenFor("dkomeza/banki");

    expect(reads).toBe(2);
  });

  test("says when the App isn't installed on the repo, and mints nothing", async () => {
    const github = fakeGitHub([]);

    expect(await rejection(github.tokens().tokenFor("dkomeza/banki"))).toMatch(
      /GitHub App 12345 isn't installed on dkomeza\/banki/,
    );
    expect(github.calls).toHaveLength(1);
  });

  test("tries again on the next read after a failed mint", async () => {
    const github = fakeGitHub(["dkomeza/banki"]);
    let broken = true;
    const tokens = github.tokens(() => (broken ? "not a key" : privateKey));

    await rejection(tokens.tokenFor("dkomeza/banki"));
    broken = false;
    expect(await tokens.tokenFor("dkomeza/banki")).toBe("ghs_token1");
  });
});

/** A made-up numeric ID for a repo, from its name, as GitHub keeps one per repo. */
const idOf = (repo: string) => {
  let id = 7;
  for (let index = 0; index < repo.length; index++) id = (id * 31 + repo.charCodeAt(index)) % 1e9;
  return id;
};

/** The page of `items` that `url` asks for, by its `page` and `per_page`. */
const page = <T>(items: T[], url: URL) => {
  const number = Number(url.searchParams.get("page") ?? "1");
  const perPage = Number(url.searchParams.get("per_page") ?? "30");
  return items.slice((number - 1) * perPage, number * perPage);
};

/**
 * A fake GitHub with the App installed `installations`, by ID, each on its
 * repos. Lists are paged as asked; `failing` URLs answer 502.
 */
function fakeInstallations(
  installations: Record<number, string[]>,
  options: { failing?: RegExp } = {},
) {
  const calls: Call[] = [];
  let clock = NOW;
  let minted = 0;
  const tokenOf = new Map<string, number>();
  const fetchFn = async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const authorization = new Headers(init.headers).get("authorization") ?? "";
    calls.push({
      method,
      url,
      authorization,
      body: typeof init.body === "string" ? parseJson(init.body, "request body") : undefined,
    });
    if (options.failing?.test(url) === true) return new Response("Bad Gateway", { status: 502 });
    const parsed = new URL(url);
    if (method === "GET" && parsed.pathname === "/app/installations") {
      return Response.json(
        page(Object.keys(installations), parsed).map((id) => ({ id: Number(id) })),
      );
    }
    const minting = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(parsed.pathname)?.[1];
    if (method === "POST" && minting !== undefined) {
      minted++;
      tokenOf.set(`ghs_list${minted}`, Number(minting));
      return Response.json(
        {
          token: `ghs_list${minted}`,
          expires_at: new Date(clock.getTime() + HOUR_MS).toISOString(),
        },
        { status: 201 },
      );
    }
    if (method === "GET" && parsed.pathname === "/installation/repositories") {
      const id = tokenOf.get(authorization.replace(/^Bearer /, "")) ?? 0;
      const repos = installations[id] ?? [];
      return Response.json({
        total_count: repos.length,
        repositories: page(repos, parsed).map((full_name) => ({
          id: idOf(full_name),
          full_name,
          name: full_name.split("/")[1],
          owner: { login: full_name.split("/")[0] },
          archived: false,
        })),
      });
    }
    return Response.json({ message: "unexpected" }, { status: 500 });
  };
  return {
    calls,
    tokens: () =>
      installationTokens(
        { appId: "12345", privateKey: () => privateKey },
        { fetch: fetchFn, now: () => clock },
      ),
    advance: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
  };
}

describe("installedRepos", () => {
  test("lists every repo of every installation, page by page", async () => {
    const many = Array.from({ length: 150 }, (_, index) => `dkomeza/app${index}`);
    const github = fakeInstallations({ 1: ["dkomeza/banki", ...many], 2: ["someone/app"] });

    expect(await github.tokens().installedRepos()).toEqual(
      ["dkomeza/banki", ...many, "someone/app"].map((repo) => ({ id: idOf(repo), repo })),
    );
    expect(github.calls.map(({ url }) => url)).toContain(
      "https://api.github.com/installation/repositories?per_page=100&page=2",
    );
  });

  test("finds the installations with the App's JWT, and lists each one's repos with its own token, of only Metadata", async () => {
    const github = fakeInstallations({ 1: ["dkomeza/banki"] });

    await github.tokens().installedRepos();

    expect(github.calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      "GET https://api.github.com/app/installations?per_page=100&page=1",
      "POST https://api.github.com/app/installations/1/access_tokens",
      "GET https://api.github.com/installation/repositories?per_page=100&page=1",
    ]);
    for (const call of github.calls.slice(0, 2)) {
      const jwt = call.authorization.replace(/^Bearer /, "");
      expect(decode(jwt.split(".")[1] ?? "")).toMatchObject({ iss: "12345" });
    }
    expect(github.calls[1]?.body).toEqual({ permissions: { metadata: "read" } });
    expect(github.calls[2]?.authorization).toBe("Bearer ghs_list1");
  });

  test("keeps an installation's token for the next listing while it has time left", async () => {
    const github = fakeInstallations({ 1: ["dkomeza/banki"] });
    const tokens = github.tokens();

    await tokens.installedRepos();
    github.advance(HOUR_MS - REFRESH_MARGIN_MS - 1000);
    await tokens.installedRepos();
    github.advance(2000);
    await tokens.installedRepos();

    expect(github.calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });

  test("is an empty list when the App is installed nowhere", async () => {
    expect(await fakeInstallations({}).tokens().installedRepos()).toEqual([]);
  });

  for (const [what, failing] of [
    ["the installations", /\/app\/installations\?/],
    ["a token", /access_tokens/],
    ["a later page of repos", /repositories\?per_page=100&page=2/],
  ] as const) {
    test(`fails, rather than give part of the list, when ${what} can't be read`, async () => {
      const repos = Array.from({ length: 101 }, (_, index) => `dkomeza/app${index}`);
      const github = fakeInstallations({ 1: repos }, { failing });

      expect(await rejection(github.tokens().installedRepos())).toContain("HTTP 502");
    });
  }
});
