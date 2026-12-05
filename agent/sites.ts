import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { newtsNames } from "./naming";
import { NEWTS, newtEnvFile, type NewtKind } from "./newts";
import type { Pangolin, Site } from "./pangolin";

// Each app's two Pangolin sites, `<app>-previews` and `<app>-long-lived`,
// each served by one of its Newts (newts.ts), which the agent makes through
// Pangolin's Integration API (BAN-121). The sites' niceIds are the record:
// every loop the agent finds each one by its niceId, and makes it when it is
// missing. A Newt's secret comes back only from the site's create, or from a
// re-key with a secret the agent chooses, so the Newt's env file is the only
// copy, and it heals itself:
//
// - a site that is missing is made, and its file written anew;
// - a site whose file is missing, or holds another Newt's ID, is re-keyed
//   with a new secret, and its file written;
// - a file with another endpoint is rewritten, keeping its Newt's ID and secret.
//
// Nothing hand-made is adopted: a site of the right niceId is the app's,
// whoever made it. Only the app's own two niceIds are ever looked up.

/** What a Newt's env file holds: PANGOLIN_ENDPOINT, NEWT_ID and NEWT_SECRET. */
export type NewtSettings = { endpoint: string; newtId: string; secret: string };

/** The settings in a Newt's env file, each undefined when the file lacks it. */
export type NewtFile = Partial<NewtSettings>;

const KEYS = { PANGOLIN_ENDPOINT: "endpoint", NEWT_ID: "newtId", NEWT_SECRET: "secret" } as const;

const isKey = (key: string): key is keyof typeof KEYS => Object.hasOwn(KEYS, key);

/** The settings of a Newt's env file's text, `KEY=value` lines, as Compose reads them. */
export function parseNewtFile(text: string): NewtFile {
  const settings: NewtFile = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const at = line.indexOf("=");
    if (line.startsWith("#") || at < 0) continue;
    const key = line.slice(0, at).trim();
    if (isKey(key)) settings[KEYS[key]] = line.slice(at + 1).trim();
  }
  return settings;
}

/**
 * A value Compose reads back unchanged from an env file: no whitespace, no
 * quotes, no backslash and no `$`, which Compose would interpolate.
 */
