import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DEPLOY_CONFIG_PATH } from "./app-config";
import { GitHubError } from "./github";
import { type Holder, installedApps, type InstalledDeps, pickApps } from "./installed";
import type { AppSource } from "./load";
import type { AppOnServer } from "./newts";
import { TEARDOWN_AFTER_MS } from "./teardown";
import { exampleFile } from "./test-app";

// The apps are the repos the GitHub App is installed on whose `main` has a
// deploy config (BAN-119), each known by its repo's numeric ID. Each app's
// name is its config's `name`, or its repo's. An app on the server holds its
// name; two installed repos that claim a name nobody holds, or overlapping
// domains, are both refused. An app whose repo leaves the installation, or
// now names it otherwise, is torn down 24 hours later.

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const T0 = new Date("2026-12-05T12:00:00Z");
const HOUR_MS = 60 * 60_000;
const at = (ms: number) => new Date(T0.getTime() + ms);

/** banki's worked example's config, with `name` and `domain` set when given. */
const config = (options: { name?: string; domain?: string } = {}) => {
  let text = exampleFile(DEPLOY_CONFIG_PATH);
  if (options.domain !== undefined) {
    text = text.replaceAll("banki.dkomeza.com", options.domain);
  }
  return options.name === undefined ? text : `name: ${options.name}\n${text}`;
};

type FakeRepo = {
  id: number;
  files: Record<string, string | undefined>;
  main: string;
  /** Set to fail `main`'s read, with GitHub's error or any other. */
  mainFails?: Error;
  fileFails?: Error;
  reads: string[];
};

/**
 * A fake world: the repos the App is installed on, the apps on the server,
 * and what each loop logged. Each listing fails while its flag is set; a
 * teardown fails while `teardownFails` is set, and otherwise removes the app
 * from the server.
 */
function world(repos: Record<string, Partial<FakeRepo> & { id: number }>) {
  const all = new Map<string, FakeRepo>();
  for (const [name, fake] of Object.entries(repos)) {
    all.set(name, { files: {}, main: COMMIT_A, reads: [], ...fake });
  }
  const state = {
    installed: [...all.keys()],
    onServer: [] as AppOnServer[],
    listingFails: false,
    onServerFails: false,
    teardownFails: false,
    tornDown: [] as string[],
    logs: [] as string[],
    notes: [] as string[],
  };
  const repoOf = (name: string) => {
    const found = all.get(name);
    if (found === undefined) throw new Error(`no repo ${name}`);
    return found;
  };
  const deps: InstalledDeps = {
    installedRepos: () =>
      state.listingFails
        ? Promise.reject(new Error("HTTP 502"))
        : Promise.resolve(state.installed.map((repo) => ({ id: repoOf(repo).id, repo }))),
    appsOnServer: () =>
      state.onServerFails
        ? Promise.reject(new Error("docker ps exited 1"))
        : Promise.resolve([...state.onServer]),
    tearDown: (app) => {
      if (state.teardownFails) return Promise.reject(new Error("Pangolin is down"));
      state.tornDown.push(app);
      state.onServer = state.onServer.filter((found) => found.name !== app);
      return Promise.resolve({ kept: [`${app}-edge-data`] });
    },
    sourceOf: (name): AppSource => {
      const fake = repoOf(name);
      return {
        mainCommit: () =>
          fake.mainFails === undefined
            ? Promise.resolve(fake.main)
            : Promise.reject(fake.mainFails),
        fileAt: (path, sha) => {
          fake.reads.push(`${path}@${sha.slice(0, 1)}`);
          return fake.fileFails === undefined
            ? Promise.resolve(fake.files[path])
            : Promise.reject(fake.fileFails);
        },
      };
    },
    log: (line) => {
      state.logs.push(line);
    },
    note: (line) => {
      state.notes.push(line);
    },
  };
  const apps = installedApps(deps);
  const find = (now = T0) => {
    state.logs = [];
    state.notes = [];
    return apps.find(now);
  };
  return {
    state,
    repo: repoOf,
    find,
    /** One loop at `now`: the names of the apps it deploys. */
    loop: async (now = T0) => (await find(now)).map(({ entry }) => entry.name),
  };
}

