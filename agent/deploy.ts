import type { App, ReadSecret } from "./app";
import type { Command, Phase } from "./app-config";
import { ConfigError } from "./config";
import * as docker from "./docker";
import type { GitHub } from "./github";
import { keyOf, type PreviewKey, shortSha } from "./naming";
import { isRecord, parseJson } from "./parse";
import { PangolinError } from "./pangolin";
import type { Action } from "./planner";
import type { RunResult } from "./run";
import { SecretsLockError } from "./secrets-lock";
import type { SlugAction } from "./slug-planner";

// One deploy of a Preview's commit, from scratch, start to finish, and the
// confirm of one that already runs at it, for either pool: a PR's head, or a
// Slug's newest Deployment. Each blocks the loop: the agent runs one action
// at a time, and each step has its own timeout.
//
// The app's own lifecycle phases run at fixed points of a deploy: down, pull,
// beforeStart, firstBoot, up, health, route, afterHealthy. A confirm runs
// none: its head already runs.
//
// A Deployment's description is public, and logs never go to GitHub: a
// failure there is one of a few fixed, short reasons, and the detail behind
// it goes to the agent's own log.

export type DeployAction = Extract<Action | SlugAction, { kind: "deploy" }>;
export type ConfirmAction = Extract<Action | SlugAction, { kind: "confirm" }>;

/** The Docker steps a deploy runs: docker.ts in the agent, a fake in tests. */
export type DockerSteps = Pick<
  typeof docker,
  | "prepare"
  | "down"
  | "pull"
  | "runCommand"
  | "removeContainer"
  | "up"
  | "serviceStates"
  | "health"
  | "stop"
>;

/** Everything a deploy or confirm acts through, passed in so tests can fake it. */
export type Services = {
  app: App;
  github: Pick<GitHub, "setStatus" | "latestStatus">;
  /** Creates or keeps the Preview's Pangolin resource, the app's (pangolin.ts). */
  pangolin: { createOrKeep: (key: PreviewKey) => Promise<void> };
  docker: DockerSteps;
  /** Reads one of the app's secret files. */
  readSecret: ReadSecret;
  sleep: (ms: number) => Promise<void>;
};

/** A step failed; `reason` is the short, fixed text the Deployment's failure shows. */
export class DeployFailure extends Error {
  override name = "DeployFailure";
  constructor(readonly reason: string) {
    super(reason);
  }
}

export const AGENT_ERROR = "agent error, see the agent's log";

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export async function deploy(action: DeployAction, services: Services): Promise<void> {
  const key = keyOf(action);
  const name = services.app.names.projectName(key);
  // The loop's upkeep ran since this was planned: an `in_progress` written
  // over a `down` would hide it, and the deploy would bring the Preview back.
  if (await takenDown(action, services)) {
    console.log(`${name}: taken down before it deployed, so not deploying it`);
    return;
  }
  // Rendered before anything is written: the template was checked when the
  // config was read, so a failure here is the agent's, and the Deployment
  // waits for the next loop.
  const target = await services.docker.prepare({
    app: services.app,
    key,
    sha: action.sha,
    deployedAt: action.deployedAt,
    digests: action.digests,
  });
  await services.github.setStatus(
    action.deploymentId,
    "in_progress",
    `starting ${shortSha(action.sha)}`,
  );
  await finish(action, target, services, () => steps(action, target, services));
}

/**
 * The head already runs, so nothing is taken down: its health is checked
 * again, and then it is routed and marked a success, or stopped and failed.
 */
export async function confirm(action: ConfirmAction, services: Services): Promise<void> {
  const key = keyOf(action);
  const name = services.app.names.projectName(key);
  if (await takenDown(action, services)) {
    console.log(`${name}: taken down before it was confirmed, so not confirming it`);
    return;
  }
  const target = await services.docker.prepare(
    docker.targetOf(services.app, action.project, new Date()),
  );
  console.log(`${name}: already running ${shortSha(action.sha)}, confirming it`);
  await finish(action, target, services, async () => {
    await checkHealth(target, action.sha, services);
    await route(services, key);
    return undefined;
  });
}

/**
 * Runs `body`, then marks the Deployment a success, with the note `body`
 * returns, such as a failed afterHealthy command, or stops the Preview and
 * marks it a failure. Either way the Deployments it supersedes go inactive:
 * whatever they made is gone. A Slug Preview taken down meanwhile gets
 * neither: its `inactive` stays the last word, and the next loop tears it
 * down.
 */
