import { ConfigError } from "./config";
import type { LongLivedAction } from "./long-lived-planner";
import { keyOf, type PreviewKey } from "./naming";
import type { Action, PlanParts } from "./planner";
import type { SlugAction } from "./slug-planner";

// Runs every app's three pools' plans in order, one action at a time. A
// failed action is logged and the rest go on: the next loop observes again
// and retries whatever is still wrong.

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * An action of any pool: a PR Preview's (planner.ts), a Slug Preview's
 * (slug-planner.ts) or a Long-lived installation's (long-lived-planner.ts).
 */
export type AnyAction = Action | SlugAction | LongLivedAction;

/** An action of one app's: `app` is its name (installed.ts). */
export type AppAction = AnyAction & { app: string };

export type Pool = "pr" | "slug";

/** A pool that plans nothing this loop. */
export const NO_PLAN: PlanParts<never> = { upkeep: [], deploys: [] };

/**
 * One pool's observations, or undefined when reading them failed: that is
 * logged, and only that pool sits this loop out, untouched, while the other
 * plans and acts as usual. A broken setting still stops the agent.
 */
export async function orSkip<T>(pool: string, read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    console.error(
      `${pool}: couldn't observe them, so they wait for the next loop: ${errorText(error)}`,
    );
    return undefined;
  }
}

/**
 * The pools' plans as one: every upkeep first, then a Long-lived
 * installation's deploy, which always goes first (ADR-0017), then the
 * deploys of the Preview pool whose `turn` it is, then the other's. The loop
 * runs at most one deploy, so when both Preview pools have one waiting, and
 * no Long-lived one goes first, the turn passes to the other pool for the
 * next loop, and a pool with a steady stream of deploys can't starve the
 * other's. Otherwise the turn stays put.
 */
export function orderPlans(
  pr: PlanParts<Action>,
  slug: PlanParts<SlugAction>,
  turn: Pool,
  longLived: PlanParts<LongLivedAction> = NO_PLAN,
): {
  actions: AnyAction[];
  turn: Pool;
  upkeep: AnyAction[];
  longLivedDeploys: AnyAction[];
  previewDeploys: AnyAction[];
} {
  const previewDeploys: AnyAction[] =
    turn === "pr" ? [...pr.deploys, ...slug.deploys] : [...slug.deploys, ...pr.deploys];
  const both = longLived.deploys.length === 0 && pr.deploys.length > 0 && slug.deploys.length > 0;
  const upkeep = [...longLived.upkeep, ...pr.upkeep, ...slug.upkeep];
  return {
    actions: [...upkeep, ...longLived.deploys, ...previewDeploys],
    turn: both ? (turn === "pr" ? "slug" : "pr") : turn,
    upkeep,
    longLivedDeploys: longLived.deploys,
    previewDeploys,
  };
}

/** One app's plan, ordered: see {@link orderPlans}. */
export type AppPlan = Pick<
  ReturnType<typeof orderPlans>,
  "upkeep" | "longLivedDeploys" | "previewDeploys"
>;

const tag = (app: string, actions: AnyAction[]): AppAction[] =>
  actions.map((action) => ({ ...action, app }));

/**
 * Every app's plan as one: every app's upkeep first, then the long-lived
 * deploys, then the Previews', each starting with app number `turn`, in the
 * order the GitHub App's installation lists their repos. The loop runs at
 * most one deploy, so when more than one app has one waiting, the turn
 * passes to the next app, and no app's stream of deploys starves another's.
 */
export function orderApps(
  plans: { app: string; plan: AppPlan }[],
  turn: number,
): { actions: AppAction[]; turn: number } {
  const count = plans.length;
  const start = count === 0 ? 0 : turn % count;
  const rotated = [...plans.slice(start), ...plans.slice(0, start)];
  const waiting = plans.filter(
    ({ plan }) => plan.longLivedDeploys.length > 0 || plan.previewDeploys.length > 0,
  );
  return {
    actions: [
      ...plans.flatMap(({ app, plan }) => tag(app, plan.upkeep)),
      ...rotated.flatMap(({ app, plan }) => tag(app, plan.longLivedDeploys)),
      ...rotated.flatMap(({ app, plan }) => tag(app, plan.previewDeploys)),
    ],
    turn: waiting.length > 1 ? start + 1 : start,
  };
}

/** The Preview whose room a removal or teardown frees, if it is one. */
function freedBy(action: AnyAction): PreviewKey | undefined {
  if (action.kind === "teardown") return keyOf(action.project);
  if (action.kind === "remove") return keyOf(action);
  return undefined;
}

export async function runActions<A extends AnyAction>(
  actions: A[],
  summary: (action: A) => string,
  execute: (action: A) => Promise<void>,
): Promise<void> {
  // A deploy names the Previews of its own pool whose removal or teardown the
  // cap counts on (the planners' arithmetic): PR numbers or Slugs, which
  // never collide within an app; another app's are its own. Should one of
  // those fail, the deploy would go over the cap, so it waits for the next
  // loop. Any other failure leaves room enough, so a stuck cleanup can't hold
  // every deploy back.
  const failed = new Set<string>();
  const scoped = (action: A, key: PreviewKey) =>
    `${"app" in action && typeof action.app === "string" ? action.app : ""}\0${typeof key}:${key}`;
  for (const action of actions) {
    // A Long-lived installation's deploy counts on no Preview: it has no cap.
    const needs: PreviewKey[] = action.kind === "deploy" && "needs" in action ? action.needs : [];
    const missing = needs.filter((key) => failed.has(scoped(action, key)));
    if (missing.length > 0) {
      const whose = typeof missing[0] === "number" ? "PR" : "Slug";
      console.error(
        `${summary(action)} skipped: it counted on the Preview of ${whose} ${missing.join(", ")} being gone`,
      );
      break;
    }
    console.log(summary(action));
    try {
      await execute(action);
    } catch (error) {
      console.error(`${summary(action)} failed: ${errorText(error)}`);
      const freed = freedBy(action);
      if (freed !== undefined) failed.add(scoped(action, freed));
    }
    // A deploy takes a while, and what it was planned from may have moved on.
    if (action.kind === "deploy") break;
  }
}
