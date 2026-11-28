import { shortSha } from "./naming";

// Whether the agent rebuilds itself (ADR-0009, BAN-111): it runs the commit
// the helper built it from, and when the agent repo's `main` is any other
// commit, it moves onto `main`. Everything in this repo is the agent, so
// every change counts. It is pure: clone.ts observes, this decides, helper.ts
// acts.

export type UpdateCheck = {
  /** The commit the running agent was built from (DOCKOLIN_COMMIT), empty when started by hand. */
  running: string;
  /** The `main` the clone has just fetched. */
  main: string;
  /** The `main` commits whose update failed since this agent started. */
  failed: ReadonlySet<string>;
};

export type UpdateDecision =
  | { kind: "current" }
  /** That `main` failed once already, so it waits for the next one, or a restart. */
  | { kind: "failed-before" }
  | { kind: "update"; why: string };

export function updateDecision(check: UpdateCheck): UpdateDecision {
  if (check.running === check.main) return { kind: "current" };
  if (check.failed.has(check.main)) return { kind: "failed-before" };
  // Whatever a person starts converges on `main` within one loop.
  if (!isCommit(check.running)) return { kind: "update", why: "this agent was started by hand" };
  return { kind: "update", why: `main moved on from ${shortSha(check.running)}` };
}

/** A full commit SHA, the only form a commit is passed to git in. */
export const isCommit = (value: string) => /^[0-9a-f]{40}$/.test(value);
