import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Site } from "./pangolin";
import type { PangolinResource } from "./planner";
import {
  countdown,
  type Fate,
  REMIND_EVERY_MS,
  TEARDOWN_AFTER_MS,
  tearDown,
  type TeardownDeps,
  teardownTargets,
} from "./teardown";

// An app whose repo leaves the GitHub App's installation stops deploying at
// once, and is torn down 24 hours later unless the repo comes back
// (BAN-119). The teardown works from Docker's labels and Pangolin's sites
// alone, since the app's config may be gone, and keeps its data volumes.

const T0 = new Date("2026-12-05T12:00:00Z");
const HOUR_MS = 60 * 60_000;
const at = (ms: number) => new Date(T0.getTime() + ms);

const POP = { name: "pop", repo: "dkomeza/pop", repoId: 202 };
const BANKI = { name: "banki", repo: "dkomeza/banki", repoId: 101 };

const STAYS: Fate = { kind: "stays" };
const LEFT: Fate = { kind: "left" };
/** Every app's fate, by its name; stays when not given. */
const fates =
  (byName: Record<string, Fate>) =>
  (app: { name: string }): Fate =>
    byName[app.name] ?? STAYS;

describe("the countdown", () => {
  test("starts when an app's repo first leaves, and says when it will be torn down", () => {
    const clock = countdown();

    expect(clock.update([POP, BANKI], fates({ pop: LEFT }), T0)).toEqual({
      due: [],
      lines: [
        "pop: dkomeza/pop left the GitHub App's installation, so its deploys stopped. It is torn down at 2026-12-06T12:00:00.000Z, keeping its data volumes, unless the repo is added back before then",
      ],
    });
    expect(clock.moving("pop")).toBe(false);
  });

  test("starts too when the app's repo now names it otherwise, saying what starts after", () => {
    const clock = countdown();

    expect(clock.update([POP], fates({ pop: { kind: "moved", to: "shop" } }), T0)).toEqual({
      due: [],
      lines: [
        "pop: dkomeza/pop now names its app shop, so pop's deploys stopped. pop is torn down at 2026-12-06T12:00:00.000Z, keeping its data volumes, then shop starts, unless the name goes back to pop before then",
      ],
    });
    expect(clock.moving("pop")).toBe(true);
  });

  test("tears an app down once it has been leaving for 24 hours", () => {
    const clock = countdown();
    const leaving = fates({ pop: LEFT });
    clock.update([POP], leaving, T0);

    expect(clock.update([POP], leaving, at(TEARDOWN_AFTER_MS - 1)).due).toEqual([]);
    expect(clock.update([POP], leaving, at(TEARDOWN_AFTER_MS)).due).toEqual([POP]);
    // Still due on the next loop, should the teardown have failed.
    expect(clock.update([POP], leaving, at(TEARDOWN_AFTER_MS + 30_000)).due).toEqual([POP]);
  });

  test("says how long is left once an hour, not every loop", () => {
    const clock = countdown();
    const leaving = fates({ pop: LEFT });
    clock.update([POP], leaving, T0);

    expect(clock.update([POP], leaving, at(30_000)).lines).toEqual([]);
    expect(clock.update([POP], leaving, at(REMIND_EVERY_MS - 1)).lines).toEqual([]);
    expect(clock.update([POP], leaving, at(REMIND_EVERY_MS)).lines).toEqual([
      "pop: torn down in 23 hours, at 2026-12-06T12:00:00.000Z, unless dkomeza/pop is added back to the GitHub App's installation",
    ]);
    expect(clock.update([POP], leaving, at(REMIND_EVERY_MS + 30_000)).lines).toEqual([]);
    expect(clock.update([POP], leaving, at(23.5 * HOUR_MS)).lines).toEqual([
      "pop: torn down in 1 hour, at 2026-12-06T12:00:00.000Z, unless dkomeza/pop is added back to the GitHub App's installation",
    ]);
  });

  test("is cancelled when the repo comes back, and starts from zero if it leaves again", () => {
    const clock = countdown();
    clock.update([POP], fates({ pop: LEFT }), T0);

    expect(clock.update([POP], fates({}), at(20 * HOUR_MS))).toEqual({
      due: [],
      lines: [
        "pop: dkomeza/pop is back in the GitHub App's installation, so it won't be torn down",
      ],
    });
    clock.update([POP], fates({ pop: LEFT }), at(21 * HOUR_MS));
    expect(clock.update([POP], fates({ pop: LEFT }), at(TEARDOWN_AFTER_MS + 1)).due).toEqual([]);
    expect(
      clock.update([POP], fates({ pop: LEFT }), at(21 * HOUR_MS + TEARDOWN_AFTER_MS)).due,
    ).toEqual([POP]);
  });

  test("is cancelled when the name goes back", () => {
    const clock = countdown();
    clock.update([POP], fates({ pop: { kind: "moved", to: "shop" } }), T0);

    expect(clock.update([POP], fates({}), at(HOUR_MS)).lines).toEqual([
      "pop: dkomeza/pop no longer moves it to shop, so it won't be torn down",
    ]);
  });

  test("neither starts, moves on nor ends while the app's config can't be read", () => {
    const clock = countdown();
    const unknown = fates({ pop: { kind: "unknown" } });

    expect(clock.update([POP], unknown, T0)).toEqual({ due: [], lines: [] });
    clock.update([POP], fates({ pop: LEFT }), T0);
    expect(clock.update([POP], unknown, at(TEARDOWN_AFTER_MS))).toEqual({ due: [], lines: [] });
    expect(clock.update([POP], fates({ pop: LEFT }), at(TEARDOWN_AFTER_MS)).due).toEqual([POP]);
  });

  test("forgets an app that is gone from the server, as once it is torn down", () => {
    const clock = countdown();
    clock.update([POP], fates({ pop: LEFT }), T0);
    clock.update([], fates({}), at(HOUR_MS));

    expect(clock.update([POP], fates({ pop: LEFT }), at(TEARDOWN_AFTER_MS)).due).toEqual([]);
  });

  test("says nothing of an app that stays", () => {
    expect(countdown().update([POP], fates({}), T0)).toEqual({ due: [], lines: [] });
  });
});