async function finish(
  action: DeployAction | ConfirmAction,
  target: docker.Prepared,
  services: Services,
  body: () => Promise<string | undefined>,
): Promise<void> {
  const { sha, deploymentId } = action;
  const key = keyOf(action);
  const { names } = services.app;
  const name = names.projectName(key);
  let reason: string | undefined;
  let note: string | undefined;
  try {
    note = await body();
  } catch (error) {
    if (error instanceof DeployFailure) {
      reason = error.reason;
    } else {
      console.error(`${name}: agent error: ${errorText(error)}`);
      reason = AGENT_ERROR;
    }
  }

  let down: boolean;
  try {
    down = await takenDown(action, services);
  } catch (error) {
    // Unknown, so nothing is written over what may be a `down`. A failed
    // deploy is still left stopped; a good one runs unrecorded until the next
    // loop confirms it.
    console.error(`${name}: couldn't read its Deployment's status, so writing nothing`);
    if (reason !== undefined) await stopQuietly(target, services);
    throw error;
  }
  if (down) {
    // A success would bring it back until its time to live runs out, and a
    // failure would keep the Slug held and its images swept never.
    console.log(`${name}: taken down while it deployed, so writing nothing`);
    if (reason !== undefined) await stopQuietly(target, services);
    return;
  }
  if (reason === undefined) {
    const done = withNote(`deployed ${shortSha(sha)}`, note);
    console.log(`${name}: ${done} at ${names.previewUrl(key)}`);
    await services.github.setStatus(deploymentId, "success", done, names.previewUrl(key));
  } else {
    // Left stopped, never retried: it waits for the next push or the PR's
    // close, or for its Slug to be dispatched again or its time to live.
    console.log(`${name}: deploy of ${shortSha(sha)} failed: ${reason}`);
    await stopQuietly(target, services);
    await services.github.setStatus(deploymentId, "failure", reason);
  }
  for (const older of action.supersedes) {
    await services.github.setStatus(older, "inactive", "superseded by a newer deploy");
  }
}

async function steps(
  action: DeployAction,
  target: docker.Prepared,
  services: Services,
): Promise<string | undefined> {
  const run = services.docker;
  const { app } = services;
  // The previous project's images, so `--rmi all` removes them too. With no
  // previous project there are none, and the new ones aren't pulled yet.
  const previous = await run.prepare(
    action.previous === undefined
      ? {
          app,
          key: keyOf(action),
          sha: action.sha,
          deployedAt: action.deployedAt,
          digests: docker.noDigests(app),
        }
      : docker.targetOf(app, action.previous, action.deployedAt),
  );
  check(await run.down(previous), "down", "couldn't remove the previous Preview");
  check(await run.pull(target), "pull", "couldn't pull the images");

  // beforeStart first, so the schema exists before firstBoot writes to it.
  await runPhase(phaseOf(action, app, "beforeStart"), target, services);
  await runPhase(phaseOf(action, app, "firstBoot"), target, services);

  const up = await run.up(target);
  if (up.exitCode !== 0) {
    throw new DeployFailure(
      await notUpOf(up, () => run.serviceStates(target), app.previewTemplate?.services ?? []),
    );
  }

  await checkHealth(target, action.sha, services);
  await route(services, keyOf(action));
  const afterHealthy = phaseOf(action, app, "afterHealthy");
  if (afterHealthy.commands.length === 0) return undefined;
  // A Slug Preview taken down meanwhile gets no afterHealthy: it is going,
  // and finish writes nothing over its `inactive`. A read that fails runs it
  // anyway, as finish's own read then decides what is written.
  const down = await takenDown(action, services).catch((error: unknown) => {
    console.error(`${target.project}: couldn't read its Deployment's status: ${errorText(error)}`);
    return false;
  });
  if (down) {
    console.log(`${target.project}: taken down while it deployed, so no afterHealthy`);
    return undefined;
  }
  return runAfterHealthy(afterHealthy, target, services, target.project);
}

/** The Previews' commands of one lifecycle phase, for this deploy. */
const phaseOf = (action: DeployAction, app: App, phase: Phase): PhaseRun => ({
  phase,
  commands: app.config.previews?.[phase] ?? [],
  deployedAt: action.deployedAt,
});

/**
 * One lifecycle phase of a deploy: which it is, its commands, and when the
 * deploy started, which names their one-off containers.
 */
export type PhaseRun = { phase: Phase; commands: Command[]; deployedAt: Date };

