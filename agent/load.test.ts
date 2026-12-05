import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { EntryWithSubnets } from "./app";
import { DEPLOY_CONFIG_PATH, parseDeployConfig } from "./app-config";
import { appLoader, type AppSource, type CheckRender, type ConfigAt, loadAt } from "./load";
import { formatSecretsLock, SECRETS_LOCK_PATH } from "./secrets-lock";
import { BANKI_ENTRY, exampleFile } from "./test-app";
import { TEST_RECIPIENT, VECTOR } from "./test-secrets";

// The agent reads each app's templates from its main, at the commit its
// config was read at (installed.ts), and keeps the result until main moves.
// A refused template stops only that app, and says why once per commit; a
// failed read is tried again next loop.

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
      // The worked example has no secrets lock: the secrets workflow writes banki's.
      if (path in files) return Promise.resolve(files[path]);
      return Promise.resolve(path === SECRETS_LOCK_PATH ? undefined : exampleFile(path));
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

/** The config `repo` has at `commit`, as installed.ts reads it before the loader. */
async function configAt(repo: AppSource, commit = COMMIT_A): Promise<ConfigAt> {
  const text = await repo.fileAt(DEPLOY_CONFIG_PATH, commit);
  if (text === undefined) throw new Error(`no ${DEPLOY_CONFIG_PATH}`);
  return { commit, config: parseDeployConfig(text) };
}

/** {@link loadAt} at COMMIT_A, with the config `repo` has there. */
const loadFrom = async (entry: EntryWithSubnets, repo: AppSource, checkRender: CheckRender) =>
  loadAt(entry, await configAt(repo), repo, checkRender);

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

    expect(await failure(loadFrom(ENTRY, repo, noRender))).toContain(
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
    expect(await failure(loadFrom(ENTRY, repo, renderedWith({})))).toContain(
      "services.db needs a healthcheck",
    );
    const app = await loadFrom(
      ENTRY,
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
  test("reads its secrets lock and both templates at the commit it is handed, whatever main is at now", async () => {
    // The fake's main is at COMMIT_A; the config was read at COMMIT_B.
    const { repo, reads } = source();
    const atB = await configAt(repo, COMMIT_B);
    reads.length = 0;

    const app = await loadAt(ENTRY, atB, repo, noRender);

    expect(reads).toEqual([
      `${SECRETS_LOCK_PATH}@b`,
      ".dockolin/preview.compose.yaml@b",
      ".dockolin/long-lived.compose.yaml@b",
    ]);
    expect(app.commit).toBe(COMMIT_B);
    expect(app.names.projectName(5)).toBe("banki-pr-5");
  });

  test("reads its secrets lock at that commit, and keeps it whole", async () => {
    const lock = {
      repoId: ENTRY.repoId,
      recipient: TEST_RECIPIENT,
      secrets: { [VECTOR.name]: VECTOR.armored },
    };
    const { repo } = source({ [SECRETS_LOCK_PATH]: formatSecretsLock(lock) });

    const app = await loadFrom(ENTRY, repo, noRender);

    expect(app.secretsLock).toEqual({ kind: "lock", lock });
  });

  test("still loads without a secrets lock, or with one refused: only the deploys that need a secret fail", async () => {
    const missing = await loadFrom(ENTRY, source().repo, noRender);
    const refused = await loadFrom(
      ENTRY,
      source({ [SECRETS_LOCK_PATH]: "version: 2\n" }).repo,
      noRender,
    );

    expect(missing.secretsLock).toEqual({ kind: "missing" });
    expect(refused.secretsLock).toEqual({
      kind: "refused",
      why: "version 2 isn't 1, the one this agent reads",
    });
  });

  test("reads no secrets lock when its config names no secret", async () => {
    // banki's, without the firstBoot commands that name its secrets.
    const example = parseDeployConfig(exampleFile(DEPLOY_CONFIG_PATH));
    const { previews, longLived } = example;
    if (previews === undefined || longLived === undefined) throw new Error("no pools");
    const config = {
      ...example,
      previews: { ...previews, firstBoot: [] },
      longLived: {
        ...longLived,
        environments: longLived.environments.map((each) => ({ ...each, firstBoot: [] })),
      },
    };
    const { repo, reads } = source();

    const app = await loadAt(ENTRY, { commit: COMMIT_A, config }, repo, noRender);

    expect(reads).not.toContain(`${SECRETS_LOCK_PATH}@a`);
    expect(app.secretsLock).toEqual({ kind: "missing" });
  });

  test("lets each template join only the app's own network of its kind", async () => {
    const app = await loadFrom(ENTRY, source().repo, noRender);
    const pop = await loadFrom(
      { ...ENTRY, name: "pop", repo: "dkomeza/pop" },
      source().repo,
      noRender,
    );

    expect(app.previewTemplate?.networks).toEqual(["banki-previews"]);
    expect(app.longLivedTemplate?.networks).toEqual(["banki-long-lived"]);
    expect(pop.previewTemplate?.networks).toEqual(["pop-previews"]);
    expect(pop.longLivedTemplate?.networks).toEqual(["pop-long-lived"]);
  });

  test("reserves its long-lived hosts' names, so no Slug takes edge.<domain>", async () => {
    const app = await loadFrom(ENTRY, source().repo, noRender);

    expect(app.names.isSlug("edge")).toBe(false);
    expect(app.names.isSlug("runner")).toBe(false);
    expect(app.names.isSlug("blue")).toBe(true);
  });

  test("renders each pool and installation once, so a template Compose refuses stops it now", async () => {
    const projects: string[] = [];
    await loadFrom(ENTRY, source().repo, (_, project) => {
      projects.push(project);
      return Promise.resolve();
    });

    expect(projects).toEqual(["banki-pr-1", "banki-slug-sample", "banki-edge", "banki-production"]);
  });

  test("is refused when main has no template the config names", async () => {
    expect(
      await failure(
        loadFrom(ENTRY, source({ ".dockolin/long-lived.compose.yaml": undefined }).repo, noRender),
      ),
    ).toContain(".dockolin/long-lived.compose.yaml doesn't exist");
  });

  test("is refused when a template lacks a service the config names", async () => {
    const config = exampleFile(DEPLOY_CONFIG_PATH).replace(
      "  service: web\n  port: 8080",
      "  service: proxy\n  port: 8080",
    );
    expect(
      await failure(loadFrom(ENTRY, source({ [DEPLOY_CONFIG_PATH]: config }).repo, noRender)),
    ).toContain("no service proxy");
  });

  test("is refused when a template lacks a service a lifecycle phase's command runs in", async () => {
    const config = exampleFile(DEPLOY_CONFIG_PATH).replace(
      "      service: api\n      command: [bun, run, banki, migrate]",
      "      service: worker\n      command: [bun, run, banki, migrate]",
    );
    expect(
      await failure(loadFrom(ENTRY, source({ [DEPLOY_CONFIG_PATH]: config }).repo, noRender)),
    ).toContain("no service worker");
  });
});

