import type { App, ReadSecret } from "./app";
import type { Phase } from "./app-config";
import {
  AGENT_ERROR,
  check,
  checkHealthOf,
  DeployFailure,
  errorText,
  notUpOf,
  type PhaseRun,
  runAfterHealthy,
  runPhase,
  withNote,
} from "./deploy";
import type { Prepared } from "./docker";
import type { GitHub } from "./github";
import type * as longLivedDocker from "./long-lived-docker";
import type { LongLivedTarget } from "./long-lived-docker";
import type { LongLivedAction } from "./long-lived-planner";
import { shortSha } from "./naming";
import { RESTORE_UNFINISHED_EXIT } from "./snapshot";

// One deploy of a long-lived installation (ADR-0017), such as an app's Edge
// or Production, start to finish. Unlike a Preview's, it keeps the
// installation's data: its services are stopped, a Snapshot taken, and the
// new images started on it, after the app's beforeStart, such as migrations.
// A failure restores the Snapshot and the previous images, or, when even
// that fails, leaves every service stopped. The Snapshot is the strategy's the deploy config picks
// (BAN-112): with `postgres`, the database keeps running while the rest of
// the app is stopped, as its Snapshot is taken from it. A restore that
// didn't finish blocks every deploy after it, leaving the installation
// stopped. A Reset of a resettable one clears the data after its Snapshot,
// and runs its firstBoot again, as a first boot does. The app's own
// lifecycle phases run at fixed points: beforeStart before every `up`,
// firstBoot after it on an empty database, and afterHealthy once the health
// check passes. A rollback runs none: it puts back the Snapshot and the
// previous images only. It blocks the loop like a Preview's, with a timeout
// on each step, and its Deployment's description is one of a few fixed,
// short reasons, the detail going to the agent's log.

export type LongLivedDeployAction = Extract<LongLivedAction, { kind: "deploy" }>;

/** The Docker steps a deploy runs: long-lived-docker.ts in the agent, a fake in tests. */
export type LongLivedDockerSteps = Pick<
  typeof longLivedDocker,
  | "prepare"
  | "down"
  | "pull"
  | "runCommand"
  | "removeContainer"
  | "removeOneOffs"
  | "up"
  | "serviceStates"
  | "health"
  | "stop"
  | "createVolume"
  | "removeVolume"
  | "snapshot"
  | "removeImage"
>;

export type LongLivedServices = {
  app: App;
  github: Pick<GitHub, "setStatus">;
  docker: LongLivedDockerSteps;
  /** Reads one of the app's secret files. */
  readSecret: ReadSecret;
  sleep: (ms: number) => Promise<void>;
};

/** How far a deploy got, which says what its failure must undo. */
type Progress = {
  /** The data volume this deploy made, or the interrupted first boot's it took over. */
  ownsVolume: boolean;
  /** Its Snapshot exists: taken now, or by the try a restart cut short. */
  snapshot: boolean;
  /** It resets the installation: asked to, or finishing a Reset a restart cut short. */
  reset: boolean;
  /** An earlier restore didn't finish, so the data may be half put back: nothing may start on it. */
  restoreUnfinished: boolean;
};

/** Why a deploy found the installation's data blocked by a restore that didn't finish. */
const RESTORE_UNFINISHED = "an earlier restore didn't finish";

/** The services a deploy keeps running while the rest is stopped: a `postgres` strategy's database. */
const keepRunning = (app: App): string[] => {
  const snapshot = app.config.longLived?.snapshot;
  return snapshot?.strategy === "postgres" ? [snapshot.service] : [];
};