describe("what a teardown removes", () => {
  // As listed for pop: the environment column is pop's label.
  const listed = {
    containers: [
      "pop-pr-5\t",
      "pop-slug-blue\t",
      "pop-edge\tedge",
      "pop-production\tproduction",
      "pop-newts\t",
      "popular-pr-1\t",
      "banki-pr-5\t",
      // The agent's own project: never one of an app's.
      "banki-preview\t",
    ].join("\n"),
    networks: ["pop-pr-7", "pop-staging", "banki-preview"].join("\n"),
    volumes: [
      "pop-edge-data\t\tedge",
      "pop-staging-data\t\tstaging",
      "pop-pr-5_cache\tpop-pr-5\t",
      "pop-old-data\t\t",
      "banki-edge-data\t\t",
    ].join("\n"),
  };

  test("is the app's Previews, by their projects' names, and its installations, by their labels", () => {
    expect(teardownTargets("pop", listed)).toEqual({
      previews: ["pop-pr-5", "pop-pr-7", "pop-slug-blue"],
      longLived: ["pop-edge", "pop-production", "pop-staging"],
      dataVolumes: ["pop-edge-data", "pop-staging-data"],
    });
  });

  test("is nothing of another app's, nor the agent's own, though their names start alike", () => {
    // As listed for banki: no object carries banki's environment label.
    const forBanki = {
      containers: listed.containers.replaceAll(/\t[a-z]+$/gm, "\t"),
      networks: listed.networks,
      volumes: listed.volumes.replaceAll(/\t[a-z]+$/gm, "\t"),
    };

    expect(teardownTargets("banki", forBanki)).toEqual({
      previews: ["banki-pr-5"],
      longLived: [],
      dataVolumes: [],
    });
  });
});

