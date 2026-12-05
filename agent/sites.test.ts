import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreatedSite, Site } from "./pangolin";
import { ensureSites, parseNewtFile, siteStep, type SitesApi } from "./sites";

// Each app's two Pangolin sites, which the agent makes, and its Newts' env
// files, which heal themselves (BAN-121): the sites' niceIds are the record.

const ENDPOINT = "https://pangolin.example.com";
const site = (siteId: number, newtId: string | undefined, type = "newt"): Site => ({
  siteId,
  niceId: "pop-previews",
  type,
  newtId,
});
const file = (newtId: string, secret = "s", endpoint = ENDPOINT) =>
  `PANGOLIN_ENDPOINT=${endpoint}\nNEWT_ID=${newtId}\nNEWT_SECRET=${secret}\n`;

describe("what a site and its Newt's file need", () => {
  test("a missing site is made, whatever the file holds", () => {
    expect(siteStep(undefined, undefined, ENDPOINT)).toEqual({ kind: "create" });
    expect(siteStep(undefined, parseNewtFile(file("old")), ENDPOINT)).toEqual({ kind: "create" });
  });

  test("a site whose file is missing, or holds another Newt's ID, is re-keyed", () => {
    expect(siteStep(site(7, "n7"), undefined, ENDPOINT)).toEqual({
      kind: "re-key",
      siteId: 7,
      newtId: "n7",
      why: "its Newt's settings were missing",
    });
    expect(siteStep(site(7, "n7"), parseNewtFile(file("n6")), ENDPOINT)).toMatchObject({
      kind: "re-key",
      why: "its Newt's settings were for another Newt",
    });
    expect(siteStep(site(7, "n7"), parseNewtFile("NEWT_ID=n7\n"), ENDPOINT)).toMatchObject({
      kind: "re-key",
    });
  });

  test("a site whose file is its Newt's is kept, and rewritten only for a new endpoint", () => {
    expect(siteStep(site(7, "n7"), parseNewtFile(file("n7")), ENDPOINT)).toEqual({
      kind: "keep",
      siteId: 7,
    });
    expect(
      siteStep(site(7, "n7"), parseNewtFile(file("n7", "s", "https://old.example.com")), ENDPOINT),
    ).toEqual({
      kind: "rewrite",
      siteId: 7,
      settings: { endpoint: ENDPOINT, newtId: "n7", secret: "s" },
    });
  });

  test("a site that isn't a Newt's, or has no Newt, is refused, not touched", () => {
    expect(() => siteStep(site(7, undefined, "wireguard"), undefined, ENDPOINT)).toThrow(
      "pop-previews is a wireguard site, not a Newt site",
    );
    expect(() => siteStep(site(7, undefined), undefined, ENDPOINT)).toThrow(
      "pop-previews has no Newt",
    );
  });
});

describe("a Newt's env file", () => {
  test("is read as Compose writes it, with surrounding whitespace dropped", () => {
    expect(parseNewtFile(`# a comment\n${file("n7", "x=y")}\n`)).toEqual({
      endpoint: ENDPOINT,
      newtId: "n7",
      secret: "x=y",
    });
  });
});

/** A fake org's sites: `pop-previews` exists as site 7, with Newt n7. */
function fakeSites() {
  const sites = new Map<string, Site>([["pop-previews", { ...site(7, "n7") }]]);
  const calls: string[] = [];
  let failReKey = false;
  let nextId = 20;
  const api: SitesApi = {
    site: (niceId) => {
      calls.push(`get ${niceId}`);
      const found = sites.get(niceId);
      return Promise.resolve(found === undefined ? undefined : { ...found });
    },
    createSite: (niceId): Promise<CreatedSite> => {
      calls.push(`create ${niceId}`);
      const created = { siteId: ++nextId, newtId: `id-${niceId}`, secret: `made-${niceId}` };
      sites.set(niceId, { siteId: created.siteId, niceId, type: "newt", newtId: created.newtId });
      return Promise.resolve(created);
    },
    reKeySite: (siteId, secret) => {
      calls.push(`re-key ${siteId} ${secret}`);
      return failReKey ? Promise.reject(new Error("Pangolin said no")) : Promise.resolve();
    },
  };
  return {
    api,
    calls,
    sites,
    failReKey: () => {
      failReKey = true;
    },
  };
}

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});
function newtsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dockolin-newts-"));
  dirs.push(dir);
  return dir;
}

