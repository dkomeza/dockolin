import { describe, expect, spyOn, test } from "bun:test";
import { decodePayload, gitHub, parseSlugDeployment, prOfPayload } from "./github";
import { planLongLived } from "./long-lived-planner";
import { planSlugs } from "./slug-planner";
import { BANKI_NAMES } from "./test-app";

// GraphQL's `Deployment.payload` for a Deployment created with
// `payload: { pr: 25 }`, exactly as GitHub returns it: the JSON object,
// encoded as a JSON string, encoded again.
const GRAPHQL_PAYLOAD = JSON.parse(String.raw`"\"{\\\"pr\\\":25}\""`) as unknown;

describe("prOfPayload", () => {
  test("GraphQL's payload, JSON-encoded twice", () => {
    expect(GRAPHQL_PAYLOAD).toBe(String.raw`"{\"pr\":25}"`);
    expect(prOfPayload(GRAPHQL_PAYLOAD)).toBe(25);
  });

  test("a payload encoded once, or already an object", () => {
    expect(prOfPayload('{"pr":25}')).toBe(25);
    expect(prOfPayload({ pr: 25 })).toBe(25);
  });

  test("anything without a positive integer `pr` isn't the agent's", () => {
    for (const payload of [
      null,
      "",
      "{}",
      "not json",
      '{"pr":"25"}',
      '{"pr":0}',
      '{"pr":2.5}',
      JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify({ pr: 25 })))),
    ]) {
      expect(prOfPayload(payload)).toBeUndefined();
    }
  });
});

describe("decodePayload", () => {
  test("decodes a slug-preview payload however many times GraphQL encoded it, up to three", () => {
    const payload = { slug: "blue", ref: "proto/blue", sha: "a".repeat(40), ttlHours: 72 };

    expect(decodePayload(payload)).toEqual(payload);
    expect(decodePayload(JSON.stringify(payload))).toEqual(payload);
    expect(decodePayload(JSON.stringify(JSON.stringify(payload)))).toEqual(payload);
  });

  test("gives undefined for what isn't JSON, or is still a string after three decodes", () => {
    expect(decodePayload("not json")).toBeUndefined();
    expect(
      decodePayload(JSON.stringify(JSON.stringify(JSON.stringify(JSON.stringify("x"))))),
    ).toBeUndefined();
  });
});

describe("parseSlugDeployment", () => {
  const node = {
    databaseId: 9,
    commitOid: "a".repeat(40),
    createdAt: "2026-10-20T11:00:00Z",
    payload: JSON.stringify(JSON.stringify({ slug: "blue" })),
    latestStatus: { state: "QUEUED", description: "waiting" },
  };

  test("reads a slug-preview node with its payload decoded", () => {
    expect(parseSlugDeployment(node, "slug-preview")).toEqual({
      id: 9,
      sha: "a".repeat(40),
      createdAt: new Date("2026-10-20T11:00:00Z"),
      status: "queued",
      description: "waiting",
      payload: { slug: "blue" },
    });
  });

  test("gives a malformed node with an ID no payload, so the planner marks it invalid", () => {
    const broken = parseSlugDeployment(
      { ...node, createdAt: 5, latestStatus: { state: 7 } },
      "slug-preview",
    );

    expect(broken).toMatchObject({ id: 9, payload: undefined, status: undefined });
    expect(
      planSlugs({
        app: { names: BANKI_NAMES, routed: "web" },
        projects: [],
        deployments: broken === undefined ? [] : [broken],
        images: [],
        missing: [],
        resources: [],
        siteId: 7,
        limits: { cap: 9 },
        now: new Date(),
      }),
    ).toEqual([{ pool: "slug", kind: "mark-invalid", deploymentId: 9 }]);
  });

  test("skips a node with no ID instead of failing the whole read", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(parseSlugDeployment({ ...node, databaseId: null }, "slug-preview")).toBeUndefined();
      expect(parseSlugDeployment("garbage", "slug-preview")).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});

/** The long-lived planner's plan for one `edge` Deployment, on an Edge that has no volume yet. */
const planEdge = (deployment: ReturnType<typeof parseSlugDeployment>) =>
  planLongLived({
    app: {
      environments: [
        { name: "edge", resettable: true },
        { name: "production", resettable: false },
      ],
      images: { api: "ghcr.io/dkomeza/banki-api", web: "ghcr.io/dkomeza/banki-web" },
    },
    installations: {
      edge: { project: undefined, volume: { exists: false } },
      production: { project: undefined, volume: { exists: false } },
    },
    deployments: deployment === undefined ? [] : [{ ...deployment, environment: "edge" }],
    now: new Date(),
  });

describe("parseSlugDeployment for an edge or production node", () => {
  const sha = "a".repeat(40);
  const digests = { api: `sha256:${"1".repeat(64)}`, web: `sha256:${"2".repeat(64)}` };
  const node = {
    databaseId: 11,
    commitOid: sha,
    createdAt: "2026-10-20T11:00:00Z",
    payload: JSON.stringify(JSON.stringify({ sha, ...digests })),
    latestStatus: { state: "QUEUED", description: "waiting for the agent" },
  };

  test("reads the payload main-images writes, which the long-lived planner deploys", () => {
    expect(planEdge(parseSlugDeployment(node, "edge"))).toEqual([
      expect.objectContaining({ kind: "deploy", deploymentId: 11, digests }),
    ]);
  });

  test("gives a malformed one no payload, so the long-lived planner marks it invalid", () => {
    const broken = parseSlugDeployment({ ...node, createdAt: 5, latestStatus: null }, "edge");

    expect(planEdge(broken)).toEqual([
      { pool: "long-lived", environment: "edge", kind: "mark-invalid", deploymentId: 11 },
    ]);
  });
});

const MAIN_SHA = "d".repeat(40);

/** The adapter, with a fetch that answers `answer` for each URL, and the calls it made. */
function adapter(answer: (url: string) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchFn = (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(answer(url));
  };
  return { github: gitHub("someone/app", () => Promise.resolve("token"), fetchFn), calls };
}

describe("reading an app's main", () => {
  test("finds main's commit in its own repo, with the App's token", async () => {
    const { github, calls } = adapter(
      () => new Response(JSON.stringify({ object: { sha: MAIN_SHA, type: "commit" } })),
    );

    expect(await github.mainCommit()).toBe(MAIN_SHA);
    expect(calls[0]?.url).toBe("https://api.github.com/repos/someone/app/git/ref/heads/main");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer token");
  });

  test("reads a file raw at a commit, never at a branch", async () => {
    const { github, calls } = adapter(() => new Response("domain: app.example.com\n"));

    expect(await github.fileAt(".dockolin/deploy.yaml", MAIN_SHA)).toBe(
      "domain: app.example.com\n",
    );
    expect(calls[0]?.url).toBe(
      `https://api.github.com/repos/someone/app/contents/.dockolin/deploy.yaml?ref=${MAIN_SHA}`,
    );
    expect(new Headers(calls[0]?.init.headers).get("accept")).toBe(
      "application/vnd.github.raw+json",
    );
  });

  test("gives undefined for a file the commit doesn't have, and throws on any other failure", async () => {
    const missing = adapter(() => new Response("Not Found", { status: 404 }));
    expect(await missing.github.fileAt(".dockolin/deploy.yaml", MAIN_SHA)).toBeUndefined();

    const failing = adapter(() => new Response("oops", { status: 502 }));
    const error = await failing.github.fileAt(".dockolin/deploy.yaml", MAIN_SHA).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(String(error)).toContain("HTTP 502");
  });
});
