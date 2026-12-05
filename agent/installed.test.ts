import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DEPLOY_CONFIG_PATH } from "./app-config";
import { GitHubError } from "./github";
import { installedApps, pickApps } from "./installed";
import type { AppSource } from "./load";
import { exampleFile } from "./test-app";

// The apps are the repos the GitHub App is installed on whose `main` has a
// deploy config (BAN-119). Each app's name is its config's `name`, or its
// repo's; two that claim one name or overlapping domains are both refused,
// and so is one that claims a name still held by an app being torn down.

const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);

/** banki's worked example's config, with `name` and `domain` set when given. */
const config = (options: { name?: string; domain?: string } = {}) => {
  let text = exampleFile(DEPLOY_CONFIG_PATH);
  if (options.domain !== undefined) {
    text = text.replaceAll("banki.dkomeza.com", options.domain);
  }
  return options.name === undefined ? text : `name: ${options.name}\n${text}`;
};

/** A repo at `main`, with `files` on it; every read is logged. */
function repo(
  files: Record<string, string | undefined>,
  options: { main?: () => Promise<string> } = {},
) {
  const reads: string[] = [];
  let main = COMMIT_A;
  const source: AppSource = {
    mainCommit: options.main ?? (() => Promise.resolve(main)),
    fileAt: (path, sha) => {
      reads.push(`${path}@${sha.slice(0, 1)}`);
      return Promise.resolve(files[path]);
    },
  };
  return {
    source,
    reads,
    files,
    move: (sha: string) => {
      main = sha;
    },
  };
}