const dir = mkdtempSync(join(tmpdir(), "dockolin-teardown-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const site = (siteId: number, niceId: string): Site => ({
  siteId,
  niceId,
  type: "newt",
  newtId: `n${siteId}`,
});

const resource = (resourceId: number, name: string, siteIds: number[]): PangolinResource => ({
  resourceId,
  fullDomain: `${name}.example.com`,
  name,
  hasTargets: siteIds.length > 0,
  siteIds,
});

/** A server with pop's Previews, installations, sites and Newt files; every step is recorded. */
function fakes(options: { failing?: string } = {}) {
  const calls: string[] = [];
  const step = (call: string) => {
    calls.push(call);
    if (options.failing !== undefined && call.startsWith(options.failing)) {
      return Promise.reject(new Error(`${call} failed`));
    }
    return Promise.resolve();
  };
  for (const kind of ["previews", "long-lived"]) {
    writeFileSync(join(dir, `pop-${kind}.env`), "NEWT_ID=x\n");
  }
  const deps: TeardownDeps = {
    docker: {
      list: () =>
        Promise.resolve({
          containers: "pop-pr-5\t\npop-edge\tedge\npop-newts\t",
          networks: "",
          volumes: "pop-edge-data\t\tedge",
        }),
      removeProject: (project, { volumes }) =>
        step(`docker rm ${project}${volumes ? " with its volumes" : ""}`),
      removeNewts: (project) => step(`docker rm ${project}`),
    },
    pangolin: {
      site: (niceId) =>
        Promise.resolve(
          niceId === "pop-previews"
            ? site(12, niceId)
            : niceId === "pop-long-lived"
              ? site(13, niceId)
              : undefined,
        ),
      resources: () =>
        Promise.resolve([
          resource(1, "pop-pr-5", [12]),
          resource(2, "pop-edge", [13]),
          // On pop's site, but not the agent's: left alone, it outlives the site.
          resource(3, "hand-made", [12]),
          // pop's name, but another site's.
          resource(4, "pop-pr-6", [99]),
        ]),
      deleteResource: (resourceId) => step(`pangolin delete resource ${resourceId}`),
      deleteSite: (siteId) => step(`pangolin delete site ${siteId}`),
    },
    newtsDir: dir,
  };
  return { deps, calls };
}

describe("a teardown", () => {
  test("removes the app's Previews, installations, resources, sites, Newt files and Newts, in that order", async () => {
    const { deps, calls } = fakes();

    const done = await tearDown("pop", deps);

    expect(calls).toEqual([
      "docker rm pop-pr-5 with its volumes",
      "docker rm pop-edge",
      "pangolin delete resource 1",
      "pangolin delete site 12",
      "pangolin delete resource 2",
      "pangolin delete site 13",
      "docker rm pop-newts",
    ]);
    expect(existsSync(join(dir, "pop-previews.env"))).toBe(false);
    expect(existsSync(join(dir, "pop-long-lived.env"))).toBe(false);
    expect(done).toEqual({ kept: ["pop-edge-data"] });
  });

  test("keeps the app's Newts, its record, when an earlier step fails, so the next loop tries again", async () => {
    const { deps, calls } = fakes({ failing: "pangolin delete site 13" });

    expect(await tearDown("pop", deps).then(String, (error: unknown) => String(error))).toContain(
      "pangolin delete site 13 failed",
    );
    expect(calls).not.toContain("docker rm pop-newts");
    expect(existsSync(join(dir, "pop-long-lived.env"))).toBe(true);
  });

  test("skips a site that is already gone", async () => {
    const { deps, calls } = fakes();
    deps.pangolin.site = () => Promise.resolve(undefined);

    await tearDown("pop", deps);

    expect(calls.filter((call) => call.startsWith("pangolin"))).toEqual([]);
  });
});
