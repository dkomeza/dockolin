import { describe, expect, test } from "bun:test";
import { names } from "./naming";
import { isStale, type ListedTarget, pangolin } from "./pangolin";
import { isRecord } from "./parse";

// The Pangolin adapter against a fake Integration API: each app's Previews
// get their resources on the app's own Previews site, and on no other
// (BAN-113); the agent makes each app's sites, and re-keys them (BAN-121),
// and each long-lived installation's resource on the app's long-lived site.

type Call = { method: string; path: string; body: unknown };
type FakeSite = { siteId: number; niceId: string; type: string; newtId: string | null };

const ok = (data: unknown, status = 200) => Response.json({ data, success: true }, { status });

/** The message a promise is rejected with, or undefined when it resolves. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

/** Pangolin answering a site's create without its Newt's ID or secret. */
const createdWithoutNewt = () => Promise.resolve(ok({ siteId: 3, niceId: "x" }, 201));

/**
 * A fake org: two sites and two domains, and no resources yet. A created
 * site is the next ID, with its Newt's ID and secret made up by the fake, as
 * Pangolin makes them up.
 */
function fakeOrg(options: { resourceTaken?: boolean; targetFails?: boolean } = {}) {
  const sites = new Map<string, FakeSite>([
    ["banki-previews", { siteId: 7, niceId: "banki-previews", type: "newt", newtId: "n7" }],
    ["pop-previews", { siteId: 8, niceId: "pop-previews", type: "newt", newtId: "n8" }],
  ]);
  const calls: Call[] = [];

  function answer(method: string, path: string, body: unknown): Response {
    const site = /^\/org\/org\/site\/([^/]+)$/.exec(path)?.[1];
    if (method === "GET" && site !== undefined) {
      const found = sites.get(decodeURIComponent(site));
      return found === undefined
        ? Response.json(
            { data: null, success: false, error: true, message: "Site not found", status: 404 },
            { status: 404 },
          )
        : ok({ ...found, name: found.niceId, online: false });
    }
    if (method === "PUT" && path === "/org/org/site") {
      const niceId = isRecord(body) && typeof body.niceId === "string" ? body.niceId : "";
      if (sites.has(niceId)) return new Response("Nice ID taken", { status: 409 });
      const created = { siteId: 20 + sites.size, niceId, type: "newt", newtId: `id-${niceId}` };
      sites.set(niceId, created);
      return ok({ ...created, name: niceId, secret: `secret-${niceId}` }, 201);
    }
    if (method === "POST" && path.startsWith("/re-key/")) return ok({});
    if (method === "PUT" && /^\/public-resource\/\d+\/target$/.test(path) && options.targetFails) {
      return new Response("Site not found", { status: 404 });
    }
    const deleted = /^\/site\/(\d+)$/.exec(path)?.[1];
    if (method === "DELETE" && deleted !== undefined) {
      return [...sites.values()].some((found) => found.siteId === Number(deleted))
        ? ok(null)
        : Response.json(
            { data: null, success: false, error: true, message: "Site not found", status: 404 },
            { status: 404 },
          );
    }
    if (method === "GET" && path === "/public-resource/42/targets") {
      return ok({
        targets: [{ targetId: 5, siteId: 9, ip: "pop-edge-web-1", port: 8080, method: "http" }],
        pagination: { total: 1, limit: 1000, offset: 0 },
      });
    }
    if (path.startsWith("/org/org/public-resources")) {
      return ok({ resources: [], pagination: { total: 0, pageSize: 100 } });
    }
    if (path === "/org/org/domains") {
      return ok({
        domains: [
          { baseDomain: "banki.dkomeza.com", domainId: "d-banki" },
          { baseDomain: "pop.example.com", domainId: "d-pop" },
        ],
      });
    }
    if (method === "PUT" && path === "/org/org/public-resource") {
      return options.resourceTaken === true
        ? new Response("Resource with that domain already exists", { status: 409 })
        : ok({ resourceId: 42 }, 201);
    }
    return ok({});
  }

  const fetchFn = (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const method = init.method ?? "GET";
    const path = `${parsed.pathname.replace(/^\/v1/, "")}${parsed.search}`;
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    return Promise.resolve(answer(method, path, body));
  };
  const client = pangolin(
    { apiUrl: "https://api.example.com", apiKey: "k", orgId: "org" },
    fetchFn,
  );
  return { client, calls, sites };
}

const route = { service: "web", port: 8080 };
const pop = names({ name: "pop", domain: "pop.example.com" });