const withConfig = (id: number, options: { name?: string; domain?: string } = {}) => ({
  id,
  files: { [DEPLOY_CONFIG_PATH]: config(options) },
});

let errors: ReturnType<typeof spyOn>;
let logs: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = spyOn(console, "error").mockImplementation(() => undefined);
  logs = spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
  errors.mockRestore();
  logs.mockRestore();
});

const logged = (spy: ReturnType<typeof spyOn>) =>
  spy.mock.calls.map((call: unknown[]) => String(call[0]));

describe("the installed apps", () => {
  test("are the repos with a deploy config on main, named after their repo", async () => {
    const fake = world({ "dkomeza/banki": withConfig(101), "dkomeza/dockolin": { id: 1 } });

    const found = await fake.find();

    expect(found.map(({ entry, commit }) => ({ entry, commit }))).toEqual([
      {
        entry: {
          name: "banki",
          repo: "dkomeza/banki",
          repoId: 101,
        },
        commit: COMMIT_A,
      },
    ]);
    expect(found[0]?.config.domain).toBe("banki.dkomeza.com");
  });

  test("take their config's name over their repo's", async () => {
    const fake = world({ "dkomeza/Pop-App": withConfig(7, { name: "pop" }) });

    expect(await fake.loop()).toEqual(["pop"]);
  });

  test("leave out a repo with no main, saying once that it isn't an app", async () => {
    const fake = world({
      "dkomeza/notes": { id: 1, mainFails: new GitHubError("GitHub GET …: HTTP 404", 404) },
      "dkomeza/empty": { id: 2, mainFails: new GitHubError("GitHub GET …: HTTP 409", 409) },
    });

    expect(await fake.loop()).toEqual([]);
    expect(await fake.loop()).toEqual([]);
    expect(logged(logs)).toEqual([
      "dkomeza/notes: no main, so it isn't an app",
      "dkomeza/empty: no main, so it isn't an app",
    ]);
  });

  test("say once that a repo without a deploy config isn't an app, reading it again only when main moves", async () => {
    const fake = world({ "dkomeza/dockolin": { id: 1 } });
    const agent = fake.repo("dkomeza/dockolin");

    await fake.loop();
    await fake.loop();
    expect(agent.reads).toEqual([`${DEPLOY_CONFIG_PATH}@a`]);
    agent.main = COMMIT_B;
    await fake.loop();

    expect(agent.reads).toEqual([`${DEPLOY_CONFIG_PATH}@a`, `${DEPLOY_CONFIG_PATH}@b`]);
    expect(logged(logs)).toEqual([
      `dkomeza/dockolin: no ${DEPLOY_CONFIG_PATH} on main, so it isn't an app`,
    ]);
  });

  test("refuse a repo named dockolin with a config, since the agent's own project has that name", async () => {
    const fake = world({ "someone/dockolin": withConfig(3, { domain: "x.example.com" }) });

    expect(await fake.loop()).toEqual([]);
    expect(logged(errors)).toEqual([
      `someone/dockolin: the deploy config at main aaaaaaa is refused, so nothing of it is deployed until main fixes it: the repo's name "dockolin" is the agent's own name, which its Compose project and its volume dockolin-src start with: set another name in ${DEPLOY_CONFIG_PATH}`,
    ]);
  });

  test("refuse a config, or a repo name that isn't an app's, once per commit, until main fixes it", async () => {
    const fake = world({
      "dkomeza/broken": { id: 1, files: { [DEPLOY_CONFIG_PATH]: "domain: [" } },
      "dkomeza/my-app": withConfig(2, { domain: "x.example.com" }),
    });

    expect(await fake.loop()).toEqual([]);
    expect(await fake.loop()).toEqual([]);
    const refusals = logged(errors);
    expect(refusals).toHaveLength(2);
    expect(refusals[0]).toStartWith(
      "dkomeza/broken: the deploy config at main aaaaaaa is refused, so nothing of it is deployed until main fixes it: ",
    );
    expect(refusals[0]).toContain("isn't YAML");
    expect(refusals[1]).toContain(`set name in ${DEPLOY_CONFIG_PATH}`);

    const named = fake.repo("dkomeza/my-app");
    named.files[DEPLOY_CONFIG_PATH] = config({ name: "myapp", domain: "x.example.com" });
    named.main = COMMIT_B;
    expect(await fake.loop()).toEqual(["myapp"]);
  });

  test("leave out a repo whose main can't be read this loop, saying so every loop", async () => {
    const fake = world({
      "dkomeza/banki": { ...withConfig(101), mainFails: new Error("HTTP 502") },
    });

    expect(await fake.loop()).toEqual([]);
    expect(await fake.loop()).toEqual([]);
    expect(logged(errors)).toEqual([
      "dkomeza/banki: couldn't read its main, so its deploys wait: HTTP 502",
      "dkomeza/banki: couldn't read its main, so its deploys wait: HTTP 502",
    ]);
  });

  test("leave out a repo whose config can't be read this loop, and read it again next loop", async () => {
    const fake = world({
      "dkomeza/banki": { ...withConfig(101), fileFails: new Error("HTTP 502") },
    });

    expect(await fake.loop()).toEqual([]);
    expect(logged(errors)).toEqual([
      "dkomeza/banki: couldn't read its deploy config at main aaaaaaa, so its deploys wait: HTTP 502",
    ]);
    fake.repo("dkomeza/banki").fileFails = undefined;
    expect(await fake.loop()).toEqual(["banki"]);
  });

  test("refuse both of two repos that claim a name nobody holds, until one of them moves", async () => {
    const fake = world({
      "dkomeza/banki": withConfig(101),
      "someone/fork": withConfig(9, { name: "banki", domain: "f.example.com" }),
    });

    expect(await fake.loop()).toEqual([]);
    expect(fake.state.notes).toEqual([
      "banki: nothing of dkomeza/banki is deployed while someone/fork claims the name banki too",
      "banki: nothing of someone/fork is deployed while dkomeza/banki claims the name banki too",
    ]);

    const fork = fake.repo("someone/fork");
    fork.files[DEPLOY_CONFIG_PATH] = config({ name: "fork", domain: "f.example.com" });
    fork.main = COMMIT_B;
    expect(await fake.loop()).toEqual(["banki", "fork"]);
  });

  test("still count the name of a repo whose main can't be read this loop", async () => {
    const fake = world({
      "dkomeza/banki": withConfig(101),
      "someone/fork": withConfig(9, { name: "banki", domain: "f.example.com" }),
    });

    await fake.loop();
    fake.repo("dkomeza/banki").mainFails = new Error("HTTP 502");

    expect(await fake.loop()).toEqual([]);
    expect(fake.state.notes).toEqual([
      "banki: nothing of someone/fork is deployed while dkomeza/banki claims the name banki too",
    ]);
  });
});