const ENV_VALUE = /^[^\s"'`$\\]+$/;

/** A Newt's env file's text, refusing a value Compose would misread. */
export function newtFileText(settings: NewtSettings): string {
  for (const [name, value] of Object.entries(settings)) {
    if (!ENV_VALUE.test(value)) {
      throw new Error(`the Newt's ${name} ${JSON.stringify(value)} can't go in an env file`);
    }
  }
  return `PANGOLIN_ENDPOINT=${settings.endpoint}\nNEWT_ID=${settings.newtId}\nNEWT_SECRET=${settings.secret}\n`;
}

/** What one site and its Newt's file need, from what Pangolin and the file hold. */
export type SiteStep =
  | { kind: "create" }
  | { kind: "re-key"; siteId: number; newtId: string; why: string }
  | { kind: "rewrite"; siteId: number; settings: NewtSettings }
  | { kind: "keep"; siteId: number };

/**
 * What the site `site` (undefined when the org has none of its niceId) and
 * its Newt's file `file` (undefined when it is missing) need for the Newt to
 * reach Pangolin at `endpoint`. Throws for a site that isn't a Newt's, which
 * the agent never touches.
 */
export function siteStep(
  site: Site | undefined,
  file: NewtFile | undefined,
  endpoint: string,
): SiteStep {
  if (site === undefined) return { kind: "create" };
  if (site.type !== "newt") {
    throw new Error(
      `the Pangolin site ${site.niceId} is a ${site.type} site, not a Newt site: delete it, and the agent makes it again`,
    );
  }
  if (site.newtId === undefined) {
    throw new Error(
      `the Pangolin site ${site.niceId} has no Newt: delete it, and the agent makes it again`,
    );
  }
  const reKey = (why: string): SiteStep => ({
    kind: "re-key",
    siteId: site.siteId,
    newtId: site.newtId ?? "",
    why,
  });
  if (file === undefined) return reKey("its Newt's settings were missing");
  if (file.newtId !== site.newtId) return reKey("its Newt's settings were for another Newt");
  if (file.secret === undefined || file.secret === "") {
    return reKey("its Newt's settings had no secret");
  }
  if (file.endpoint !== endpoint) {
    return {
      kind: "rewrite",
      siteId: site.siteId,
      settings: { endpoint, newtId: site.newtId, secret: file.secret },
    };
  }
  return { kind: "keep", siteId: site.siteId };
}

/** The Pangolin calls the sites need: pangolin.ts's adapter in the agent, a fake in tests. */
export type SitesApi = Pick<Pangolin, "site" | "createSite" | "reKeySite">;

export type SitesOptions = {
  pangolin: SitesApi;
  /** Where the Newts' env files are: config.ts's NEWTS_DIR in the agent. */
  dir: string;
  /** The Newts' PANGOLIN_ENDPOINT: NEWT_ENDPOINT in agent.env. */
  endpoint: string;
  /** A new Newt secret: 32 random bytes by default. */
  newSecret?: () => string;
};

/** The numeric IDs of an app's two sites, and what was done to them, for the log. */
export type EnsuredSites = { siteIds: { previews: number; longLived: number }; done: string[] };

const randomSecret = () => randomBytes(32).toString("base64url");

/**
 * Finds or makes the app's two sites, and brings each Newt's env file in
 * line with its site, as the top of this file says. Throws when Pangolin or
 * a file fails, and the app's deploys then wait.
 */
export async function ensureSites(app: string, options: SitesOptions): Promise<EnsuredSites> {
  const names = newtsNames(app);
  const niceIdOf: Record<NewtKind, string> = {
    previews: names.previewsSite,
    "long-lived": names.longLivedSite,
  };
  const siteIds: Record<NewtKind, number> = { previews: 0, "long-lived": 0 };
  const done: string[] = [];
  for (const kind of NEWTS) {
    const niceId = niceIdOf[kind];
    const path = newtEnvFile(options.dir, app, kind);
    sweepStaged(path);
    const step = siteStep(
      await options.pangolin.site(niceId),
      readNewtFile(path),
      options.endpoint,
    );
    switch (step.kind) {
      case "create": {
        const made = await options.pangolin.createSite(niceId);
        writeAtomically(path, newtFileText({ endpoint: options.endpoint, ...made }));
        siteIds[kind] = made.siteId;
        done.push(
          `made its Pangolin site ${niceId} (${made.siteId}), and wrote its Newt's settings`,
        );
        break;
      }
      case "re-key": {
        const secret = (options.newSecret ?? randomSecret)();
        // Written aside first, so a file that can't be written never costs
        // the running Newt its secret, and moved in once Pangolin has it.
        const staged = stage(
          path,
          newtFileText({ endpoint: options.endpoint, newtId: step.newtId, secret }),
        );
        try {
          await options.pangolin.reKeySite(step.siteId, secret);
        } catch (error) {
          rmSync(staged, { force: true });
          throw error;
        }
        renameSync(staged, path);
        siteIds[kind] = step.siteId;
        done.push(
          `re-keyed its Pangolin site ${niceId} (${step.siteId}), since ${step.why}, and wrote them`,
        );
        break;
      }
      case "rewrite":
        writeAtomically(path, newtFileText(step.settings));
        siteIds[kind] = step.siteId;
        done.push(`rewrote its ${niceId} Newt's settings for ${options.endpoint}`);
        break;
      case "keep":
        siteIds[kind] = step.siteId;
        break;
    }
  }
  return { siteIds: { previews: siteIds.previews, longLived: siteIds["long-lived"] }, done };
}

/** A Newt's env file's settings, or undefined when it is missing. Any other failure throws. */
function readNewtFile(path: string): NewtFile | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isErrno(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  return parseNewtFile(text);
}

/** Writes `text` beside `path`, 0600, and gives the staged file's path. A half-written one is removed. */
function stage(path: string, text: string): string {
  const staged = `${path}.${randomBytes(4).toString("hex")}.new`;
  try {
    writeFileSync(staged, text, { mode: 0o600, flag: "wx" });
  } catch (error) {
    // Another's, by a one-in-four-billion chance, when it exists already.
    if (!(isErrno(error) && error.code === "EEXIST")) rmSync(staged, { force: true });
    throw error;
  }
  return staged;
}

/**
 * Removes the files an earlier, cut-short write staged beside `path`,
 * `<path>.<hex>.new`. Their secrets are dead: Pangolin either never took
 * them, or the file they were for is re-keyed again.
 */
function sweepStaged(path: string): void {
  const prefix = `${basename(path)}.`;
  let names: string[];
  try {
    names = readdirSync(dirname(path));
  } catch (error) {
    // No directory yet: nothing to sweep, and the write says why it fails.
    if (isErrno(error) && error.code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (name.startsWith(prefix) && /^[0-9a-f]{8}\.new$/.test(name.slice(prefix.length))) {
      rmSync(join(dirname(path), name), { force: true });
    }
  }
}

const isErrno = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error;

/** Replaces `path` with `text` at once, so a reader never sees half of it. */
function writeAtomically(path: string, text: string): void {
  renameSync(stage(path, text), path);
}