/** The source of each repo in `repos`, by its name: a fake repo's or a bare source. */
const sourceIn =
  (repos: Record<string, AppSource | { source: AppSource }>) =>
  (name: string): AppSource => {
    const found = repos[name];
    if (found === undefined) throw new Error(`no repo ${name}`);
    return "source" in found ? found.source : found;
  };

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
    const repos = {
      "dkomeza/banki": repo({ [DEPLOY_CONFIG_PATH]: config() }),
      "dkomeza/dockolin": repo({}),
    };

    const found = await installedApps().find(Object.keys(repos), sourceIn(repos), []);

    expect(found.refused).toEqual([]);
    expect(found.apps.map(({ entry, commit }) => ({ entry, commit }))).toEqual([
      {
        entry: {
          name: "banki",
          repo: "dkomeza/banki",
          secretsDir: "/run/secrets/app-secrets/banki",
        },
        commit: COMMIT_A,
      },
    ]);
    expect(found.apps[0]?.config.domain).toBe("banki.dkomeza.com");
  });

  test("take their config's name over their repo's", async () => {
    const repos = { "dkomeza/Pop-App": repo({ [DEPLOY_CONFIG_PATH]: config({ name: "pop" }) }) };

    const found = await installedApps().find(Object.keys(repos), sourceIn(repos), []);

    expect(found.apps.map(({ entry }) => entry.name)).toEqual(["pop"]);
  });

  test("leave out a repo with no main, saying once that it isn't an app", async () => {
    const noMain = repo(
      {},
      { main: () => Promise.reject(new GitHubError("GitHub GET …: HTTP 404", 404)) },
    );
    const empty = repo(
      {},
      { main: () => Promise.reject(new GitHubError("GitHub GET …: HTTP 409", 409)) },
    );
    const apps = installedApps();
    const sources = { "dkomeza/notes": noMain.source, "dkomeza/empty": empty.source };

    for (let loop = 0; loop < 2; loop++) {
      const found = await apps.find(Object.keys(sources), sourceIn(sources), []);
      expect(found).toEqual({ apps: [], refused: [] });
    }
    expect(logged(logs)).toEqual([
      "dkomeza/notes: no main, so it isn't an app",
      "dkomeza/empty: no main, so it isn't an app",
    ]);
  });

  test("say once that a repo without a deploy config isn't an app, reading it again only when main moves", async () => {
    const agent = repo({});
    const apps = installedApps();
    const find = () => apps.find(["dkomeza/dockolin"], () => agent.source, []);

    await find();
    await find();
    expect(agent.reads).toEqual([`${DEPLOY_CONFIG_PATH}@a`]);
    agent.move(COMMIT_B);
    await find();

    expect(agent.reads).toEqual([`${DEPLOY_CONFIG_PATH}@a`, `${DEPLOY_CONFIG_PATH}@b`]);
    expect(logged(logs)).toEqual([
      `dkomeza/dockolin: no ${DEPLOY_CONFIG_PATH} on main, so it isn't an app`,
    ]);
  });

  test("refuse a config, or a repo name that isn't an app's, once per commit, until main fixes it", async () => {
    const broken = repo({ [DEPLOY_CONFIG_PATH]: "domain: [" });
    const named = repo({ [DEPLOY_CONFIG_PATH]: config({ domain: "x.example.com" }) });
    const apps = installedApps();
    const sources = { "dkomeza/broken": broken.source, "dkomeza/my-app": named.source };
    const find = () => apps.find(Object.keys(sources), sourceIn(sources), []);

    expect((await find()).apps).toEqual([]);
    expect((await find()).apps).toEqual([]);
    const refusals = logged(errors);
    expect(refusals).toHaveLength(2);
    expect(refusals[0]).toStartWith(
      "dkomeza/broken: the deploy config at main aaaaaaa is refused, so nothing of it is deployed until main fixes it: ",
    );
    expect(refusals[0]).toContain("isn't YAML");
    expect(refusals[1]).toContain(`set name in ${DEPLOY_CONFIG_PATH}`);

    named.files[DEPLOY_CONFIG_PATH] = config({ name: "myapp", domain: "x.example.com" });
    named.move(COMMIT_B);
    expect((await find()).apps.map(({ entry }) => entry.name)).toEqual(["myapp"]);
  });

  test("leave out a repo whose main can't be read this loop, saying so every loop", async () => {
    const flaky = repo({}, { main: () => Promise.reject(new Error("HTTP 502")) });
    const apps = installedApps();

    for (let loop = 0; loop < 2; loop++) {
      expect((await apps.find(["dkomeza/banki"], () => flaky.source, [])).apps).toEqual([]);
    }
    expect(logged(errors)).toEqual([
      "dkomeza/banki: couldn't read its main, so its deploys wait: HTTP 502",
      "dkomeza/banki: couldn't read its main, so its deploys wait: HTTP 502",
    ]);
  });

  test("leave out a repo whose config can't be read this loop, and read it again next loop", async () => {
    let fail = true;
    const banki = repo({ [DEPLOY_CONFIG_PATH]: config() });
    const flaky: AppSource = {
      mainCommit: () => banki.source.mainCommit(),
      fileAt: (path, sha) =>
        fail ? Promise.reject(new Error("HTTP 502")) : banki.source.fileAt(path, sha),
    };
    const apps = installedApps();

    expect((await apps.find(["dkomeza/banki"], () => flaky, [])).apps).toEqual([]);
    expect(logged(errors)).toEqual([
      "dkomeza/banki: couldn't read its deploy config at main aaaaaaa, so its deploys wait: HTTP 502",
    ]);
    fail = false;
    expect((await apps.find(["dkomeza/banki"], () => flaky, [])).apps).toHaveLength(1);
  });

  test("refuse both of two repos that claim one name, until one of them moves", async () => {
    const repos = {
      "dkomeza/banki": repo({ [DEPLOY_CONFIG_PATH]: config() }),
      "someone/fork": repo({
        [DEPLOY_CONFIG_PATH]: config({ name: "banki", domain: "f.example.com" }),
      }),
    };
    const apps = installedApps();

    const found = await apps.find(Object.keys(repos), sourceIn(repos), []);

    expect(found.apps).toEqual([]);
    expect(found.refused).toEqual([
      "banki: nothing of dkomeza/banki is deployed while someone/fork claims the name banki too",
      "banki: nothing of someone/fork is deployed while dkomeza/banki claims the name banki too",
    ]);

    repos["someone/fork"].files[DEPLOY_CONFIG_PATH] = config({
      name: "fork",
      domain: "f.example.com",
    });
    repos["someone/fork"].move(COMMIT_B);
    const fixed = await apps.find(Object.keys(repos), sourceIn(repos), []);
    expect(fixed.apps.map(({ entry }) => entry.name)).toEqual(["banki", "fork"]);
  });

  test("still count the name of a repo whose main can't be read this loop", async () => {
    let up = true;
    const banki = repo(
      { [DEPLOY_CONFIG_PATH]: config() },
      { main: () => (up ? Promise.resolve(COMMIT_A) : Promise.reject(new Error("HTTP 502"))) },
    );
    const fork = repo({ [DEPLOY_CONFIG_PATH]: config({ name: "banki", domain: "f.example.com" }) });
    const apps = installedApps();
    const sources = { "dkomeza/banki": banki.source, "someone/fork": fork.source };
    const find = () => apps.find(Object.keys(sources), sourceIn(sources), []);

    expect((await find()).refused).toHaveLength(2);
    up = false;
    const found = await find();

    expect(found.apps).toEqual([]);
    expect(found.refused).toEqual([
      "banki: nothing of someone/fork is deployed while dkomeza/banki claims the name banki too",
    ]);
  });

  test("refuse a name still held by an app being torn down", async () => {
    const repos = { "dkomeza/pop": repo({ [DEPLOY_CONFIG_PATH]: config({ name: "pop" }) }) };

    const found = await installedApps().find(Object.keys(repos), sourceIn(repos), [
      { name: "pop", repo: "dkomeza/old-pop" },
    ]);

    expect(found.apps).toEqual([]);
    expect(found.refused).toEqual([
      "pop: nothing of dkomeza/pop is deployed while dkomeza/old-pop's app, which is being torn down, holds the name pop",
    ]);
  });
});

/** One installed repo's claim. */
const app = (repoName: string, name: string, domain: string) => ({
  repo: repoName,
  name,
  domain,
});

describe("picking the apps", () => {
  test("refuses both of two apps whose domains overlap, and no other", () => {
    expect(
      pickApps(
        [
          app("o/a", "a", "a.example.com"),
          app("o/b", "b", "pr.a.example.com"),
          app("o/c", "c", "c.example.com"),
        ],
        [],
      ),
    ).toEqual(
      new Map([
        ["o/a", "o/b's domain pr.a.example.com overlaps its domain a.example.com"],
        ["o/b", "o/a's domain a.example.com overlaps its domain pr.a.example.com"],
      ]),
    );
  });

  test("refuses nothing of apps with their own names and domains", () => {
    expect(
      pickApps([app("o/a", "a", "a.example.com"), app("o/b", "b", "b.example.com")], []),
    ).toEqual(new Map());
  });
});
