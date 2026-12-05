import { existsSync } from "node:fs";
import { join } from "node:path";
import type { EntryWithSubnets } from "./app";
import { failure } from "./docker";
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
// as the Compose project `<app>-newts`, from the app's line in the server's
// list of apps and the subnets the agent picked for it (subnets.ts, BAN-120).
// Nothing of it comes from the app's repo.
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

/** The env file of an app's Newt: PANGOLIN_ENDPOINT, NEWT_ID and NEWT_SECRET, written by bootstrap. */
export const newtEnvFile = (dir: string, app: string, kind: NewtKind) =>
  join(dir, `${app}-${kind}.env`);

type NewtsEntry = Pick<EntryWithSubnets, "name" | "subnets">;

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
      throw new Error(`its ${kind} Newt's settings ${file} are missing: run bootstrap`);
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
  /** Brings up `<app>-newts` on its subnets: {@link ensureNewts} in the agent. */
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
): Promise<(app: string) => Promise<AppNetworks>> {
  const networks = await deps.listNetworks().catch((error: unknown) => errorText(error));
  const claimed: string[] = [];
  return async (app) => {
    try {
      if (typeof networks === "string") {
        throw new Error(`couldn't list Docker's networks: ${networks}`);
      }
      const { subnets, picked } = subnetsFor(app, networks, claimed);
      claimed.push(subnets.previews, subnets.longLived);
      await deps.ensureNewts({ name: app, subnets });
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
