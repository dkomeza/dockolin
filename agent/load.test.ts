import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DEPLOY_CONFIG_PATH } from "./app-config";
import { appLoader, type AppSource, type CheckRender, loadAt } from "./load";
import { BANKI_ENTRY, exampleFile } from "./test-app";

// The agent reads each app's config and templates from its main, at one
// commit, and keeps the result until main moves. A refused config stops
// only that app, and says why once per commit; a failed read is tried again
// next loop.

const ENTRY = BANKI_ENTRY;
const COMMIT_A = "a".repeat(40);
const COMMIT_B = "b".repeat(40);
const noRender: CheckRender = () => Promise.resolve();

/** banki's worked example at `main`, with `files` changed; every read is logged. */
function source(files: Record<string, string | undefined> = {}) {
  let main = COMMIT_A;
  const reads: string[] = [];
  const repo: AppSource = {
    mainCommit: () => Promise.resolve(main),
    fileAt: (path, sha) => {
      reads.push(`${path}@${sha.slice(0, 1)}`);
      return Promise.resolve(path in files ? files[path] : exampleFile(path));
    },
  };
  return {
    repo,
    reads,
    move: (sha: string) => {
      main = sha;
    },
  };
}

/** What a promise rejected with, as text, or "resolved". */
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => String(error),
  );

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

/** banki's deploy config with the `postgres` strategy, on a service `db`. */
const postgresConfig = exampleFile(DEPLOY_CONFIG_PATH).replace(
  /  snapshot:\n(?: {4}.*\n)+/,
  "  snapshot:\n    strategy: postgres\n    service: db\n    database: banki\n",
);

/** A render that gives the long-lived template's service `db` as `db`. */
const renderedWith =
  (db: Record<string, unknown>): CheckRender =>
  (checked) =>
    Promise.resolve(checked.kind === "long-lived" ? { services: { db } } : {});

describe("loading an app with the postgres strategy", () => {
  test("needs its service in the long-lived template", async () => {
    const { repo } = source({ [DEPLOY_CONFIG_PATH]: postgresConfig });

    expect(await failure(loadAt(ENTRY, COMMIT_A, repo, noRender))).toContain(
      "no service db, which the deploy config names",
    );
  });

  test("needs that service, as rendered, to mount the data volume and have a healthcheck", async () => {
    const template = exampleFile(".dockolin/long-lived.compose.yaml").replace(
      "\nnetworks:",
      "\n  db:\n    image: postgres:17\n\nnetworks:",
    );
    const { repo } = source({
      [DEPLOY_CONFIG_PATH]: postgresConfig,
      ".dockolin/long-lived.compose.yaml": template,
    });
    expect(await failure(loadAt(ENTRY, COMMIT_A, repo, renderedWith({})))).toContain(
      "services.db needs a healthcheck",
    );
    const app = await loadAt(
      ENTRY,
      COMMIT_A,
      repo,
      renderedWith({
        healthcheck: { test: ["CMD", "pg_isready"] },
        volumes: [{ type: "volume", source: "data", target: "/var/lib/postgresql" }],
      }),
    );
    expect(app.config.longLived?.snapshot.strategy).toBe("postgres");
  });
});