describe("each app's sites", () => {
  test("are found by their niceId, with their Newt's ID", async () => {
    const { client } = fakeOrg();

    expect(await client.site("banki-previews")).toEqual({
      siteId: 7,
      niceId: "banki-previews",
      type: "newt",
      newtId: "n7",
    });
  });

  test("are missing, not an error, when the org has no site of that niceId", async () => {
    const { client } = fakeOrg();

    expect(await client.site("pop-long-lived")).toBeUndefined();
  });

  test("are made as Newt sites, named and niceId'd alike, with nothing else in the body", async () => {
    const { client, calls } = fakeOrg();

    const made = await client.createSite("pop-long-lived");

    expect(calls.at(-1)).toEqual({
      method: "PUT",
      path: "/org/org/site",
      body: { name: "pop-long-lived", niceId: "pop-long-lived", type: "newt" },
    });
    // The only answer that ever holds the Newt's secret.
    expect(made).toEqual({
      siteId: 22,
      newtId: "id-pop-long-lived",
      secret: "secret-pop-long-lived",
    });
  });

  test("refuse a create answer without the Newt's ID or secret", async () => {
    const client = pangolin(
      { apiUrl: "https://api.example.com", apiKey: "k", orgId: "org" },
      createdWithoutNewt,
    );

    expect(await rejection(client.createSite("x"))).toContain("newtId");
  });

  test("are re-keyed with a secret the agent chooses, disconnecting the Newt that had the old one", async () => {
    const { client, calls } = fakeOrg();

    await client.reKeySite(7, "a-new-secret");

    expect(calls.at(-1)).toEqual({
      method: "POST",
      path: "/re-key/7/regenerate-site-secret",
      body: { type: "newt", secret: "a-new-secret", disconnect: true },
    });
  });

  test("are deleted by their ID alone, leaving their resources to be deleted first (BAN-119)", async () => {
    const { client, calls } = fakeOrg();

    await client.deleteSite(7);

    // `deleteResources=true` is refused to an API key.
    expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/site/7", body: undefined });
  });

  test("are already deleted, not an error, when Pangolin has no such site", async () => {
    const { client } = fakeOrg();

    expect(await rejection(client.deleteSite(99))).toBeUndefined();
  });
});

describe("each app's Previews site", () => {
  test("is the only site an app's Preview's resource targets", async () => {
    const { client, calls } = fakeOrg();

    await client.createOrKeep({ names: pop, route, siteId: 8 }, 12);

    expect(calls.find((call) => call.path === "/org/org/public-resource")?.body).toEqual({
      name: "pop-pr-12",
      mode: "http",
      domainId: "d-pop",
      subdomain: "pr-12",
    });
    expect(calls.find((call) => call.path === "/public-resource/42/target")?.body).toEqual({
      siteId: 8,
      ip: "pop-pr-12-web-1",
      port: 8080,
      method: "http",
    });
  });
});

/** The health check fields of a target at `ip`, port 8080, checking /api/health. */
const hc = (ip: string) => ({
  hcEnabled: true,
  hcMode: "http",
  hcScheme: "http",
  hcMethod: "GET",
  hcHostname: ip,
  hcPort: 8080,
  hcPath: "/api/health",
  hcInterval: 30,
  hcUnhealthyInterval: 30,
  hcTimeout: 5,
});

/** The body of the target the agent made. */
const target = (calls: { path: string; body?: unknown }[]) =>
  calls.find((call) => call.path === "/public-resource/42/target")?.body;

describe("a resource's health check", () => {
  const healthChecked = { ...route, health: "/api/health" };

  test("asks a Preview's routed container for route.health, with every field Pangolin needs to send it to Newt", async () => {
    const { client, calls } = fakeOrg();

    await client.createOrKeep({ names: pop, route: healthChecked, siteId: 8 }, 12);

    expect(target(calls)).toEqual({
      siteId: 8,
      ip: "pop-pr-12-web-1",
      port: 8080,
      method: "http",
      ...hc("pop-pr-12-web-1"),
    });
  });

  test("asks an installation's routed container for it the same way", async () => {
    const { client, calls } = fakeOrg();

    await client.createLongLived(
      { names: pop, route: healthChecked, siteId: 9 },
      { name: "edge", host: "edge.pop.example.com" },
      [],
    );

    expect(target(calls)).toEqual({
      siteId: 9,
      ip: "pop-edge-web-1",
      port: 8080,
      method: "http",
      ...hc("pop-edge-web-1"),
    });
  });

  test("is left out without route.health, so an older Pangolin isn't sent fields it would refuse", async () => {
    const { client, calls } = fakeOrg();

    await client.createOrKeep(
      { names: pop, route: { ...route, health: undefined }, siteId: 8 },
      12,
    );

    expect(target(calls)).toEqual({ siteId: 8, ip: "pop-pr-12-web-1", port: 8080, method: "http" });
  });
});

/** Edge's target as Pangolin lists it, with `fields` over its own. */
const listedEdge = (fields: Record<string, unknown>): ListedTarget => ({
  targetId: 5,
  siteId: 9,
  fields: { targetId: 5, siteId: 9, ip: "pop-edge-web-1", port: 8080, method: "http", ...fields },
});

