import type { Names } from "./naming";
import { isRecord } from "./parse";
import {
  type DeploymentStatus,
  type ImageDigests,
  isWaiting,
  type PangolinResource,
  type PlanParts,
  type ServiceState,
} from "./planner";

// The long-lived pool's one decision, beside planner.ts's and
// slug-planner.ts's (ADR-0017): given what Docker says of an app's
// long-lived installations (such as an Edge and a Production) and their newest
// Deployments, which actions bring them in line. There is no cap and no eviction here, and
// neither Preview pool ever sees these installations. It is pure, and the
// agent keeps no state of its own: the previous images to roll back to are
// read back from the Deployments, so a restart loses nothing (ADR-0008).

/** A long-lived installation's Deployment, as the app's workflows create it. */
export type LongLivedDeployment = {
  /** The installation's environment, as the deploy config names it. */
  environment: string;
  id: number;
  /** The commit it deploys: the Deployment's ref. */
  sha: string;
  createdAt: Date;
  /** Its latest status, or undefined when it has none yet. */
  status: DeploymentStatus | undefined;
  description: string | undefined;
  /** Its payload, decoded but not yet checked: see {@link longLivedPayload}. */
  payload: unknown;
};

/** The installation's Compose project, from its containers' labels. */
export type LongLivedProject = {
  sha: string | undefined;
  deployedAt: Date | undefined;
  digests: ImageDigests | undefined;
  /** The state of each of its template's services. */
  services: Record<string, ServiceState>;
};

/** The installation's data volume: missing, or there, with the Deployment whose first boot made it. */
export type LongLivedVolume =
  | { exists: false }
  | { exists: true; deploymentId: number | undefined };

export type LongLivedInstallation = {
  project: LongLivedProject | undefined;
  volume: LongLivedVolume;
};

/** What the long-lived planner needs to know of the app. */
export type LongLivedApp = {
  /** Its installations, in deploy order, and whether a Reset may clear each. */
  environments: { name: string; resettable: boolean }[];
  /** Each built service's image, `ghcr.io/<owner>/<name>`, which a payload's digests pin. */
  images: Record<string, string>;
};

export type LongLivedPlanInput = {
  app: LongLivedApp;
  installations: Record<string, LongLivedInstallation>;
  /** Every Deployment of the installations' environments read, good payloads or not. */
  deployments: LongLivedDeployment[];
  now: Date;
};

/** The images a Deployment deploys, and the commit they were built from. */
export type Release = { deploymentId: number; sha: string; digests: ImageDigests };

/** Every long-lived pool action says so. */
type InLongLivedPool<T> = T & { pool: "long-lived"; environment: string };

export type LongLivedAction = InLongLivedPool<
  /**
   * Deploy the newest Deployment onto the installation, keeping its data:
   * see long-lived-deploy.ts.
   */
  | {
      kind: "deploy";
      sha: string;
      deploymentId: number;
      digests: ImageDigests;
      /**
       * The data volume as it is: `missing` and `own` (left by this same
       * Deployment's interrupted first boot) make a first boot, and `kept` is
       * the installation's data, which is never removed.
       */
      volume: "missing" | "own" | "kept";
      /**
       * A Reset (see {@link isReset}): the data volume is cleared after its
       * Snapshot, then beforeStart and firstBoot run. Only on a `resettable`
       * environment.
       */
      reset: boolean;
      /** The newest `success` Deployment's images, to roll back to, if there is one. */
      rollbackTo: Release | undefined;
      /** Images of the installation's own older Deployments, removed after a success. */
      staleImages: string[];
      deployedAt: Date;
    }
  | { kind: "mark-inactive"; deploymentId: number; reason: "superseded" }
  /** Mark a Deployment whose payload isn't `{ sha, <service>: <digest>, … }` for its commit a failure. */
  | { kind: "mark-invalid"; deploymentId: number }
>;

type Deploy = Extract<LongLivedAction, { kind: "deploy" }>;

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * The images a Deployment's payload names, or undefined for any payload but
 * `{ sha, <service>: <digest>, … }` with a digest for each of `services` (the
 * built ones): each `sha256:` and 64 hex characters, and `sha` the
 * Deployment's own commit. Other fields, such as a reset mark, are ignored.
 */
