import { describe, expect, test } from "bun:test";
import { LogOnce, placeLongLivedResources } from "./long-lived-resources";
import { names } from "./naming";
import type { LongLivedHost, RoutedApp } from "./pangolin";
import { PangolinError } from "./pangolin";
import type { PangolinResource } from "./planner";

// The loop's long-lived resource step (BAN-121): each of an app's
// installations gets its resource on the app's long-lived site, made when it
// is missing, and an installation whose resource isn't in place waits.

const pop = names({ name: "pop", domain: "pop.example.com" });
const LONG_LIVED_SITE = 9;

const app = {
  names: pop,
  route: { service: "web", port: 8080 },
  environments: [
    { name: "edge", host: "edge.pop.example.com" },
    { name: "staging", host: "staging.pop.example.com" },
    { name: "demo", host: "demo.pop.example.com" },
    { name: "production", host: "pop.example.com" },
  ],
};

const resource = (
  resourceId: number,
  fullDomain: string,
  overrides: Partial<PangolinResource> = {},
): PangolinResource => ({
  resourceId,
  fullDomain,
  name: "made by hand",
  siteIds: [LONG_LIVED_SITE],
  hasTargets: true,
  ...overrides,
});

/** Edge's resource is the agent's, Staging's host is someone else's, Demo and Production have none. */
const RESOURCES = [
  resource(1, "edge.pop.example.com"),
  resource(2, "staging.pop.example.com", { siteIds: [3] }),
];

/** A fake createLongLived: every call, and a failure for the hosts in `fails`. */
function fakeCreate(fails: Record<string, Error> = {}) {
  const calls: { app: RoutedApp; environment: LongLivedHost; orphans: number[] }[] = [];
  const createLongLived = (routed: RoutedApp, environment: LongLivedHost, orphans: number[]) => {
    calls.push({ app: routed, environment, orphans });
    const failure = fails[environment.host];
    return failure === undefined ? Promise.resolve() : Promise.reject(failure);
  };
  return { calls, createLongLived };
}

const place = (createLongLived: ReturnType<typeof fakeCreate>["createLongLived"]) =>
  placeLongLivedResources({
    app,
    siteId: LONG_LIVED_SITE,
    resources: RESOURCES,
    createLongLived,
  });

describe("the loop's long-lived resources", () => {
  test("are made for the installations that have none, on the app's long-lived site", async () => {
    const { calls, createLongLived } = fakeCreate();

    const placed = await place(createLongLived);

    expect(calls.map((call) => call.environment.name)).toEqual(["demo", "production"]);
    expect(calls[0]?.app).toEqual({ names: pop, route: app.route, siteId: LONG_LIVED_SITE });
    expect(placed.made).toEqual([
      "pop-demo: made its Pangolin resource at demo.pop.example.com, on site pop-long-lived",
      "pop-production: made its Pangolin resource at pop.example.com, on site pop-long-lived",
    ]);
  });

  test("let an installation wait when someone else's resource holds its host, but not one owned or made this loop", async () => {
    const { createLongLived } = fakeCreate();

    const placed = await place(createLongLived);

    expect([...placed.waiting]).toEqual(["staging"]);
    expect(placed.held).toEqual([
      "pop-staging: staging.pop.example.com is held by the Pangolin resource made by hand (2), which the agent doesn't own, so the installation waits",
    ]);
    expect(placed.failed).toEqual([]);
  });

  test("let an installation wait when its create fails, as held when another org holds its host", async () => {
    const { createLongLived } = fakeCreate({
      "demo.pop.example.com": new PangolinError("taken", 409),
      "pop.example.com": new Error("Pangolin is down"),
    });

    const placed = await place(createLongLived);

    expect([...placed.waiting].toSorted()).toEqual(["demo", "production", "staging"]);
    expect(placed.held).toContain(
      "pop-demo: demo.pop.example.com is held by a Pangolin resource of another org, which the agent doesn't own, so the installation waits",
    );
    expect(placed.failed).toEqual([
      "pop-production: couldn't make its Pangolin resource at pop.example.com, so it waits: Pangolin is down",
    ]);
    expect(placed.made).toEqual([]);
  });

  test("log a held host once while it lasts, not on every loop, and again once it comes back", async () => {
    const { createLongLived } = fakeCreate();
    const logged: string[] = [];
    const once = new LogOnce((line) => logged.push(line));
    const loop = async (held: boolean) => {
      const placed = await placeLongLivedResources({
        app,
        siteId: LONG_LIVED_SITE,
        resources: held ? RESOURCES : [RESOURCES[0] ?? resource(1, "")],
        createLongLived,
      });
      for (const line of placed.held) once.note(line);
      once.next();
    };

    await loop(true);
    await loop(true);
    await loop(true);
    expect(logged).toHaveLength(1);

    await loop(false);
    await loop(true);
    expect(logged).toHaveLength(2);
  });
});

describe("a message logged once", () => {
  test("is logged on the first loop that notes it, and not while each loop after notes it again", () => {
    const logged: string[] = [];
    const once = new LogOnce((line) => logged.push(line));

    once.note("a");
    once.note("a");
    once.next();
    once.note("a");
    once.note("b");
    once.next();
    once.next();
    once.note("a");

    expect(logged).toEqual(["a", "b", "a"]);
  });
});