const POP_ON_SERVER: AppOnServer = { name: "pop", repo: "dkomeza/pop", repoId: 202 };

describe("an app on the server holds its name", () => {
  for (const [what, broken] of [
    ["refused", { files: { [DEPLOY_CONFIG_PATH]: "domain: [" } }],
    ["deleted", { files: {} }],
    ["unreadable, as on the first loop after a restart", { mainFails: new Error("HTTP 502") }],
  ] as const) {
    test(`while its repo is installed, even with its config ${what}`, async () => {
      const fake = world({
        "dkomeza/pop": { id: 202, ...broken },
        "someone/pop": withConfig(9, { name: "pop", domain: "f.example.com" }),
      });
      fake.state.onServer = [POP_ON_SERVER];

      expect(await fake.loop()).toEqual([]);
      expect(fake.state.notes).toEqual([
        "pop: nothing of someone/pop is deployed while dkomeza/pop holds the name pop",
      ]);
    });
  }

  test("and gives it back to its own repo, whoever else claims it", async () => {
    const fake = world({
      "dkomeza/pop": withConfig(202, { name: "pop" }),
      "someone/pop": withConfig(9, { name: "pop", domain: "f.example.com" }),
    });
    fake.state.onServer = [POP_ON_SERVER];

    expect(await fake.loop()).toEqual(["pop"]);
  });

  test("under a repo renamed within the installation, which changes nothing", async () => {
    const fake = world({ "dkomeza/pop-renamed": withConfig(202, { name: "pop" }) });
    fake.state.onServer = [POP_ON_SERVER];

    const found = await fake.find();

    expect(found.map(({ entry }) => entry)).toMatchObject([
      { name: "pop", repo: "dkomeza/pop-renamed", repoId: 202 },
    ]);
    expect(fake.state.logs).toEqual([]);
  });

  test("while it is torn down, after its repo left", async () => {
    const fake = world({ "dkomeza/newpop": withConfig(5, { name: "pop" }) });
    fake.state.onServer = [{ name: "pop", repo: "dkomeza/old-pop", repoId: 202 }];

    expect(await fake.loop()).toEqual([]);
    expect(fake.state.notes).toEqual([
      "pop: nothing of dkomeza/newpop is deployed while dkomeza/old-pop's app, which is being torn down, holds the name pop",
    ]);
  });
});

