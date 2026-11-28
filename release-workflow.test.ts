import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "./agent/parse";
import { workflowHarness } from "./workflow-harness";

// The release workflow and release-please's config, read the way GitHub and
// release-please read them. From banki's deploy/preview/release-workflow.test.ts,
// without the promotion to Production, which dockolin has none of.

const { workflow, job, step } = workflowHarness("release.yml");

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dir, path), "utf8"));

describe("the workflow", () => {
  test("runs on every push to main", () => {
    expect(workflow.on).toEqual({ push: { branches: ["main"] } });
  });

  test("gives release-please only the permissions it needs, one run at a time", () => {
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(["release-please"]);
    expect(job("release-please").permissions).toEqual({
      contents: "write",
      issues: "write",
      "pull-requests": "write",
    });
    expect(job("release-please").concurrency).toEqual({
      group: "release-please",
      "cancel-in-progress": false,
    });
  });

  test("runs release-please, pinned, with GITHUB_TOKEN and the repo's config", () => {
    const release = step("release-please", "release");
    expect(release.uses).toMatch(/^googleapis\/release-please-action@[0-9a-f]{40}$/);
    expect(release.with).toEqual({
      "config-file": "release-please-config.json",
      "manifest-file": ".release-please-manifest.json",
    });
  });
});

describe("release-please's config", () => {
  // Each Release moves the version, so this checks only that it is one version.
  test("releases the whole repo as one version, tagged vX.Y.Z", () => {
    const released = readJson(".release-please-manifest.json");
    expect(released).toEqual({ ".": expect.stringMatching(/^\d+\.\d+\.\d+$/) });
    const version = isRecord(released) ? released["."] : undefined;
    expect(readJson("package.json")).toMatchObject({ version });
    expect(readJson("release-please-config.json")).toMatchObject({
      "include-component-in-tag": false,
      "include-v-in-tag": true,
      "bump-minor-pre-major": true,
      packages: { ".": { "release-type": "node", "package-name": "dockolin" } },
    });
  });

  test("leaves bun.lock alone, since it records no version for the root package", () => {
    const lock = readFileSync(join(import.meta.dir, "bun.lock"), "utf8");
    const root = /"": \{[^}]*?"devDependencies"/s.exec(lock)?.[0] ?? "";
    expect(root).toContain('"name": "dockolin"');
    expect(root).not.toContain('"version"');
  });

  test("counts every path, since the workflows here are part of what an app pins", () => {
    const config = readJson("release-please-config.json");
    const root = isRecord(config) && isRecord(config.packages) ? config.packages["."] : undefined;
    expect(isRecord(root) && "exclude-paths" in root).toBe(false);
  });

  test("shows only Features and Fixes in the notes", () => {
    const config = readJson("release-please-config.json");
    const sections = isRecord(config) ? config["changelog-sections"] : undefined;
    const shown = Array.isArray(sections)
      ? sections.filter((section) => isRecord(section) && section.hidden !== true)
      : [];
    expect(shown).toEqual([
      { type: "feat", section: "Features" },
      { type: "fix", section: "Fixes" },
    ]);
  });

  // The agent's history before the move is banki's, released there.
  test("starts at banki's last commit before the agent moved here", () => {
    expect(readJson("release-please-config.json")).toMatchObject({
      "bootstrap-sha": "25cbaff9d706b7a2d8070b86b0cefa24f34ef3e5",
    });
  });
});