describe("a resource's target", () => {
  const edge = { siteId: 9, ip: "pop-edge-web-1", port: 8080, health: undefined };
  test("is listed with its ID, its site and every field Pangolin lists", async () => {
    const { client } = fakeOrg();

    expect(await client.targets(42)).toEqual([listedEdge({})]);
  });

  test("is updated in place, with its health check, or with it off", async () => {
    const { client, calls } = fakeOrg();

    await client.updateTarget(5, { ...edge, health: "/api/health" });
    await client.updateTarget(5, edge);

    expect(calls).toEqual([
      {
        method: "POST",
        path: "/target/5",
        body: {
          siteId: 9,
          ip: "pop-edge-web-1",
          port: 8080,
          method: "http",
          ...hc("pop-edge-web-1"),
        },
      },
      {
        method: "POST",
        path: "/target/5",
        body: { siteId: 9, ip: "pop-edge-web-1", port: 8080, method: "http", hcEnabled: false },
      },
    ]);
  });

  test("is stale when it routes to another container, port or method", () => {
    expect(isStale(listedEdge({}), edge)).toBe(false);
    expect(isStale(listedEdge({ ip: "pop-edge-api-1" }), edge)).toBe(true);
    expect(isStale(listedEdge({ port: 3000 }), edge)).toBe(true);
    expect(isStale(listedEdge({ method: "https" }), edge)).toBe(true);
  });

  test("is stale when its health check isn't route.health's, every field of it", () => {
    const checked = { ...edge, health: "/api/health" };

    expect(isStale(listedEdge(hc("pop-edge-web-1")), checked)).toBe(false);
    expect(isStale(listedEdge({}), checked)).toBe(true);
    expect(isStale(listedEdge({ ...hc("pop-edge-web-1"), hcPath: "/health" }), checked)).toBe(true);
    expect(isStale(listedEdge({ ...hc("pop-edge-web-1"), hcHostname: "old-1" }), checked)).toBe(
      true,
    );
    expect(isStale(listedEdge({ ...hc("pop-edge-web-1"), hcInterval: null }), checked)).toBe(true);
  });

  test("without route.health, is stale only while a check is on, however Pangolin lists one that is off", () => {
    expect(isStale(listedEdge({ hcEnabled: false, hcPath: "/x" }), edge)).toBe(false);
    expect(isStale(listedEdge({ hcEnabled: null }), edge)).toBe(false);
    expect(isStale(listedEdge({ hcEnabled: true, hcPath: "/x" }), edge)).toBe(true);
  });
});

describe("a long-lived installation's resource", () => {
  const app = { names: pop, route, siteId: 9 };

  test("is HTTP at its host, with SSO off, targeting its routed container on the app's long-lived site", async () => {
    const { client, calls } = fakeOrg();

    await client.createLongLived(app, { name: "edge", host: "edge.pop.example.com" }, []);

    expect(calls.filter((call) => call.method !== "GET")).toEqual([
      {
        method: "PUT",
        path: "/org/org/public-resource",
        body: { name: "pop-edge", mode: "http", domainId: "d-pop", subdomain: "edge" },
      },
      { method: "POST", path: "/public-resource/42", body: { sso: false } },
      {
        method: "PUT",
        path: "/public-resource/42/target",
        body: { siteId: 9, ip: "pop-edge-web-1", port: 8080, method: "http" },
      },
    ]);
  });

  test("at the app's domain itself has no subdomain, which Pangolin takes as the domain's apex", async () => {
    const { client, calls } = fakeOrg();

    await client.createLongLived(app, { name: "production", host: "pop.example.com" }, []);

    expect(calls.find((call) => call.path === "/org/org/public-resource")?.body).toEqual({
      name: "pop-production",
      mode: "http",
      domainId: "d-pop",
    });
  });

  test("replaces an orphan an earlier, cut-short create left at its host", async () => {
    const { client, calls } = fakeOrg();

    await client.createLongLived(app, { name: "edge", host: "edge.pop.example.com" }, [31]);

    expect(calls.filter((call) => call.method !== "GET").map((call) => call.method)).toEqual([
      "DELETE",
      "PUT",
      "POST",
      "PUT",
    ]);
    expect(calls.find((call) => call.method === "DELETE")?.path).toBe("/public-resource/31");
  });

  test("is deleted again when it can't be finished, so no half-made resource holds the host", async () => {
    const { client, calls } = fakeOrg({ targetFails: true });

    const failed = await rejection(
      client.createLongLived(app, { name: "edge", host: "edge.pop.example.com" }, []),
    );

    expect(failed).toContain("HTTP 404");
    expect(calls.map((call) => `${call.method} ${call.path}`).slice(-3)).toEqual([
      "POST /public-resource/42",
      "PUT /public-resource/42/target",
      "DELETE /public-resource/42",
    ]);
  });

  test("says when another org's resource holds its host", async () => {
    const { client } = fakeOrg({ resourceTaken: true });

    expect(
      await rejection(
        client.createLongLived(app, { name: "edge", host: "edge.pop.example.com" }, []),
      ),
    ).toContain("edge.pop.example.com is taken by a Pangolin resource the agent doesn't own");
  });
});
