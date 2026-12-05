import { longLivedResourceAt } from "./long-lived-planner";
import type { Names } from "./naming";
import {
  isStale,
  type ListedTarget,
  type LongLivedHost,
  type RoutedApp,
  type RoutedTarget,
} from "./pangolin";
import { ownedResources, type PangolinResource } from "./planner";
import { ownedSlugResources } from "./slug-planner";

// The loop's target step: each resource the agent made routes where the
// app's deploy config says, now. A resource's target is set when the agent
// makes it, from `route`, so a later change to `route.service`, `route.port`
// or `route.health` would otherwise reach only resources made after it. Every
// target of a resource the agent owns, on the app's own site, that routes or
// checks its health otherwise is updated in place, so its host stays up.
// `route.health` is the record: without it, a check is turned off, even one
// turned on by hand.

/** What the step needs of an app: its names, its route, and its installations' hosts. */
export type RoutedTargetsApp = {
  names: Names;
  route: RoutedApp["route"];
  environments: LongLivedHost[];
};

/** A resource the agent owns, by its project's name, and where its targets should route. */
type Owned = { project: string; resourceId: number; target: RoutedTarget };

/**
 * Each resource the agent owns of the app, as the planners decide it: every
 * PR and Slug Preview's on its Previews site, and every installation's on its
 * long-lived site. Orphans, which have no target, are left to the planners.
 */
export function ownedRoutedResources(input: {
  app: RoutedTargetsApp;
  siteIds: { previews: number; longLived: number };
  resources: PangolinResource[];
}): Owned[] {
  const { app, siteIds, resources } = input;
  const { names, route } = app;
  const at = (siteId: number, ip: string): RoutedTarget => ({
    siteId,
    ip,
    port: route.port,
    health: route.health,
  });
  const previews = [
    ...ownedResources(resources, siteIds.previews, names).map((owned) => ({
      ...owned,
      key: owned.pr,
    })),
    ...ownedSlugResources(resources, siteIds.previews, names).map((owned) => ({
      ...owned,
      key: owned.slug,
    })),
  ].flatMap(({ key, resourceId, orphan }): Owned[] =>
    orphan
      ? []
      : [
          {
            project: names.projectName(key),
            resourceId,
            target: at(siteIds.previews, names.containerName(key, route.service)),
          },
        ],
  );
  const installations = app.environments.flatMap((environment): Owned[] => {
    const state = longLivedResourceAt(resources, siteIds.longLived, names, environment);
    return state.kind === "owned"
      ? [
          {
            project: names.longLivedProject(environment.name),
            resourceId: state.resourceId,
            target: at(
              siteIds.longLived,
              names.longLivedContainer(environment.name, route.service),
            ),
          },
        ]
      : [];
  });
  return [...previews, ...installations];
}

export type UpdatedTargets = {
  /** Targets updated this loop. */
  updated: string[];
  /** Resources whose targets couldn't be read or updated this loop. */
  failed: string[];
};

/**
 * Updates every stale target of the app's resources, as the top of this file
 * says. A resource whose targets can't be read or updated is logged and left
 * as it is, still routing, until a later loop.
 */
export async function updateRoutedTargets(input: {
  app: RoutedTargetsApp;
  siteIds: { previews: number; longLived: number };
  /** Every resource of the org, as this loop read them. */
  resources: PangolinResource[];
  targets: (resourceId: number) => Promise<ListedTarget[]>;
  updateTarget: (targetId: number, target: RoutedTarget) => Promise<void>;
}): Promise<UpdatedTargets> {
  const done: UpdatedTargets = { updated: [], failed: [] };
  for (const { project, resourceId, target } of ownedRoutedResources(input)) {
    try {
      const stale = (await input.targets(resourceId)).filter(
        (listed) => listed.siteId === target.siteId && isStale(listed, target),
      );
      for (const listed of stale) {
        await input.updateTarget(listed.targetId, target);
        done.updated.push(
          `${project}: updated its Pangolin target to ${target.ip}:${target.port}, ${target.health === undefined ? "with no health check" : `checking ${target.health}`}`,
        );
      }
    } catch (error) {
      done.failed.push(
        `${project}: couldn't update its Pangolin resource's target, so it routes as before: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return done;
}