/** pop, on the server, whose repo has left the installation. */
function leaving() {
  const fake = world({ "dkomeza/pop": withConfig(202, { name: "pop" }) });
  fake.state.onServer = [POP_ON_SERVER];
  fake.state.installed = [];
  return fake;
}

describe("an app whose repo leaves the installation", () => {
  test("stops deploying at once, and is torn down after 24 hours, keeping its data", async () => {
    const fake = leaving();

    expect(await fake.loop(T0)).toEqual([]);
    expect(fake.state.logs).toEqual([
      "pop: dkomeza/pop left the GitHub App's installation, so its deploys stopped. It is torn down at 2026-12-06T12:00:00.000Z, keeping its data volumes, unless the repo is added back before then",
    ]);
    await fake.loop(at(TEARDOWN_AFTER_MS - 1));
    expect(fake.state.tornDown).toEqual([]);

    await fake.loop(at(TEARDOWN_AFTER_MS));
    expect(fake.state.tornDown).toEqual(["pop"]);
    expect(fake.state.logs).toEqual([
      "pop: torn down, since dkomeza/pop left the GitHub App's installation. Kept its data volumes, with their Snapshots: delete them by hand once you no longer need them: docker volume rm pop-edge-data",
    ]);
  });

  test("frees its name in the loop its teardown ends", async () => {
    const fake = world({ "dkomeza/newpop": withConfig(5, { name: "pop" }) });
    fake.state.onServer = [{ name: "pop", repo: "dkomeza/old-pop", repoId: 202 }];

    expect(await fake.loop(T0)).toEqual([]);
    expect(await fake.loop(at(TEARDOWN_AFTER_MS))).toEqual(["pop"]);
    expect(fake.state.tornDown).toEqual(["pop"]);
  });

  test("is not torn down when re-added before then", async () => {
    const fake = leaving();
    await fake.loop(T0);

    fake.state.installed = ["dkomeza/pop"];
    expect(await fake.loop(at(20 * HOUR_MS))).toEqual(["pop"]);
    expect(fake.state.logs).toEqual([
      "pop: dkomeza/pop is back in the GitHub App's installation, so it won't be torn down",
    ]);
    await fake.loop(at(TEARDOWN_AFTER_MS));
    expect(fake.state.tornDown).toEqual([]);
  });

  test("is tried again next loop when its teardown fails", async () => {
    const fake = leaving();
    await fake.loop(T0);
    fake.state.teardownFails = true;

    await fake.loop(at(TEARDOWN_AFTER_MS));
    expect(fake.state.notes).toEqual([
      "pop: couldn't finish its teardown, so it is tried again next loop: Pangolin is down",
    ]);
    fake.state.teardownFails = false;
    await fake.loop(at(TEARDOWN_AFTER_MS + 30_000));
    expect(fake.state.tornDown).toEqual(["pop"]);
  });

  for (const [what, flag] of [
    ["the installation", "listingFails"],
    ["the apps on the server", "onServerFails"],
  ] as const) {
    test(`is neither counted down nor torn down while ${what} can't be listed, and the last list stands`, async () => {
      const fake = world({
        "dkomeza/banki": withConfig(101),
        "dkomeza/pop": withConfig(202, { domain: "pop.example.com" }),
      });
      fake.state.onServer = [POP_ON_SERVER];
      expect(await fake.loop(T0)).toEqual(["banki", "pop"]);

      fake.state.installed = ["dkomeza/banki"];
      fake.state[flag] = true;
      const during = await fake.loop(at(HOUR_MS));
      expect(fake.state.logs).toEqual([]);
      expect(fake.state.notes[0]).toStartWith("Couldn't list");
      if (flag === "listingFails") expect(during).toEqual(["banki", "pop"]);
      await fake.loop(at(2 * TEARDOWN_AFTER_MS));
      expect(fake.state.tornDown).toEqual([]);

      // Its countdown starts only on the first loop that lists both.
      fake.state[flag] = false;
      await fake.loop(at(2 * TEARDOWN_AFTER_MS));
      expect(fake.state.logs[0]).toContain("pop: dkomeza/pop left the GitHub App's installation");
      expect(fake.state.tornDown).toEqual([]);
    });
  }
});