/** What a lifecycle phase runs its commands through: a Preview's or an installation's. */
export type PhaseServices = {
  docker: Pick<DockerSteps, "runCommand" | "removeContainer">;
  readSecret: ReadSecret;
};

/**
 * A lifecycle phase's commands, in order, each in a one-off container. The
 * first that fails ends the phase with a {@link DeployFailure}: `<name>
 * exited <code>` or `<name> timed out`. A command that times out leaves its
 * container running, so it is removed first, before anything stops,
 * restores or removes what it may still write to. Their secrets are
 * decrypted now, from the app's secrets lock at the deployed config's
 * commit, so a secret the secrets workflow rotated applies once its pull
 * request is merged.
 */
export async function runPhase(
  run: PhaseRun,
  target: docker.Prepared,
  services: PhaseServices,
): Promise<void> {
  for (const [index, command] of run.commands.entries()) {
    const container = docker.oneOffName(target.project, run.phase, index, run.deployedAt);
    let invocation: docker.Invocation;
    try {
      invocation = await docker.commandInvocation(command, services.readSecret, container);
    } catch (error) {
      if (error instanceof SecretsLockError) {
        // The app's: it names the secret and what to do, never a value.
        console.error(`${target.project} ${command.name}: ${error.message}`);
        throw new DeployFailure(`${command.name}: ${error.message}`);
      }
      // The agent's own, such as its age key: only its log says which.
      if (!(error instanceof ConfigError)) throw error;
      console.error(error.message);
      throw new DeployFailure(`${command.name}: a secret is missing, see the agent's log`);
    }
    const result = await services.docker.runCommand(target, invocation, command.name);
    if (result.timedOut) await removeQuietly(container, services);
    check(result, command.name);
  }
}

/** Removes a timed-out command's container. A failure is logged: the deploy's failure goes on. */
async function removeQuietly(container: string, services: PhaseServices): Promise<void> {
  const removed = await services.docker.removeContainer(container).catch((error: unknown) => {
    console.error(`${container}: couldn't remove it: ${errorText(error)}`);
  });
  if (removed !== undefined && removed.exitCode !== 0) {
    console.error(`${container}: couldn't remove it: ${docker.failure(removed)}`);
  }
}

/**
 * The afterHealthy phase, once the new version serves. Its failure only
 * logs: the new version already writes data, and a rollback to the Snapshot
 * would drop those writes. So nothing is stopped or rolled back, and the
 * phase's later commands are skipped. Returns the failure's short reason, for
 * the success's description, or undefined when every command passed.
 */
export async function runAfterHealthy(
  run: PhaseRun,
  target: docker.Prepared,
  services: PhaseServices,
  name: string,
): Promise<string | undefined> {
  try {
    await runPhase(run, target, services);
    return undefined;
  } catch (error) {
    const reason = error instanceof DeployFailure ? error.reason : AGENT_ERROR;
    const detail = error instanceof DeployFailure ? reason : `agent error: ${errorText(error)}`;
    console.error(`${name}: afterHealthy: ${detail}, so it stopped there; the deploy stands`);
    return reason;
  }
}

/** A success's description, with a failed afterHealthy's reason after it. */
export const withNote = (done: string, note: string | undefined) =>
  note === undefined ? done : `${done}, ${note}`;

/**
 * Whether a Slug Preview's Deployment went inactive while it deployed: the
 * slug-preview workflow's `down` marks it from outside the agent, and a
 * success written over that would bring it back. A PR Preview's Deployment
 * only the agent itself marks.
 */
async function stopQuietly(target: docker.Prepared, services: Services): Promise<void> {
  await services.docker.stop(target).catch((error: unknown) => {
    console.error(`${target.project}: couldn't stop it: ${errorText(error)}`);
  });
}

async function takenDown(action: DeployAction | ConfirmAction, services: Services) {
  if (!("slug" in action)) return false;
  // A failed read throws: counting it as "not taken down" could write over a
  // `down` or an expiry. Before a deploy or a confirm writes anything, that
  // fails the action, and the next loop tries again.
  return (await services.github.latestStatus(action.deploymentId)) === "inactive";
}

// `up --wait` waits for `web` to run, not for Caddy to listen (it has no
// healthcheck), so the first try can be refused: a few more, a second apart.
export const HEALTH_ATTEMPTS = 15;

/** The deploy config's health check must pass, and report the head's commit when it says it does. */
const checkHealth = (target: docker.Prepared, sha: string, services: Services) =>
  checkHealthOf(
    target.project,
    sha,
    () => services.docker.health(target, services.app.config.health),
    services.sleep,
    services.app.config.health.commit,
  );