describe("loading an app", () => {
  test("reads the config and both templates at main's one commit", async () => {
    const { repo, reads } = source();

    const app = await loadAt(ENTRY, COMMIT_A, repo, noRender);

    expect(reads).toEqual([
      `${DEPLOY_CONFIG_PATH}@a`,
      ".dockolin/preview.compose.yaml@a",
      ".dockolin/long-lived.compose.yaml@a",
    ]);
    expect(app.commit).toBe(COMMIT_A);
    expect(app.names.projectName(5)).toBe("banki-pr-5");
  });

  test("lets each template join only the app's own network of its kind", async () => {
    const app = await loadAt(ENTRY, COMMIT_A, source().repo, noRender);
    const pop = await loadAt(
      { ...ENTRY, name: "pop", repo: "dkomeza/pop" },
      COMMIT_A,
      source().repo,
      noRender,
    );

    expect(app.previewTemplate?.networks).toEqual(["banki-previews"]);
    expect(app.longLivedTemplate?.networks).toEqual(["banki-long-lived"]);
    expect(pop.previewTemplate?.networks).toEqual(["pop-previews"]);
    expect(pop.longLivedTemplate?.networks).toEqual(["pop-long-lived"]);
  });

  test("reserves its long-lived hosts' names, so no Slug takes edge.<domain>", async () => {
    const app = await loadAt(ENTRY, COMMIT_A, source().repo, noRender);

    expect(app.names.isSlug("edge")).toBe(false);
    expect(app.names.isSlug("runner")).toBe(false);
    expect(app.names.isSlug("blue")).toBe(true);
  });

  test("renders each pool and installation once, so a template Compose refuses stops it now", async () => {
    const projects: string[] = [];
    await loadAt(ENTRY, COMMIT_A, source().repo, (_, project) => {
      projects.push(project);
      return Promise.resolve();
    });

    expect(projects).toEqual(["banki-pr-1", "banki-slug-sample", "banki-edge", "banki-production"]);
  });

  test("is refused when main has no config, or no template it names", async () => {
    expect(
      await failure(
        loadAt(ENTRY, COMMIT_A, source({ [DEPLOY_CONFIG_PATH]: undefined }).repo, noRender),
      ),
    ).toContain(".dockolin/deploy.yaml doesn't exist on main aaaaaaa");
    expect(
      await failure(
        loadAt(
          ENTRY,
          COMMIT_A,
          source({ ".dockolin/long-lived.compose.yaml": undefined }).repo,
          noRender,
        ),
      ),
    ).toContain(".dockolin/long-lived.compose.yaml doesn't exist");
  });

  test("is refused when a template lacks a service the config names", async () => {
    const config = exampleFile(DEPLOY_CONFIG_PATH).replace(
      "  service: web\n  port: 8080",
      "  service: proxy\n  port: 8080",
    );
    expect(
      await failure(
        loadAt(ENTRY, COMMIT_A, source({ [DEPLOY_CONFIG_PATH]: config }).repo, noRender),
      ),
    ).toContain("no service proxy");
  });

  test("is refused when a template lacks a service a lifecycle phase's command runs in", async () => {
    const config = exampleFile(DEPLOY_CONFIG_PATH).replace(
      "      service: api\n      command: [bun, run, banki, migrate]",
      "      service: worker\n      command: [bun, run, banki, migrate]",
    );
    expect(
      await failure(
        loadAt(ENTRY, COMMIT_A, source({ [DEPLOY_CONFIG_PATH]: config }).repo, noRender),
      ),
    ).toContain("no service worker");
  });
});

describe("the loader", () => {
  test("reads an app again only when its main moves", async () => {
    const loader = appLoader(noRender);
    const { repo, reads, move } = source();

    expect(await loader.load(ENTRY, repo)).toBeDefined();
    expect(await loader.load(ENTRY, repo)).toBeDefined();
    expect(reads).toHaveLength(3);

    move(COMMIT_B);
    expect((await loader.load(ENTRY, repo))?.commit).toBe(COMMIT_B);
    expect(reads).toHaveLength(6);
  });

  test("stops a refused app, saying why once per commit, until main fixes it", async () => {
    const loader = appLoader(noRender);
    const broken = source({ [DEPLOY_CONFIG_PATH]: "domain: [" });

    expect(await loader.load(ENTRY, broken.repo)).toBeUndefined();
    expect(await loader.load(ENTRY, broken.repo)).toBeUndefined();
    const refusals = errors.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((line: string) => line.includes("is refused"));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain("banki: the deploy config at main aaaaaaa is refused");
    expect(refusals[0]).toContain("isn't YAML");
  });

  test("tries a failed read again next loop, without counting it as the config's fault", async () => {
    const loader = appLoader(noRender);
    let fail = true;
    const { repo } = source();
    const flaky: AppSource = {
      mainCommit: () => repo.mainCommit(),
      fileAt: (path, sha) =>
        fail ? Promise.reject(new Error("HTTP 502")) : repo.fileAt(path, sha),
    };

    expect(await loader.load(ENTRY, flaky)).toBeUndefined();
    fail = false;
    expect(await loader.load(ENTRY, flaky)).toBeDefined();
  });

  test("waits when main itself can't be read", async () => {
    const loader = appLoader(noRender);

    expect(
      await loader.load(ENTRY, {
        mainCommit: () => Promise.reject(new Error("HTTP 401")),
        fileAt: () => Promise.resolve(undefined),
      }),
    ).toBeUndefined();
    expect(String(errors.mock.calls[0]?.[0])).toContain("couldn't read dkomeza/banki's main");
  });
});