export function longLivedPayload(
  deployment: Pick<LongLivedDeployment, "sha" | "payload">,
  services: string[],
): ImageDigests | undefined {
  const payload = deployment.payload;
  if (!isRecord(payload)) return undefined;
  const { sha } = payload;
  if (typeof sha !== "string" || sha.toLowerCase() !== deployment.sha.toLowerCase()) {
    return undefined;
  }
  const digests: ImageDigests = {};
  for (const service of services) {
    const digest = payload[service];
    if (typeof digest !== "string" || !DIGEST.test(digest)) return undefined;
    digests[service] = digest;
  }
  return digests;
}

/** Whether a Deployment carries the reset mark: `reset: true` in its payload, and nothing else. */
const hasResetMark = (deployment: Pick<LongLivedDeployment, "payload">): boolean =>
  isRecord(deployment.payload) && deployment.payload.reset === true;

/**
 * Whether the newest Deployment of a `resettable` environment (an Edge, say)
 * deploys as a Reset: it carries the mark, or an older one still waiting with
 * a good payload does, which it supersedes. So a Reset is never lost to a
 * newer push. One a restart cut short once it cleared the database is
 * finished by whichever deploy comes next, from the Reset mark in the volume
 * (snapshot.ts). Any other environment is never reset.
 */
function isReset(
  resettable: boolean,
  [newest, ...older]: LongLivedDeployment[],
  services: string[],
): boolean {
  if (!resettable || newest === undefined) return false;
  return (
    hasResetMark(newest) ||
    older.some(
      (deployment) =>
        hasResetMark(deployment) &&
        isWaiting(deployment) &&
        longLivedPayload(deployment, services) !== undefined,
    )
  );
}

export function planLongLived(input: LongLivedPlanInput): LongLivedAction[] {
  const { upkeep, deploys } = planLongLivedParts(input);
  return [...upkeep, ...deploys];
}

export function planLongLivedParts(input: LongLivedPlanInput): PlanParts<LongLivedAction> {
  const upkeep: LongLivedAction[] = [];
  const deploys: Deploy[] = [];
  const services = Object.keys(input.app.images);
  const payloadOf = (deployment: LongLivedDeployment) => longLivedPayload(deployment, services);
  const refsOf = (digests: ImageDigests | undefined) => refsIn(digests, input.app.images);
  for (const { name: environment, resettable } of input.app.environments) {
    const own = newestFirst(input.deployments.filter((d) => d.environment === environment));
    const [newest, ...older] = own;
    if (newest === undefined) continue;

    // A bad payload is never deployed, and marked a failure once.
    for (const deployment of own) {
      if (payloadOf(deployment) === undefined && isWaiting(deployment)) {
        upkeep.push({
          pool: "long-lived",
          environment,
          kind: "mark-invalid",
          deploymentId: deployment.id,
        });
      }
    }
    // Only the newest is ever deployed: the older ones still waiting never
    // will be.
    for (const deployment of older) {
      if (payloadOf(deployment) !== undefined && isWaiting(deployment)) {
        upkeep.push({
          pool: "long-lived",
          environment,
          kind: "mark-inactive",
          deploymentId: deployment.id,
          reason: "superseded",
        });
      }
    }

    // One that ended, in a success or a failure, leaves nothing to do: the
    // agent never brings back a project someone stopped, and a redeploy is a
    // new Deployment. An `in_progress` one was cut short by a restart, so it
    // is done again.
    const digests = payloadOf(newest);
    if (digests === undefined || !isWaiting(newest)) continue;
    const volume = input.installations[environment]?.volume ?? { exists: false };
    const rollbackTo = newestSuccess(own, services);
    const keep = new Set([
      ...refsOf(digests),
      ...(rollbackTo === undefined ? [] : refsOf(rollbackTo.digests)),
      ...input.app.environments
        .filter((other) => other.name !== environment)
        .flatMap((other) => inUseBy(other.name, input)),
    ]);
    deploys.push({
      pool: "long-lived",
      environment,
      kind: "deploy",
      sha: newest.sha,
      deploymentId: newest.id,
      digests,
      volume: !volume.exists ? "missing" : volume.deploymentId === newest.id ? "own" : "kept",
      reset: isReset(resettable, own, services),
      rollbackTo,
      staleImages: [...new Set(own.flatMap((d) => refsOf(payloadOf(d))))].filter(
        (ref) => !keep.has(ref),
      ),
      deployedAt: input.now,
    });
  }
  // A loop runs one deploy at most: the config's first environment's first
  // (an Edge, say), which the next (a Production) follows.
  return { upkeep, deploys };
}

