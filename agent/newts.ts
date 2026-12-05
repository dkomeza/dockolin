import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EntryWithSubnets } from "./app";
import { APP_NAME, type AppEntry, REPO } from "./app-config";
import { failure, lines } from "./docker";
import { newtsNames } from "./naming";
import { parseJson } from "./parse";
import { run } from "./run";
import {
  assignableRange,
  type DockerNetwork,
  newtAddress,
  parseNetworks,
  type Subnets,
  subnetsFor,
} from "./subnets";
import { writeRendered } from "./template";

// Each app's two networks and two Newts (BAN-113), which the agent keeps up
// as the Compose project `<app>-newts`, from the app's name and the subnets
// the agent picked for it (subnets.ts, BAN-120). Nothing of it comes from the
// app's repo. Its Newts are labelled with the app's name and its repo's ID
// and name, which is how the agent finds, even after a restart, an app whose repo has left the
// GitHub App's installation, to tear it down (teardown.ts, BAN-119).
//
// - `<app>-previews`: the routed container of each of the app's Previews,
//   and its Previews Newt, which serves the app's Previews site in Pangolin.
// - `<app>-long-lived`: the routed container of each of its long-lived
//   installations, and its long-lived Newt, which serves its long-lived site.
//
// Both are internal, so nothing on them leaves the host, and each is on a
// subnet of the app's own, with its Newt at `.2`: Docker hands out addresses
// from the upper half only, so after a reboot no container that starts before its
// Newt can take the Newt's address and become the proxy every `web` trusts.
// No other app's container joins either: template.ts lets a template join
// only its own app's network of its kind. The agent joins neither.

/** The Newt every app's sites run, as the Previews' Newt ran before (ADR-0008). */
export const NEWT_IMAGE =
  "fosrl/newt:1.18.1@sha256:7fed6605e0a104a337e1cb903bbb1225f80c7f6e5e56ff1eb1d70c57740d8e0f";

/** The two Newts of an app, by their service in `<app>-newts`. */
export const NEWTS = ["previews", "long-lived"] as const;
export type NewtKind = (typeof NEWTS)[number];

/** The env file of an app's Newt: PANGOLIN_ENDPOINT, NEWT_ID and NEWT_SECRET, written by the agent (sites.ts). */
export const newtEnvFile = (dir: string, app: string, kind: NewtKind) =>
  join(dir, `${app}-${kind}.env`);

type NewtsEntry = Pick<EntryWithSubnets, "name" | "repo" | "repoId" | "subnets">;

/**
 * The labels of an app's Newts: the record of the apps on the server. The
 * repo's numeric ID is the key; its full name is for people, and is
 * refreshed on the next `up` after a rename.
 */
export const APP_LABELS = {
  app: "dockolin.app",
  repoId: "dockolin.repo-id",
  repo: "dockolin.repo",
} as const;

/**
 * The Compose file of an app's `<app>-newts` project: its two internal
 * networks, and a hardened Newt on each, with its settings from its env file
 * in `envDir`, which Compose reads in the agent's container. Pure, so it is
 * unit-tested.
 */
export function newtsCompose(entry: NewtsEntry, envDir: string) {
  const appNames = newtsNames(entry.name);
  const networkOf = {
    previews: { name: appNames.previewsNetwork, subnet: entry.subnets.previews },
    "long-lived": { name: appNames.longLivedNetwork, subnet: entry.subnets.longLived },
  };
  const services: Record<string, Record<string, unknown>> = {};
  const networks: Record<string, Record<string, unknown>> = {
    // The Newts' way out, to the VPS; no container of the app's is on it.
    tunnel: {},
  };
  for (const kind of NEWTS) {
    const { name, subnet } = networkOf[kind];
    services[kind] = {
      image: NEWT_IMAGE,
      read_only: true,
      tmpfs: ["/tmp"],
      security_opt: ["no-new-privileges:true"],
      cap_drop: ["ALL"],
      restart: "unless-stopped",
      env_file: [newtEnvFile(envDir, entry.name, kind)],
      // On the Newts, not the networks: Compose would make a network again
      // to change its labels, with the app's Previews still on it.
      labels: {
        [APP_LABELS.app]: entry.name,
        [APP_LABELS.repoId]: String(entry.repoId),
        [APP_LABELS.repo]: entry.repo,
      },
      environment: { CONFIG_FILE: "/tmp/newt.json", DISABLE_SSH: "true", DISABLE_CLIENTS: "true" },
      // No Docker socket and no blueprint file: the agent alone makes resources.
      networks: { [kind]: { ipv4_address: newtAddress(subnet) }, tunnel: {} },
    };
    networks[kind] = {
      name,
      internal: true,
      ipam: { config: [{ subnet, ip_range: assignableRange(subnet) }] },
    };
  }
  return { services, networks };
}

/** Well past a first pull of Newt's image, short of hanging the loop. */
const UP_TIMEOUT_MS = 5 * 60_000;

/**
 * Brings the app's `<app>-newts` project up as {@link newtsCompose} has it:
 * a no-op while it already is, and a Newt recreated when its settings
 * changed. Throws when an env file is missing or `up` fails, and the app's
 * deploys then wait.
 */
