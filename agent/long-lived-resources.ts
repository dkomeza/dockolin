import { longLivedResourceAt } from "./long-lived-planner";
import type { Names } from "./naming";
import { type LongLivedHost, PangolinError, type RoutedApp } from "./pangolin";
import type { PangolinResource } from "./planner";

// The loop's long-lived resource step (BAN-121): before the planners run,
// each of an app's long-lived installations gets its Pangolin resource, made
// on the app's long-lived site when it is missing. An installation whose
// resource isn't in place by then waits this loop, untouched. A resource is
// never deleted here, not even when its environment leaves the config.

/** What the step needs of an app: its names, its route, and its installations' hosts. */
export type LongLivedResourcesApp = {
  names: Names;
  route: RoutedApp["route"];
  environments: LongLivedHost[];
};

export type PlacedResources = {
  /** The installations that wait this loop. */
  waiting: Set<string>;
  /** Hosts held by a resource the agent doesn't own: logged once while they last. */
  held: string[];
  /** Resources made this loop. */
  made: string[];
  /** Resources that couldn't be made this loop, for a reason other than a held host. */
  failed: string[];
};

/** The message for a host held by a resource the agent doesn't own: the same on every loop it lasts. */
const held = (project: string, host: string, holder: string) =>
  `${project}: ${host} is held by ${holder}, which the agent doesn't own, so the installation waits`;

/**
 * Places each installation's resource, as the top of this file says:
 * long-lived-planner.ts's longLivedResourceAt decides which are the agent's,
 * and `createLongLived` (pangolin.ts's, in the agent) makes a missing one,
 * after deleting the orphans at its host. A host held by a resource the agent
 * doesn't own, on another site or (a 409 on create) in another org, makes
 * its installation wait, and so does a create that fails otherwise.
 */
export async function placeLongLivedResources(input: {
  app: LongLivedResourcesApp;
  /** The app's long-lived site's numeric ID. */
  siteId: number;
  /** Every resource of the org, as this loop read them. */
  resources: PangolinResource[];
  createLongLived: (app: RoutedApp, environment: LongLivedHost, orphans: number[]) => Promise<void>;
}): Promise<PlacedResources> {
  const { app, siteId } = input;
  const placed: PlacedResources = { waiting: new Set(), held: [], made: [], failed: [] };
  const routed: RoutedApp = { names: app.names, route: app.route, siteId };
  for (const environment of app.environments) {
    const project = app.names.longLivedProject(environment.name);
    const state = longLivedResourceAt(input.resources, siteId, app.names, environment);
    if (state.kind === "owned") continue;
    if (state.kind === "taken") {
      placed.waiting.add(environment.name);
      placed.held.push(
        held(
          project,
          environment.host,
          `the Pangolin resource ${state.name} (${state.resourceId})`,
        ),
      );
      continue;
    }
    try {
      await input.createLongLived(routed, environment, state.orphans);
      placed.made.push(
        `${project}: made its Pangolin resource at ${environment.host}, on site ${app.names.longLivedSite}`,
      );
    } catch (error) {
      placed.waiting.add(environment.name);
      if (error instanceof PangolinError && error.status === 409) {
        placed.held.push(held(project, environment.host, "a Pangolin resource of another org"));
      } else {
        placed.failed.push(
          `${project}: couldn't make its Pangolin resource at ${environment.host}, so it waits: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  return placed;
}

/**
 * Logs each message once while it lasts: a message noted in a loop is
 * logged only when the loop before didn't note it too. So a refusal that
 * holds for hours is logged once, and again only after it went away and
 * came back.
 */
export class LogOnce {
  private before = new Set<string>();
  private now = new Set<string>();

  constructor(private readonly log: (line: string) => void) {}

  /** Notes `message` for this loop, logging it unless the last loop noted it too. */
  note(message: string): void {
    if (!this.before.has(message) && !this.now.has(message)) this.log(message);
    this.now.add(message);
  }

  /** Ends a loop: what it noted is what the next loop's notes are checked against. */
  next(): void {
    this.before = this.now;
    this.now = new Set();
  }
}