/** A render that gives `previews` services on the Preview template's network, and `longLived` on the long-lived one's. */
const joining =
  (previews: number, longLived: number): CheckRender =>
  (checked) => {
    const count = checked.kind === "preview" ? previews : longLived;
    const network = checked.networks[0] ?? "";
    const services = Array.from({ length: count }, (_, index) => [
      `s${index}`,
      { networks: { default: null, [network]: null } },
    ]);
    return Promise.resolve({ services: Object.fromEntries(services) });
  };

const withSubnets = (previews: string, longLived: string) => ({
  ...ENTRY,
  subnets: { previews, longLived },
});

describe("an app's room on its networks", () => {
  test("is enough for banki's every Preview and installation on a /26 and a /28", async () => {
    const app = await loadFrom(ENTRY, source().repo, joining(1, 1));

    expect(app.subnets).toEqual(ENTRY.subnets);
  });

  test("refuses a config whose Previews don't fit its Previews network, naming the limit", async () => {
    // pr.cap 5 + slug.cap 9 = 14 Previews, with 3 services each: 42 > 30.
    expect(await failure(loadFrom(ENTRY, source().repo, joining(3, 1)))).toContain(
      "banki-previews, on 172.31.255.192/26, has room for 30 containers, but its Previews (pr.cap 5 + slug.cap 9, 3 services on it each) need 42",
    );
    // A /28 holds 6, short of banki's 14.
    const small = withSubnets("172.31.255.240/28", "172.31.255.176/28");
    expect(await failure(loadFrom(small, source().repo, joining(1, 1)))).toContain(
      "has room for 6 containers, but its Previews (pr.cap 5 + slug.cap 9, 1 service on it each) need 14",
    );
  });

  test("refuses a config whose environments don't fit its long-lived network, naming the limit", async () => {
    // Edge and Production, with 4 services each: 8 > 6.
    expect(await failure(loadFrom(ENTRY, source().repo, joining(1, 4)))).toContain(
      "banki-long-lived, on 172.31.255.176/28, has room for 6 containers, but its installations (2 environments, 4 services on it each) need 8",
    );
  });

  test("counts only the pools a config has", async () => {
    const prOnly = exampleFile(DEPLOY_CONFIG_PATH).replace(/  slug:\n(?: {4}.*\n)+/, "");
    const small = withSubnets("172.31.255.240/28", "172.31.255.176/28");

    expect(
      await failure(loadFrom(small, source({ [DEPLOY_CONFIG_PATH]: prOnly }).repo, joining(2, 1))),
    ).toContain("its Previews (pr.cap 5, 2 services on it each) need 10");
  });

  test("on a /24 an app's network already has is half of it, less Docker's two", async () => {
    const old = withSubnets("172.31.255.0/24", "172.31.254.0/24");

    expect(await failure(loadFrom(old, source().repo, joining(9, 63)))).toBe("resolved");
    expect(await failure(loadFrom(old, source().repo, joining(10, 63)))).toContain(
      "has room for 126 containers, but its Previews (pr.cap 5 + slug.cap 9, 10 services on it each) need 140",
    );
  });
});