export async function deployLongLived(
  action: LongLivedDeployAction,
  services: LongLivedServices,
): Promise<void> {
  const { environment, deploymentId, sha } = action;
  const { app } = services;
  const name = app.names.longLivedProject(environment);
  const url = `https://${hostOf(app, environment)}`;
  const target: LongLivedTarget = {
    app,
    environment,
    sha,
    deployedAt: action.deployedAt,
    digests: action.digests,
  };
  // Rendered before anything is written: the template was checked when the
  // config was read, so a failure here is the agent's, and the Deployment
  // waits for the next loop.
  const prepared = await services.docker.prepare(target);
  const firstBoot = action.volume !== "kept";
  await services.github.setStatus(
    deploymentId,
    "in_progress",
    `${action.reset ? "resetting to" : "starting"} ${shortSha(sha)}`,
  );

  const progress: Progress = {
    ownsVolume: action.volume === "own",
    snapshot: false,
    reset: action.reset,
    restoreUnfinished: false,
  };
  let reason: string | undefined;
  let note: string | undefined;
  try {
    await (firstBoot
      ? bootSteps(action, target, prepared, services, progress)
      : upgradeSteps(action, target, prepared, services, progress));
    // Not in start(), which a rollback runs too. The new version serves from
    // here on, so a failure only notes it in the success.
    note = await runAfterHealthy(
      phaseOf(target, services, "afterHealthy"),
      prepared,
      services,
      name,
    );
  } catch (error) {
    if (error instanceof DeployFailure) {
      reason = error.reason;
    } else {
      console.error(`${name}: agent error: ${errorText(error)}`);
      reason = AGENT_ERROR;
    }
  }

  if (reason === undefined) {
    const done = withNote(`${progress.reset ? "reset to" : "deployed"} ${shortSha(sha)}`, note);
    console.log(`${name}: ${done} at ${url}`);
    await services.github.setStatus(deploymentId, "success", done, url);
    await tidy(action, prepared, services, progress);
    return;
  }

  console.log(`${name}: deploy of ${shortSha(sha)} failed: ${reason}`);
  if (firstBoot) {
    // It holds nothing but this deploy's own first boot, so it goes, and the
    // next Deployment starts afresh.
    await removeFirstBoot(target, prepared, services, progress);
    await services.github.setStatus(deploymentId, "failure", reason);
    return;
  }
  if (progress.restoreUnfinished) {
    // The Maintainer's to look at: every Snapshot stays, and nothing starts.
    await stopAll(prepared, services);
    await services.github.setStatus(deploymentId, "failure", `${reason}, stopped`);
    return;
  }
  const rolledBack = await rollBack(action, target, prepared, services, progress);
  await services.github.setStatus(
    deploymentId,
    "failure",
    rolledBack.sha === undefined
      ? `${reason}, ${rolledBack.restoreFailed ? "restore" : "rollback"} failed, stopped`
      : `${reason}, rolled back to ${shortSha(rolledBack.sha)}`,
  );
}

/** The environment's host, from the deploy config. */
function hostOf(app: App, environment: string): string {
  const found = app.config.longLived?.environments.find((each) => each.name === environment);
  if (found === undefined)
    throw new Error(`${app.name} has no long-lived environment ${environment}`);
  return found.host;
}

/**
 * A first boot: a fresh data volume, labelled with this Deployment, then the
 * environment's beforeStart and its firstBoot, if it has one, such as an
 * Edge's first User and sample data (ADR-0007). One without, such as a
 * Production, starts empty, for its owner's setup by hand.
 */
async function bootSteps(
  action: LongLivedDeployAction,
  target: LongLivedTarget,
  prepared: Prepared,
  services: LongLivedServices,
  progress: Progress,
) {
  const run = services.docker;
  if (action.volume === "own") {
    // This same Deployment's first boot, cut short: it starts over.
    check(await run.down(prepared), "down", "couldn't remove the interrupted first boot");
    check(
      await run.removeVolume(target),
      "volume rm",
      "couldn't remove the interrupted first boot's volume",
    );
    progress.ownsVolume = false;
  }
  check(
    await run.createVolume(target, action.deploymentId),
    "volume create",
    "couldn't create the data volume",
  );
  progress.ownsVolume = true;
  check(await run.pull(prepared), "pull", "couldn't pull the images");

  await freshDatabase(target, prepared, services);
  await start(prepared, target.sha, services);
}

/** The environment's commands of one lifecycle phase, for this deploy. */
const phaseOf = (target: LongLivedTarget, services: LongLivedServices, phase: Phase): PhaseRun => ({
  phase,
  commands:
    services.app.config.longLived?.environments.find((each) => each.name === target.environment)?.[
      phase
    ] ?? [],
  deployedAt: target.deployedAt,
});