/** pop, on the server, whose repo now names its app shop. */
function renamed() {
  const fake = world({ "dkomeza/pop": withConfig(202, { name: "shop" }) });
  fake.state.onServer = [POP_ON_SERVER];
  return fake;
}

describe("an app whose repo is renamed, with no name in its config and main unchanged", () => {
  test("counts its old name down, as the new name the repo gives it waits", async () => {
    const fake = world({
      "dkomeza/pop": withConfig(202),
      "dkomeza/shop": withConfig(202),
    });
    fake.state.installed = ["dkomeza/pop"];
    fake.state.onServer = [POP_ON_SERVER];
    expect(await fake.loop(T0)).toEqual(["pop"]);

    fake.state.installed = ["dkomeza/shop"];
    expect(await fake.loop(at(HOUR_MS))).toEqual([]);
    expect(fake.state.logs).toEqual([
      `pop: dkomeza/shop now names its app shop, so pop's deploys stopped. pop is torn down at ${at(HOUR_MS + TEARDOWN_AFTER_MS).toISOString()}, keeping its data volumes, then shop starts, unless the name goes back to pop before then`,
    ]);
    expect(fake.state.notes).toEqual([
      "shop: nothing of dkomeza/shop is deployed while dkomeza/shop moves from pop to shop: shop starts once pop is torn down",
    ]);
  });

  test("refuses a new name that isn't an app's, saying to set name", async () => {
    const fake = world({ "dkomeza/pop": withConfig(202), "dkomeza/my-app": withConfig(202) });
    fake.state.installed = ["dkomeza/pop"];
    fake.state.onServer = [POP_ON_SERVER];
    await fake.loop(T0);

    fake.state.installed = ["dkomeza/my-app"];
    expect(await fake.loop(at(HOUR_MS))).toEqual([]);
    expect(logged(errors).at(-1)).toContain(`set name in ${DEPLOY_CONFIG_PATH}`);
    expect(fake.state.logs).toEqual([]);
  });
});

