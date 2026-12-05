import { describe, expect, test } from "bun:test";
import { names } from "./naming";
import type { ListedTarget, RoutedTarget } from "./pangolin";
import { PangolinError } from "./pangolin";
import type { PangolinResource } from "./planner";
import { ownedRoutedResources, updateRoutedTargets } from "./routed-targets";

// The loop's target step: every target of a resource the agent owns routes,
// and checks its health, as the app's deploy config says now, updated in
// place when it doesn't.

const pop = names({ name: "pop", domain: "pop.example.com" });
const SITE_IDS = { previews: 8, longLived: 9 };

const app = (health?: string) => ({
  names: pop,
  route: { service: "web", port: 8080, health },
  environments: [
    { name: "edge", host: "edge.pop.example.com" },
    { name: "production", host: "pop.example.com" },
  ],
});

const resource = (
  resourceId: number,
  fullDomain: string,
  siteIds: number[],
  overrides: Partial<PangolinResource> = {},
): PangolinResource => ({
  resourceId,
  fullDomain,
  name: "made by hand",
  siteIds,
  hasTargets: siteIds.length > 0,
  ...overrides,
});

/** PR 12's, Slug demo's and Edge's resources are the agent's; the rest aren't, or are orphans. */
const RESOURCES = [
  resource(1, "pr-12.pop.example.com", [8]),
  resource(2, "demo.pop.example.com", [8]),
  resource(3, "edge.pop.example.com", [9]),
  // An orphan, cut short before its target: the planners' to replace.
  resource(4, "pr-13.pop.example.com", [], { name: "pop-pr-13" }),
  // Production's host, held by someone else's resource on another site.
  resource(5, "pop.example.com", [3]),
  // Another app's.
  resource(6, "pr-12.banki.dkomeza.com", [7]),
];

describe("the resources whose targets the agent keeps", () => {
  test("are every Preview's and installation's it owns, each routed to its own container", () => {
    expect(ownedRoutedResources({ app: app(), siteIds: SITE_IDS, resources: RESOURCES })).toEqual([
      {
        project: "pop-pr-12",
        resourceId: 1,
        target: { siteId: 8, ip: "pop-pr-12-web-1", port: 8080, health: undefined },
      },
      {
        project: "pop-slug-demo",
        resourceId: 2,
        target: { siteId: 8, ip: "pop-slug-demo-web-1", port: 8080, health: undefined },
      },
      {
        project: "pop-edge",
        resourceId: 3,
        target: { siteId: 9, ip: "pop-edge-web-1", port: 8080, health: undefined },
      },
    ]);
  });
});

/** A target as Pangolin lists it, routing to `ip` on site `siteId`, with no health check. */
const listed = (targetId: number, siteId: number, ip: string): ListedTarget => ({
  targetId,
  siteId,
  fields: { targetId, siteId, ip, port: 8080, method: "http", hcEnabled: false },
});

/** A fake Pangolin: each resource's targets, every update, and a failure for the resources in `fails`. */
function fakeTargets(byResource: Record<number, ListedTarget[]>, fails: number[] = []) {
  const updates: { targetId: number; target: RoutedTarget }[] = [];
  return {
    updates,
    targets: (resourceId: number) =>
      fails.includes(resourceId)
        ? Promise.reject(new PangolinError("Pangolin GET: HTTP 403 Forbidden", 403))
        : Promise.resolve(byResource[resourceId] ?? []),
    updateTarget: (targetId: number, target: RoutedTarget) => {
      updates.push({ targetId, target });
      return Promise.resolve();
    },
  };
}

describe("each resource's target", () => {
  test("is left alone when it routes as the config says", async () => {
    const fake = fakeTargets({
      1: [listed(11, 8, "pop-pr-12-web-1")],
      2: [listed(12, 8, "pop-slug-demo-web-1")],
      3: [listed(13, 9, "pop-edge-web-1")],
    });

    const done = await updateRoutedTargets({
      app: app(),
      siteIds: SITE_IDS,
      resources: RESOURCES,
      ...fake,
    });

    expect(fake.updates).toEqual([]);
    expect(done).toEqual({ updated: [], failed: [] });
  });

  test("gets route.health's check, in place, once the config sets it", async () => {
    const fake = fakeTargets({
      1: [listed(11, 8, "pop-pr-12-web-1")],
      3: [listed(13, 9, "pop-edge-web-1")],
    });

    const done = await updateRoutedTargets({
      app: app("/api/health"),
      siteIds: SITE_IDS,
      resources: RESOURCES,
      ...fake,
    });

    expect(fake.updates).toEqual([
      {
        targetId: 11,
        target: { siteId: 8, ip: "pop-pr-12-web-1", port: 8080, health: "/api/health" },
      },
      {
        targetId: 13,
        target: { siteId: 9, ip: "pop-edge-web-1", port: 8080, health: "/api/health" },
      },
    ]);
    expect(done.updated).toEqual([
      "pop-pr-12: updated its Pangolin target to pop-pr-12-web-1:8080, checking /api/health",
      "pop-edge: updated its Pangolin target to pop-edge-web-1:8080, checking /api/health",
    ]);
  });

  test("follows a changed route.service, and leaves a target on another site alone", async () => {
    const fake = fakeTargets({
      3: [listed(13, 9, "pop-edge-api-1"), listed(14, 3, "somewhere-else")],
    });

    const done = await updateRoutedTargets({
      app: app(),
      siteIds: SITE_IDS,
      resources: RESOURCES,
      ...fake,
    });

    expect(fake.updates.map((update) => update.targetId)).toEqual([13]);
    expect(done.updated).toEqual([
      "pop-edge: updated its Pangolin target to pop-edge-web-1:8080, with no health check",
    ]);
  });

  test("that can't be read is logged, and the other resources' are still updated", async () => {
    const fake = fakeTargets({ 3: [listed(13, 9, "pop-edge-api-1")] }, [1]);

    const done = await updateRoutedTargets({
      app: app(),
      siteIds: SITE_IDS,
      resources: RESOURCES,
      ...fake,
    });

    expect(fake.updates.map((update) => update.targetId)).toEqual([13]);
    expect(done.failed).toEqual([
      "pop-pr-12: couldn't update its Pangolin resource's target, so it routes as before: Pangolin GET: HTTP 403 Forbidden",
    ]);
  });
});