/** The environment's beforeStart, on the deploy's new images, before `up`. */
const beforeStart = (target: LongLivedTarget, prepared: Prepared, services: LongLivedServices) =>
  runPhase(phaseOf(target, services, "beforeStart"), prepared, services);

/**
 * An empty database's phases, a first boot's or a Reset's: beforeStart, so
 * the schema exists, then firstBoot, which writes to it.
 */
async function freshDatabase(
  target: LongLivedTarget,
  prepared: Prepared,
  services: LongLivedServices,
) {
  await beforeStart(target, prepared, services);
  await runPhase(phaseOf(target, services, "firstBoot"), prepared, services);
}

/**
 * Any later deploy: the running api stopped, so the Snapshot holds every
 * write the old version made, then the environment's beforeStart, such as
 * its migrations, and the new images. A Reset clears the database after the
 * Snapshot, then runs beforeStart and firstBoot on the new images. One a
 * restart cut short is finished by the next deploy, a retry or a newer push,
 * which the Snapshot's take tells: it keeps the Snapshot from before the
 * Reset, and clears and runs both again.
 */
async function upgradeSteps(
  action: LongLivedDeployAction,
  target: LongLivedTarget,
  prepared: Prepared,
  services: LongLivedServices,
  progress: Progress,
) {
  const run = services.docker;
  check(await run.pull(prepared), "pull", "couldn't pull the images");
  check(
    await run.stop(prepared, keepRunning(services.app)),
    "stop",
    "couldn't stop the running version",
  );
  const taken = await run.snapshot(target, prepared, ["take", action.deploymentId]);
  if (taken.exitCode === RESTORE_UNFINISHED_EXIT && !taken.timedOut) {
    progress.restoreUnfinished = true;
    throw new DeployFailure(RESTORE_UNFINISHED);
  }
  check(taken, "snapshot", "couldn't take the Snapshot");
  progress.snapshot = true;
  // A Reset a restart cut short, under this Deployment or an older one.
  if (/^resetting /m.test(taken.stdout)) progress.reset = true;
  if (progress.reset) {
    check(
      await run.snapshot(target, prepared, ["clear", action.deploymentId]),
      "clear",
      "couldn't clear the database",
    );
    await freshDatabase(target, prepared, services);
    check(await run.snapshot(target, prepared, ["seeded"]), "seeded", "couldn't end the Reset");
  } else {
    await beforeStart(target, prepared, services);
  }
  await start(prepared, target.sha, services);
}

/**
 * `up --wait`, then the health check of `sha`, the commit `prepared` runs.
 * A deploy's and a rollback's both, so it runs no lifecycle phase.
 */
async function start(prepared: Prepared, sha: string, services: LongLivedServices) {
  const { app } = services;
  const up = await services.docker.up(prepared);
  if (up.exitCode !== 0) {
    throw new DeployFailure(
      await notUpOf(
        up,
        () => services.docker.serviceStates(prepared),
        app.longLivedTemplate?.services ?? [],
      ),
    );
  }
  await checkHealthOf(
    prepared.project,
    sha,
    () => services.docker.health(prepared, app.config.health),
    services.sleep,
    app.config.health.commit,
  );
}

/**
 * Puts the data and the previous images back: the commit it rolled back to,
 * or undefined when that failed, leaving every service stopped so nothing
 * writes to the data until the Maintainer steps in, and whether it was the
 * restore that failed. The Snapshot stays. A `postgres` restore runs in the
 * previous version's database, which the previous images start against.
 */