describe("an app whose repo now names it otherwise", () => {
  test("counts its old name down, and starts the new one only once the old is torn down", async () => {
    const fake = renamed();

    expect(await fake.loop(T0)).toEqual([]);
    expect(fake.state.logs).toEqual([
      "pop: dkomeza/pop now names its app shop, so pop's deploys stopped. pop is torn down at 2026-12-06T12:00:00.000Z, keeping its data volumes, then shop starts, unless the name goes back to pop before then",
    ]);
    expect(fake.state.notes).toEqual([
      "shop: nothing of dkomeza/pop is deployed while dkomeza/pop moves from pop to shop: shop starts once pop is torn down",
    ]);

    expect(await fake.loop(at(TEARDOWN_AFTER_MS))).toEqual(["shop"]);
    expect(fake.state.tornDown).toEqual(["pop"]);
    expect(fake.state.logs[0]).toStartWith(
      "pop: torn down, since dkomeza/pop now names its app shop.",
    );
  });

  test("is cancelled when the name goes back", async () => {
    const fake = renamed();
    await fake.loop(T0);

    const pop = fake.repo("dkomeza/pop");
    pop.files[DEPLOY_CONFIG_PATH] = config({ name: "pop" });
    pop.main = COMMIT_B;
    expect(await fake.loop(at(HOUR_MS))).toEqual(["pop"]);
    expect(fake.state.logs).toEqual([
      "pop: dkomeza/pop no longer moves it to shop, so it won't be torn down",
    ]);
    await fake.loop(at(TEARDOWN_AFTER_MS));
    expect(fake.state.tornDown).toEqual([]);
  });

  test("is paused, not cancelled, while its config is broken, and ends when it was due", async () => {
    const fake = renamed();
    await fake.loop(T0);
    const pop = fake.repo("dkomeza/pop");

    pop.files[DEPLOY_CONFIG_PATH] = "name: shop\ndomain: [";
    pop.main = COMMIT_B;
    expect(await fake.loop(at(20 * HOUR_MS))).toEqual([]);
    await fake.loop(at(TEARDOWN_AFTER_MS + HOUR_MS));
    expect(fake.state.logs).toEqual([]);
    expect(fake.state.tornDown).toEqual([]);

    pop.files[DEPLOY_CONFIG_PATH] = config({ name: "shop" });
    pop.main = "c".repeat(40);
    expect(await fake.loop(at(TEARDOWN_AFTER_MS + 2 * HOUR_MS))).toEqual(["shop"]);
    expect(fake.state.tornDown).toEqual(["pop"]);
  });

  test("ends at its first due time, though its config broke and was fixed meanwhile", async () => {
    const fake = renamed();
    await fake.loop(T0);
    const pop = fake.repo("dkomeza/pop");

    pop.files[DEPLOY_CONFIG_PATH] = "name: shop\ndomain: [";
    pop.main = COMMIT_B;
    await fake.loop(at(20 * HOUR_MS));
    expect(fake.state.logs.join("\n")).not.toContain("won't be torn down");
    pop.files[DEPLOY_CONFIG_PATH] = config({ name: "shop" });
    pop.main = "c".repeat(40);
    await fake.loop(at(21 * HOUR_MS));
    expect(fake.state.logs.join("\n")).not.toContain("won't be torn down");
    await fake.loop(at(TEARDOWN_AFTER_MS - 1));
    expect(fake.state.tornDown).toEqual([]);

    expect(await fake.loop(at(TEARDOWN_AFTER_MS))).toEqual(["shop"]);
    expect(fake.state.tornDown).toEqual(["pop"]);
  });

  for (const [what, files] of [
    ["refused", { [DEPLOY_CONFIG_PATH]: "name: shop\ndomain: [" }],
    ["missing", {}],
  ] as const) {
    test(`never counts down when its config is ${what}`, async () => {
      const fake = world({ "dkomeza/pop": { id: 202, files } });
      fake.state.onServer = [POP_ON_SERVER];

      await fake.loop(T0);
      await fake.loop(at(TEARDOWN_AFTER_MS));

      expect(fake.state.logs).toEqual([]);
      expect(fake.state.tornDown).toEqual([]);
    });
  }
});

/** One installed repo's claim. */
const claim = (repo: string, repoId: number, name: string, domain: string) => ({
  repo,
  repoId,
  name,
  domain,
});

describe("picking the apps", () => {
  test("refuses both of two apps whose domains overlap, and no other", () => {
    expect(
      pickApps(
        [
          claim("o/a", 1, "a", "a.example.com"),
          claim("o/b", 2, "b", "pr.a.example.com"),
          claim("o/c", 3, "c", "c.example.com"),
        ],
        [],
      ),
    ).toEqual(
      new Map([
        [1, "o/b's domain pr.a.example.com overlaps its domain a.example.com"],
        [2, "o/a's domain a.example.com overlaps its domain pr.a.example.com"],
      ]),
    );
  });

  test("refuses nothing of apps with their own names and domains", () => {
    expect(
      pickApps([claim("o/a", 1, "a", "a.example.com"), claim("o/b", 2, "b", "b.example.com")], []),
    ).toEqual(new Map());
  });

  test("says a move waits for the old name's teardown, with no time in it to change hourly", () => {
    const holder: Holder = {
      name: "pop",
      repo: "o/pop",
      repoId: 1,
      fate: { kind: "moved", to: "shop" },
    };

    expect(pickApps([claim("o/pop", 1, "shop", "a.example.com")], [holder])).toEqual(
      new Map([[1, "o/pop moves from pop to shop: shop starts once pop is torn down"]]),
    );
  });
});
