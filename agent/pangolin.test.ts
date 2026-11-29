import { describe, expect, test } from "bun:test";
import { names } from "./naming";
import { pangolin } from "./pangolin";

// The Pangolin adapter against a fake Integration API: each app's Previews
// get their resources on the app's own Previews site, and on no other
// (BAN-113).

const SITES: Record<string, number> = { "banki-previews": 7, "pop-previews": 8 };

type Call = { method: string; path: string; body: unknown };

const ok = (data: unknown) => Response.json({ data, success: true });

/** The fake org's answer to one call: two sites and two domains, and no resources yet. */
function answer(method: string, path: string): Response {
  const site = /^\/org\/org\/site\/([^/]+)$/.exec(path)?.[1];
  if (site !== undefined) {
    const siteId = SITES[decodeURIComponent(site)];
    return siteId === undefined
      ? new Response("no such site", { status: 404 })
      : ok({ siteId, niceId: site });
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
  if (method === "PUT" && path === "/org/org/public-resource") return ok({ resourceId: 42 });
  return ok({});
}

/** The adapter on the fake org, and every call it made. */
function fakeOrg() {
  const calls: Call[] = [];
  const fetchFn = (url: string, init: RequestInit) => {
    const parsed = new URL(url);
    const method = init.method ?? "GET";
    const path = `${parsed.pathname.replace(/^\/v1/, "")}${parsed.search}`;
    const body: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    return Promise.resolve(answer(method, path));
  };
  const client = pangolin(
    { apiUrl: "https://api.example.com", apiKey: "k", orgId: "org" },
    fetchFn,
  );
  return { client, calls };
}

const route = { service: "web", port: 8080 };

describe("each app's Previews site", () => {
  test("is found by its niceId, and a missing one is named", async () => {
    const { client } = fakeOrg();

    expect(await client.siteId("banki-previews")).toBe(7);
    expect(await client.siteId("pop-previews")).toBe(8);
    expect(client.siteId("nope")).rejects.toThrow(`Can't find the Previews site "nope"`);
  });

  test("is the only site an app's Preview's resource targets", async () => {
    const { client, calls } = fakeOrg();
    const pop = names({ name: "pop", domain: "pop.example.com" });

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