/** The message a promise is rejected with, or undefined when it resolves. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

let secrets = 0;
const options = (api: SitesApi, dir: string) => ({
  pangolin: api,
  dir,
  endpoint: ENDPOINT,
  newSecret: () => `chosen-${++secrets}`,
});

describe("an app's sites", () => {
  test("of a new app are made, and each Newt's settings written to its own 0600 file", async () => {
    const { api, calls } = fakeSites();
    const dir = newtsDir();

    const result = await ensureSites("shop", options(api, dir));

    expect(calls).toEqual([
      "get shop-previews",
      "create shop-previews",
      "get shop-long-lived",
      "create shop-long-lived",
    ]);
    expect(result.siteIds).toEqual({ previews: 21, longLived: 22 });
    expect(readFileSync(join(dir, "shop-previews.env"), "utf8")).toBe(
      file("id-shop-previews", "made-shop-previews"),
    );
    expect(readFileSync(join(dir, "shop-long-lived.env"), "utf8")).toBe(
      file("id-shop-long-lived", "made-shop-long-lived"),
    );
    expect(statSync(join(dir, "shop-previews.env")).mode & 0o777).toBe(0o600);
    expect(result.done).toEqual([
      "made its Pangolin site shop-previews (21), and wrote its Newt's settings",
      "made its Pangolin site shop-long-lived (22), and wrote its Newt's settings",
    ]);
  });

  test("whose Newt's file was lost are re-keyed with a new secret of the agent's own, and the file written", async () => {
    const { api, calls } = fakeSites();
    const dir = newtsDir();
    writeFileSync(join(dir, "pop-long-lived.env"), file("id-pop-long-lived"));
    await ensureSites("pop", options(api, dir));
    calls.length = 0;
    rmSync(join(dir, "pop-previews.env"));

    const result = await ensureSites("pop", options(api, dir));

    const reKey = calls.find((call) => call.startsWith("re-key 7 "));
    const secret = reKey?.split(" ")[2] ?? "";
    expect(secret).toStartWith("chosen-");
    expect(readFileSync(join(dir, "pop-previews.env"), "utf8")).toBe(file("n7", secret));
    expect(calls.filter((call) => call.startsWith("create"))).toEqual([]);
    expect(result.done).toEqual([
      "re-keyed its Pangolin site pop-previews (7), since its Newt's settings were missing, and wrote them",
    ]);
  });

  test("whose Newt's file holds another Newt's ID are re-keyed, and the file rewritten", async () => {
    const { api, calls } = fakeSites();
    const dir = newtsDir();
    writeFileSync(join(dir, "pop-previews.env"), file("hand-made-newt", "old"));

    const result = await ensureSites("pop", options(api, dir));

    const reKey = calls.find((call) => call.startsWith("re-key 7 "));
    const secret = reKey?.split(" ")[2] ?? "";
    expect(secret).toStartWith("chosen-");
    expect(readFileSync(join(dir, "pop-previews.env"), "utf8")).toBe(file("n7", secret));
    expect(result.done).toContain(
      "re-keyed its Pangolin site pop-previews (7), since its Newt's settings were for another Newt, and wrote them",
    );
  });

  test("whose Newt's file has another endpoint get it rewritten, keeping the Newt's ID and secret, with no re-key", async () => {
    const { api, calls } = fakeSites();
    const dir = newtsDir();
    // pop-long-lived made, and its file written, first.
    writeFileSync(join(dir, "pop-previews.env"), file("n7"));
    await ensureSites("pop", options(api, dir));
    writeFileSync(join(dir, "pop-previews.env"), file("n7", "kept", "https://old.example.com"));
    calls.length = 0;

    const result = await ensureSites("pop", options(api, dir));

    expect(readFileSync(join(dir, "pop-previews.env"), "utf8")).toBe(file("n7", "kept"));
    expect(calls).toEqual(["get pop-previews", "get pop-long-lived"]);
    expect(result.done).toEqual([`rewrote its pop-previews Newt's settings for ${ENDPOINT}`]);
  });

  test("sweep up the staged files an earlier, cut-short write left beside the app's Newts' files, and only the app's", async () => {
    const { api } = fakeSites();
    const dir = newtsDir();
    writeFileSync(join(dir, "pop-previews.env"), file("n7"));
    writeFileSync(join(dir, "pop-previews.env.0a1b2c3d.new"), file("n7", "dead"));
    writeFileSync(join(dir, "pop-long-lived.env.deadbeef.new"), "PANGOLIN_");
    writeFileSync(join(dir, "shop-previews.env.0a1b2c3d.new"), file("other"));

    await ensureSites("pop", options(api, dir));

    expect(readdirSync(dir).toSorted()).toEqual([
      "pop-long-lived.env",
      "pop-previews.env",
      "shop-previews.env.0a1b2c3d.new",
    ]);
  });

  test("deleted by hand are made again, and their files rewritten", async () => {
    const { api, sites } = fakeSites();
    const dir = newtsDir();
    await ensureSites("pop", options(api, dir));
    sites.delete("pop-long-lived");

    const result = await ensureSites("pop", options(api, dir));

    expect(readFileSync(join(dir, "pop-long-lived.env"), "utf8")).toBe(
      file("id-pop-long-lived", "made-pop-long-lived"),
    );
    expect(result.done).toEqual([
      "made its Pangolin site pop-long-lived (22), and wrote its Newt's settings",
    ]);
  });

  test("whose files are their Newts' are left alone", async () => {
    const { api, calls } = fakeSites();
    const dir = newtsDir();
    await ensureSites("pop", options(api, dir));
    const before = readFileSync(join(dir, "pop-previews.env"), "utf8");
    calls.length = 0;

    const result = await ensureSites("pop", options(api, dir));

    expect(calls).toEqual(["get pop-previews", "get pop-long-lived"]);
    expect(result.done).toEqual([]);
    expect(readFileSync(join(dir, "pop-previews.env"), "utf8")).toBe(before);
  });

  test("keep their Newt's file as it was when the re-key fails, with nothing half-written left", async () => {
    const { api, failReKey } = fakeSites();
    const dir = newtsDir();
    writeFileSync(join(dir, "pop-previews.env"), file("other"));
    failReKey();

    expect(await rejection(ensureSites("pop", options(api, dir)))).toBe("Pangolin said no");

    expect(readFileSync(join(dir, "pop-previews.env"), "utf8")).toBe(file("other"));
    expect(readdirSync(dir)).toEqual(["pop-previews.env"]);
  });

  test("are never re-keyed when the Newt's file can't be written", async () => {
    const { api, calls } = fakeSites();
    const dir = join(newtsDir(), "missing");

    expect(await rejection(ensureSites("pop", options(api, dir)))).toBeString();

    expect(calls.filter((call) => call.startsWith("re-key"))).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  test("refuse a value Compose would misread in a Newt's env file", async () => {
    const { api, sites } = fakeSites();
    sites.set("pop-previews", { ...site(7, "n7 $X") });

    expect(await rejection(ensureSites("pop", options(api, newtsDir())))).toContain(
      "can't go in an env file",
    );
  });
});