async function rollBack(
  action: LongLivedDeployAction,
  target: LongLivedTarget,
  prepared: Prepared,
  services: LongLivedServices,
  progress: Progress,
): Promise<{ sha: string | undefined; restoreFailed: boolean }> {
  const name = prepared.project;
  const run = services.docker;
  const previous = action.rollbackTo;
  let restoreFailed = false;
  // A timed-out phase's container may still write: it goes before the restore.
  await removeOneOffs(prepared, services);
  try {
    check(await run.stop(prepared, keepRunning(services.app)), "stop");
    const back =
      previous === undefined
        ? undefined
        : await run.prepare({ ...target, sha: previous.sha, digests: previous.digests });
    // Without a Snapshot, the new images never started on the data.
    if (progress.snapshot) {
      const restored = await run
        .snapshot(target, back ?? prepared, ["restore", action.deploymentId])
        .catch((error: unknown) => {
          restoreFailed = true;
          throw error;
        });
      restoreFailed = restored.exitCode !== 0;
      check(restored, "restore");
    }
    if (previous === undefined || back === undefined) {
      throw new DeployFailure("no success Deployment to roll back to");
    }
    await start(back, previous.sha, services);
    console.log(`${name}: rolled back to ${shortSha(previous.sha)}`);
    return { sha: previous.sha, restoreFailed };
  } catch (error) {
    console.error(
      `${name}: ${restoreFailed ? "restore" : "rollback"} failed, stopping it: ${errorText(error)}`,
    );
    await stopAll(prepared, services);
    return { sha: undefined, restoreFailed };
  }
}

/**
 * Removes every one-off container of the project, such as a timed-out
 * phase's, which `stop` and `down` leave running. Failures are logged.
 */
async function removeOneOffs(prepared: Prepared, services: LongLivedServices) {
  const name = prepared.project;
  const removed = await services.docker.removeOneOffs(prepared).catch((error: unknown) => {
    console.error(`${name}: couldn't remove its one-off containers: ${errorText(error)}`);
  });
  if (removed !== undefined && removed.exitCode !== 0) {
    console.error(`${name}: couldn't remove its one-off containers: exited ${removed.exitCode}`);
  }
}

/** Stops every service, the database included, and its one-off containers. Failures are logged. */
async function stopAll(prepared: Prepared, services: LongLivedServices) {
  const name = prepared.project;
  await removeOneOffs(prepared, services);
  const stopped = await services.docker.stop(prepared).catch((stopError: unknown) => {
    console.error(`${name}: couldn't stop it: ${errorText(stopError)}`);
  });
  if (stopped !== undefined && stopped.exitCode !== 0) {
    console.error(`${name}: couldn't stop it: exited ${stopped.exitCode}`);
  }
}

/** Removes a failed first boot: its project and the volume it made. Failures are logged. */
async function removeFirstBoot(
  target: LongLivedTarget,
  prepared: Prepared,
  services: LongLivedServices,
  progress: Progress,
) {
  const name = prepared.project;
  const quietly = async (step: string, result: Promise<{ exitCode: number }>) => {
    const done = await result.catch((error: unknown) => {
      console.error(`${name}: ${step}: ${errorText(error)}`);
    });
    if (done !== undefined && done.exitCode !== 0) {
      console.error(`${name}: ${step} exited ${done.exitCode}`);
    }
  };
  await removeOneOffs(prepared, services);
  await quietly("down", services.docker.down(prepared));
  if (progress.ownsVolume) {
    await quietly("volume rm", services.docker.removeVolume(target));
  }
}

/**
 * After a success: the newest Snapshots kept, and the installation's older
 * images removed. Neither can fail the deploy; a failure is logged.
 */
async function tidy(
  action: LongLivedDeployAction,
  prepared: Prepared,
  services: LongLivedServices,
  progress: Progress,
) {
  const installation = { app: services.app, environment: action.environment };
  const name = services.app.names.longLivedProject(action.environment);
  if (progress.snapshot) {
    const pruned = await services.docker
      .snapshot(installation, prepared, ["prune"])
      .catch((error: unknown) => {
        console.error(`${name}: snapshot prune: ${errorText(error)}`);
      });
    if (pruned !== undefined && pruned.exitCode !== 0) {
      console.error(`${name}: snapshot prune exited ${pruned.exitCode}`);
    }
  }
  for (const ref of action.staleImages) {
    // One a container still uses, or already gone, stays or is skipped.
    await services.docker.removeImage(ref).catch((error: unknown) => {
      console.error(`${name}: image rm ${ref}: ${errorText(error)}`);
    });
  }
}