export async function ensureNewts(entry: NewtsEntry, envDir: string): Promise<void> {
  for (const kind of NEWTS) {
    const file = newtEnvFile(envDir, entry.name, kind);
    if (!existsSync(file)) {
      throw new Error(`its ${kind} Newt's settings ${file} are missing`);
    }
  }
  const project = newtsNames(entry.name).newtsProject;
  const file = writeRendered(project, newtsCompose(entry, envDir));
  const result = await run(
    [
      "docker",
      "compose",
      "--project-name",
      project,
      "--file",
      file,
      "up",
      "--detach",
      "--remove-orphans",
    ],
    { timeoutMs: UP_TIMEOUT_MS },
  );
  if (result.exitCode !== 0) throw new Error(`${project} up ${failure(result)}`);
}

/** Long enough for a daemon with many networks, short of hanging the loop. */
const INSPECT_TIMEOUT_MS = 30_000;

/**
 * Every Docker network on the server, with its subnets: what each app's
 * networks are read back from, and what a new block keeps clear of.
 */
export async function networksOnServer(): Promise<DockerNetwork[]> {
  const ids = await run(["docker", "network", "ls", "--quiet", "--no-trunc"], {
    timeoutMs: INSPECT_TIMEOUT_MS,
  });
  if (ids.exitCode !== 0) throw new Error(`docker network ls ${failure(ids)}`);
  const list = ids.stdout.split("\n").filter((id) => id.trim() !== "");
  if (list.length === 0) return [];
  const result = await run(["docker", "network", "inspect", ...list], {
    timeoutMs: INSPECT_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) throw new Error(`docker network inspect ${failure(result)}`);
  return parseNetworks(parseJson(result.stdout, "docker network inspect"));
}

/** What a loop brings apps' networks up with: Docker in the agent, fakes in tests. */
export type NetworksDeps = {
  /** Every Docker network on the server: {@link networksOnServer} in the agent. */
  listNetworks: () => Promise<DockerNetwork[]>;
  /** Brings up `<app>-newts` on its subnets, labelled with its repo: {@link ensureNewts} in the agent. */
  ensureNewts: (entry: NewtsEntry) => Promise<void>;
  log: (line: string) => void;
};

/** An app's subnets, with its networks and Newts up, or why its deploys wait this loop. */
export type AppNetworks = { subnets: Subnets } | { waits: string };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * One loop's networks (BAN-120). Lists Docker's networks once, then gives,
 * app by app, the app's subnets (subnets.ts's subnetsFor) with its
 * `<app>-newts` brought up on them. Every block picked goes in the loop's
 * claimed blocks before `up`, so no later app this loop gets it, even when
 * that `up` fails. A new network is logged only once `up` made it. When
 * Docker's networks can't be listed, every app waits this loop.
 */
export async function loopNetworks(
  deps: NetworksDeps,
): Promise<(entry: Pick<AppEntry, "name" | "repo" | "repoId">) => Promise<AppNetworks>> {
  const networks = await deps.listNetworks().catch((error: unknown) => errorText(error));
  const claimed: string[] = [];
  return async ({ name: app, repo, repoId }) => {
    try {
      if (typeof networks === "string") {
        throw new Error(`couldn't list Docker's networks: ${networks}`);
      }
      const { subnets, picked } = subnetsFor(app, networks, claimed);
      claimed.push(subnets.previews, subnets.longLived);
      await deps.ensureNewts({ name: app, repo, repoId, subnets });
      const names = newtsNames(app);
      const nameOf = { previews: names.previewsNetwork, longLived: names.longLivedNetwork };
      for (const kind of picked) {
        deps.log(`${app}: made ${nameOf[kind]} on ${subnets[kind]}, a block of its own`);
      }
      return { subnets };
    } catch (error) {
      return {
        waits: `${app}: couldn't bring up its networks and Newts, so its deploys wait: ${errorText(error)}`,
      };
    }
  };
}

/** An app that has Newts on the server, by their labels. */
export type AppOnServer = Pick<AppEntry, "name" | "repo" | "repoId">;

/**
 * The apps in `docker ps`'s `<name>\t<repo ID>\t<repo>` lines of the Newts'
 * labels, each once, leaving out any label that isn't an app's name, a
 * repo's ID or a repo. Pure, so it is unit-tested.
 */
export function appsFromNewts(listed: string): AppOnServer[] {
  const apps = new Map<string, AppOnServer>();
  for (const line of lines(listed)) {
    const [name = "", id = "", repo = ""] = line.split("\t");
    if (APP_NAME.test(name) && /^[1-9][0-9]*$/.test(id) && REPO.test(repo) && !apps.has(name)) {
      apps.set(name, { name, repo, repoId: Number(id) });
    }
  }
  return [...apps.values()];
}

/** Every app with a Newt on the server, running or not, by its labels. */
export async function appsOnServer(): Promise<AppOnServer[]> {
  const result = await run(
    [
      "docker",
      "ps",
      "--all",
      "--filter",
      `label=${APP_LABELS.app}`,
      "--format",
      `{{.Label "${APP_LABELS.app}"}}\t{{.Label "${APP_LABELS.repoId}"}}\t{{.Label "${APP_LABELS.repo}"}}`,
    ],
    { timeoutMs: INSPECT_TIMEOUT_MS },
  );
  if (result.exitCode !== 0) throw new Error(`docker ps ${failure(result)}`);
  return appsFromNewts(result.stdout);
}
