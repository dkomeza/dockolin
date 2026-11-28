import { describe, expect, test } from "bun:test";
import { isCommit, updateDecision } from "./self-update";

// The agent rebuilds itself from the agent repo's `main` whenever `main` is
// a commit other than the one it runs (ADR-0009, BAN-111). These tests give
// the decision what the clone said and check what it decides.

const RUNNING = "a".repeat(40);
const MAIN = "b".repeat(40);
const NEWER_MAIN = "c".repeat(40);

const decide = (overrides: Partial<Parameters<typeof updateDecision>[0]> = {}) =>
  updateDecision({
    running: RUNNING,
    main: MAIN,
    failed: new Set(),
    ...overrides,
  });

describe("the self-update decision", () => {
  test("an agent running `main` is current", () => {
    expect(decide({ running: MAIN, main: MAIN })).toEqual({ kind: "current" });
  });

  test("any other `main` updates it, whatever the change", () => {
    expect(decide()).toEqual({ kind: "update", why: "main moved on from aaaaaaa" });
  });

  test("an agent started by hand, with no commit, updates", () => {
    expect(decide({ running: "" })).toEqual({
      kind: "update",
      why: "this agent was started by hand",
    });
  });

  test("a running commit that isn't one counts as none", () => {
    expect(decide({ running: "--output=/tmp/x" })).toEqual({
      kind: "update",
      why: "this agent was started by hand",
    });
  });

  test("the `main` commit whose update failed isn't tried again", () => {
    const failed = new Set([MAIN]);

    expect(decide({ failed })).toEqual({ kind: "failed-before" });
    expect(decide({ running: "", failed })).toEqual({ kind: "failed-before" });
  });

  test("a newer `main` after a failed one is tried", () => {
    const failed = new Set([MAIN]);

    expect(decide({ main: NEWER_MAIN, failed })).toEqual({
      kind: "update",
      why: "main moved on from aaaaaaa",
    });
  });
});

describe("a commit", () => {
  test("is a full, lowercase SHA-1", () => {
    expect(isCommit(RUNNING)).toBe(true);
    expect(isCommit("a".repeat(39))).toBe(false);
    expect(isCommit("A".repeat(40))).toBe(false);
    expect(isCommit(`${"a".repeat(40)}\n`)).toBe(false);
    expect(isCommit("")).toBe(false);
  });
});