/** The environment's newest `success` Deployment with a good payload: what a failed deploy rolls back to. */
function newestSuccess(
  own: Omit<LongLivedDeployment, "environment">[],
  services: string[],
): Release | undefined {
  for (const deployment of own) {
    const digests = longLivedPayload(deployment, services);
    if (deployment.status === "success" && digests !== undefined) {
      return { deploymentId: deployment.id, sha: deployment.sha, digests };
    }
  }
  return undefined;
}

/**
 * The images another installation of the app may still run: its project's,
 * its newest Deployment's and the one it would roll back to. A Release runs
 * Edge's very images, so Edge's cleanup must never take Production's.
 */
function inUseBy(environment: string, input: LongLivedPlanInput): string[] {
  const services = Object.keys(input.app.images);
  const own = newestFirst(input.deployments.filter((d) => d.environment === environment));
  return [
    ...refsIn(input.installations[environment]?.project?.digests, input.app.images),
    ...refsIn(
      own[0] === undefined ? undefined : longLivedPayload(own[0], services),
      input.app.images,
    ),
    ...refsIn(newestSuccess(own, services)?.digests, input.app.images),
  ];
}

/** The images by digest, as the template pins them: `ghcr.io/owner/app-api@sha256:…`. */
export const imageRef = (image: string, digest: string) => `${image}@${digest}`;

const refsIn = (digests: ImageDigests | undefined, images: Record<string, string>): string[] =>
  digests === undefined
    ? []
    : Object.entries(images).flatMap(([service, image]) => {
        const digest = digests[service];
        return digest === undefined ? [] : [imageRef(image, digest)];
      });

const newestFirst = <T extends { createdAt: Date; id: number }>(deployments: T[]) =>
  deployments.toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id);

/**
 * Whether the loop, reading one environment's Deployments newest first, has
 * read enough to plan: the newest `success` with a good payload is among
 * those read, so a failed deploy knows what to roll back to, and the page
 * just read holds none still waiting. The agent's full reads catch the rest.
 */
export function readEnoughLongLived(
  services: string[],
  read: Omit<LongLivedDeployment, "environment">[],
  lastPage: Omit<LongLivedDeployment, "environment">[],
): boolean {
  return (
    newestSuccess(newestFirst(read), services) !== undefined &&
    lastPage.every((deployment) => !isWaiting(deployment))
  );
}

/**
 * The plan without any action of the installations in `waiting`, whose
 * resources aren't in place: they wait, untouched, while the others go on.
 * Planned with every installation first, so another's cleanup still keeps
 * the images a waiting one may run.
 */
export function withoutWaiting(
  parts: PlanParts<LongLivedAction>,
  waiting: ReadonlySet<string>,
): PlanParts<LongLivedAction> {
  if (waiting.size === 0) return parts;
  const keep = (action: LongLivedAction) => !waiting.has(action.environment);
  return { upkeep: parts.upkeep.filter(keep), deploys: parts.deploys.filter(keep) };
}

/** Where a long-lived installation's resource stands, among every resource of the org. */
export type LongLivedResource =
  /** At its host, with a target on the app's long-lived site. */
  | { kind: "owned"; resourceId: number }
  /** None at its host but `orphans`, left by an earlier, cut-short create: make it, after deleting those. */
  | { kind: "missing"; orphans: number[] }
  /** A resource the agent doesn't own holds its host: the installation waits. */
  | { kind: "taken"; resourceId: number; name: string };

/**
 * The installation's resource, decided as a Preview's is (planner.ts's
 * ownedResources): the agent owns one exactly at the installation's host
 * with a target on the app's long-lived site `siteId`, or one there with no
 * targets at all and the agent's name for it, `<app>-<environment>` (an
 * orphan). Any other resource at the host is someone else's, and is left alone.
 */
export function longLivedResourceAt(
  resources: PangolinResource[],
  siteId: number,
  names: Names,
  environment: { name: string; host: string },
): LongLivedResource {
  const at = resources.filter((resource) => resource.fullDomain === environment.host);
  const owned = at.find((resource) => resource.siteIds.includes(siteId));
  if (owned !== undefined) return { kind: "owned", resourceId: owned.resourceId };
  const isOrphan = (resource: PangolinResource) =>
    !resource.hasTargets && resource.name === names.longLivedProject(environment.name);
  const other = at.find((resource) => !isOrphan(resource));
  if (other !== undefined) {
    return { kind: "taken", resourceId: other.resourceId, name: other.name };
  }
  return { kind: "missing", orphans: at.map((resource) => resource.resourceId) };
}