describe("the loader", () => {
  test("reads an app again only when its main moves", async () => {
    const loader = appLoader(noRender);
    const { repo, reads, move } = source();
    const atA = await configAt(repo);

    expect(await loader.load(ENTRY, atA, repo)).toBeDefined();
    expect(await loader.load(ENTRY, atA, repo)).toBeDefined();
    expect(reads.filter((read) => !read.startsWith(DEPLOY_CONFIG_PATH))).toHaveLength(3);

    move(COMMIT_B);
    const atB = await configAt(repo, COMMIT_B);
    expect((await loader.load(ENTRY, atB, repo))?.commit).toBe(COMMIT_B);
    expect(reads.filter((read) => !read.startsWith(DEPLOY_CONFIG_PATH))).toHaveLength(6);
  });

  test("gives a renamed repo's app its new full name, from the same commit and subnets, reading nothing again", async () => {
    const loader = appLoader(noRender);
    const { repo, reads } = source();
    const atA = await configAt(repo);
    expect((await loader.load(ENTRY, atA, repo))?.repo).toBe("dkomeza/banki");
    const before = reads.length;

    const renamed = { ...ENTRY, repo: "dkomeza/banki-renamed" };
    const app = await loader.load(renamed, atA, repo);

    expect(app?.repo).toBe("dkomeza/banki-renamed");
    expect(app?.name).toBe("banki");
    expect(reads).toHaveLength(before);
  });

  test("reads an app again when its subnets change, as when its network was made again", async () => {
    const loader = appLoader(noRender);
    const { repo, reads } = source();
    const atA = await configAt(repo);

    expect(await loader.load(ENTRY, atA, repo)).toBeDefined();
    const moved = withSubnets("172.31.255.128/26", "172.31.255.176/28");
    expect((await loader.load(moved, atA, repo))?.subnets).toEqual(moved.subnets);
    expect(reads.filter((read) => !read.startsWith(DEPLOY_CONFIG_PATH))).toHaveLength(6);
  });

  test("stops a refused app, saying why once per commit, until main fixes it", async () => {
    const loader = appLoader(noRender);
    const broken = source({ ".dockolin/preview.compose.yaml": undefined });
    const atA = await configAt(broken.repo);

    expect(await loader.load(ENTRY, atA, broken.repo)).toBeUndefined();
    expect(await loader.load(ENTRY, atA, broken.repo)).toBeUndefined();
    const refusals = errors.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((line: string) => line.includes("is refused"));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toContain("banki: the deploy config at main aaaaaaa is refused");
    expect(refusals[0]).toContain(".dockolin/preview.compose.yaml doesn't exist");
  });

  test("says once per commit when the secrets lock is missing, refused, or lacks a secret the config names", async () => {
    const lock = {
      repoId: ENTRY.repoId,
      recipient: TEST_RECIPIENT,
      secrets: { [VECTOR.name]: VECTOR.armored },
    };
    for (const [text, said] of [
      [
        undefined,
        `banki: main aaaaaaa has no ${SECRETS_LOCK_PATH}, which the secrets its config names come from: run the secrets workflow`,
      ],
      [
        "version: 2\n",
        `banki: ${SECRETS_LOCK_PATH} at main aaaaaaa is refused: version 2 isn't 1, the one this agent reads: run the secrets workflow`,
      ],
      [
        formatSecretsLock(lock),
        `banki: ${SECRETS_LOCK_PATH} at main aaaaaaa lacks BANKI_EDGE_EMAIL, BANKI_EDGE_PASSWORD, BANKI_PREVIEW_PASSWORD, which its config names: run the secrets workflow`,
      ],
    ] as const) {
      errors.mockClear();
      const loader = appLoader(noRender);
      const { repo } = source({ [SECRETS_LOCK_PATH]: text });
      const atA = await configAt(repo);

      expect(await loader.load(ENTRY, atA, repo)).toBeDefined();
      expect(await loader.load(ENTRY, atA, repo)).toBeDefined();
      expect(errors.mock.calls.map((call: unknown[]) => String(call[0]))).toEqual([said]);
    }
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
    const atA = await configAt(repo);

    expect(await loader.load(ENTRY, atA, flaky)).toBeUndefined();
    expect(String(errors.mock.calls[0]?.[0])).toContain(
      "banki: couldn't read its templates at main aaaaaaa",
    );
    fail = false;
    expect(await loader.load(ENTRY, atA, flaky)).toBeDefined();
  });
});