/**
 * The health check, as `ask` runs it, must exit 0 within
 * {@link HEALTH_ATTEMPTS} tries, a second apart, and, when `commitField`
 * is set, print JSON whose `commitField` is `sha`; or a
 * {@link DeployFailure} says why not.
 */
export async function checkHealthOf(
  name: string,
  sha: string,
  ask: () => Promise<RunResult>,
  sleep: (ms: number) => Promise<void>,
  commitField: string | undefined,
): Promise<void> {
  let health = await ask();
  for (let attempt = 1; attempt < HEALTH_ATTEMPTS && health.exitCode !== 0; attempt++) {
    await sleep(1000);
    health = await ask();
  }
  if (health.exitCode !== 0) {
    console.log(`${name}: health check ${docker.failure(health)}`);
    throw new DeployFailure(
      health.timedOut
        ? "health check timed out"
        : `health check failed (exited ${health.exitCode})`,
    );
  }
  if (commitField === undefined) return;
  const commit = commitOf(health.stdout, commitField);
  if (commit !== sha) {
    throw new DeployFailure(
      `health reports wrong commit ${commit === undefined ? "(none)" : shortSha(commit)}`,
    );
  }
}

// The home server's uplink stalls now and then, for seconds or minutes, and a
// Pangolin call in a stall times out or loses its connection. The Preview is
// up by then, so the call is tried again over about five minutes rather than
// failing the whole deploy. createOrKeep is safe to repeat: it keeps the
// resource it owns, and replaces an orphan a cut-short try left behind.
export const PANGOLIN_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 60_000, 60_000];

/** Whether a Pangolin failure may pass by itself: no answer at all, or a 5xx. */
const transient = (error: unknown) => !(error instanceof PangolinError) || error.status >= 500;

/**
 * Creates or keeps the Preview's Pangolin resource, trying a transient failure
 * again after each of {@link PANGOLIN_RETRY_DELAYS_MS}. A 409 is its host taken
 * by a resource the agent doesn't own, which it never touches.
 */
async function route(services: Services, key: PreviewKey): Promise<void> {
  const name = services.app.names.projectName(key);
  for (let attempt = 0; ; attempt++) {
    try {
      await services.pangolin.createOrKeep(key);
      return;
    } catch (error) {
      console.error(`${name}: Pangolin: ${errorText(error)}`);
      const delay = PANGOLIN_RETRY_DELAYS_MS[attempt];
      if (delay !== undefined && transient(error)) {
        console.log(`${name}: trying Pangolin again in ${delay / 1000} s`);
        await services.sleep(delay);
        continue;
      }
      throw new DeployFailure(
        !(error instanceof PangolinError)
          ? "Pangolin: couldn't create the resource"
          : error.status === 409
            ? "Pangolin: host taken"
            : `Pangolin: couldn't create the resource (HTTP ${error.status})`,
      );
    }
  }
}

/**
 * Ends the deploy when `result` failed, with `reason`, or else `<step> exited
 * <code>` or `<step> timed out`.
 */
export function check(result: RunResult, step: string, reason?: string): void {
  if (result.exitCode === 0) return;
  if (result.timedOut) throw new DeployFailure(`${step} timed out`);
  throw new DeployFailure(reason ?? `${step} exited ${result.exitCode}`);
}

/** Why `up --wait` failed, from the first of the template's `services` that `readStates` says isn't up. */
export async function notUpOf(
  up: RunResult,
  readStates: () => Promise<{ service: string; state: string; health: string }[]>,
  services: string[],
): Promise<string> {
  const seconds = `after ${docker.UP_WAIT_SECONDS} s`;
  if (up.timedOut) return `not up ${seconds}`;
  const states = await readStates().catch(() => []);
  for (const service of services) {
    const found = states.find((state) => state.service === service);
    if (found === undefined || found.state !== "running") {
      return `${service} not running ${seconds}`;
    }
    if (found.health !== "" && found.health !== "healthy") {
      return `${service} not healthy ${seconds}`;
    }
  }
  return `not up ${seconds}`;
}

/** The `field` of a health check's JSON output, or undefined when there is none. */
function commitOf(body: string, field: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = parseJson(body, "health");
  } catch {
    return undefined;
  }
  const commit = isRecord(parsed) ? parsed[field] : undefined;
  return typeof commit === "string" ? commit : undefined;
}
