import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ConfigError } from "./config";
import {
  HEALTH_ATTEMPTS,
  PANGOLIN_RETRY_DELAYS_MS,
  type DeployAction,
  confirm,
  deploy,
} from "./deploy";
import { type ComposeTarget, type Invocation, type Prepared, previewInjection } from "./docker";
import type { PreviewKey } from "./naming";
import { PangolinError } from "./pangolin";
import type { Action, DeploymentStatus, DockerProject } from "./planner";
import type { App } from "./app";
import type { Phases } from "./app-config";
import type { RunResult } from "./run";
import { SecretsLockError } from "./secrets-lock";
import type { SlugProject } from "./slug-planner";
import { exampleApp } from "./test-app";

const APP = exampleApp();

/** banki's App with its Previews' lifecycle phases changed. */
function withPhases(phases: Partial<Phases>): App {
  const app = exampleApp();
  const previews = app.config.previews;
  if (previews === undefined) throw new Error("banki's example has no previews");
  app.config.previews = { ...previews, ...phases };
  return app;
}

/** An afterHealthy of two commands, `warm` then `notify`. */
const AFTER_HEALTHY: Partial<Phases> = {
  afterHealthy: [
    { name: "warm", service: "api", command: ["bun", "run", "warm"], stdin: undefined, env: {} },
    {
      name: "notify",
      service: "api",
      command: ["bun", "run", "notify"],
      stdin: undefined,
      env: {},
    },
  ],
};

// The deploy and confirm sequences against fakes of Docker, GitHub and
// Pangolin that record every call in one log, in order, so a test reads
// exactly what the agent did and what the Deployment ended up saying.

const SHA = "a".repeat(40);
const OLD_SHA = "c".repeat(40);
const API_DIGEST = `sha256:${"1".repeat(64)}`;
const WEB_DIGEST = `sha256:${"2".repeat(64)}`;
const OLD_API = `sha256:${"3".repeat(64)}`;
const OLD_WEB = `sha256:${"4".repeat(64)}`;
const EMAIL = "preview@banki.dkomeza.com";
// A fake value, built at runtime so secret scanners don't flag it.
const PASSWORD = ["abcd", "efgh", "ijkl", "mnop", "qrst"].join("-");
const NOW = new Date("2026-10-20T12:00:00Z");

const ok = (stdout = ""): RunResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const exited = (exitCode: number, stderr = "boom"): RunResult => ({
  exitCode,
  stdout: "",
  stderr,
  timedOut: false,
});
const healthy = (commit: string) => ok(JSON.stringify({ status: "ok", database: "ok", commit }));

/** A Docker step, or a lifecycle phase's command by its name, such as `migrate` or `setup`. */
type Step = string;

/** Fakes whose results each test picks; every call lands in `log`. */
function fakes(results: Partial<Record<Step, RunResult | RunResult[]>> = {}) {
  const log: string[] = [];
  const passwords: string[] = [];
  const targets: ComposeTarget[] = [];
  let latest: (DeploymentStatus | undefined | Error)[] = ["queued"];
  let sleeps = 0;
  const queues = new Map<Step, RunResult[]>();
  // Each rendered file, by the target it was prepared from.
  const prepared = new Map<Prepared, ComposeTarget>();
  const targetOf = (file: Prepared) => {
    const target = prepared.get(file);
    if (target === undefined) throw new Error("not a prepared target");
    return target;
  };
  const result = (step: Step, file: Prepared): Promise<RunResult> => {
    const target = targetOf(file);
    targets.push(target);
    log.push(`docker ${step} ${step === "down" ? target.digests.api : target.sha.slice(0, 7)}`);
    const given = results[step];
    if (!Array.isArray(given))
      return Promise.resolve(given ?? (step === "health" ? healthy(SHA) : ok()));
    if (!queues.has(step)) queues.set(step, [...given]);
    const queue = queues.get(step) ?? [];
    return Promise.resolve(queue.length > 1 ? (queue.shift() ?? ok()) : (queue[0] ?? ok()));
  };
  let pangolinErrors: unknown[] = [undefined];
  const services = {
    app: APP,
    github: {
      setStatus: (id: number, state: string, description: string, url?: string) => {
        log.push(`status ${id} ${state} ${description}${url === undefined ? "" : ` ${url}`}`);
        return Promise.resolve();
      },
      latestStatus: (id: number) => {
        log.push(`latest status ${id}`);
        const state = latest.length > 1 ? latest.shift() : latest[0];
        return state instanceof Error ? Promise.reject(state) : Promise.resolve(state);
      },
    },
    pangolin: {
      createOrKeep: (key: PreviewKey) => {
        log.push(`pangolin createOrKeep ${key}`);
        const error = pangolinErrors.length > 1 ? pangolinErrors.shift() : pangolinErrors[0];
        return error === undefined ? Promise.resolve() : Promise.reject(error);
      },
    },
    docker: {
      prepare: (target: ComposeTarget) => {
        const file: Prepared = { project: APP.names.projectName(target.key), file: "" };
        prepared.set(file, target);
        return Promise.resolve(file);
      },
      down: (file: Prepared) => result("down", file),
      pull: (file: Prepared) => result("pull", file),
      runCommand: (file: Prepared, invocation: Invocation, name: string) => {
        if (name === "setup") {
          passwords.push(invocation.stdin?.trim() ?? "");
          log.push(`email ${invocation.args[invocation.args.indexOf("--email") + 1]}`);
        }
        return result(name, file);
      },
      removeContainer: (container: string) => {
        log.push(`docker rm ${container}`);
        return Promise.resolve(ok());
      },
      up: (file: Prepared) => result("up", file),
      health: (file: Prepared) => result("health", file),
      serviceStates: () =>
        Promise.resolve([
          { service: "api", state: "running", health: "unhealthy" },
          { service: "web", state: "running", health: "" },
        ]),
      stop: (file: Prepared) => {
        log.push(`docker stop ${targetOf(file).sha.slice(0, 7)}`);
        return Promise.resolve();
      },
    },
    readSecret: (name: string) =>
      Promise.resolve(name === "BANKI_PREVIEW_PASSWORD" ? PASSWORD : EMAIL),
    sleep: () => {
      sleeps++;
      return Promise.resolve();
    },
  };
  return {
    log,
    passwords,
    targets,
    services,
    /** What GitHub says the Deployment's latest status is, one read after another; the last repeats. */
    setLatest: (...states: (DeploymentStatus | undefined | Error)[]) => {
      latest = states;
    },
    sleeps: () => sleeps,
    /** What createOrKeep throws, one call after another (undefined: it passes); the last repeats. */
    failPangolin: (...errors: unknown[]) => {
      pangolinErrors = errors;
    },
  };
}

const previous: DockerProject = {
  pr: 5,
  sha: OLD_SHA,
  deployedAt: NOW,
  digests: { api: OLD_API, web: OLD_WEB },
  services: { api: "running", web: "running" },
};

type PrDeploy = Extract<Action, { kind: "deploy" }>;
type PrConfirm = Extract<Action, { kind: "confirm" }>;

const deployAction = (overrides: Partial<PrDeploy> = {}): PrDeploy => ({
  kind: "deploy",
  pr: 5,
  sha: SHA,
  deploymentId: 7,
  digests: { api: API_DIGEST, web: WEB_DIGEST },
  previous,
  supersedes: [3],
  deployedAt: NOW,
  needs: [],
  ...overrides,
});

const confirmAction = (overrides: Partial<PrConfirm> = {}): PrConfirm => ({
  kind: "confirm",
  pr: 5,
  sha: SHA,
  deploymentId: 7,
  project: { ...previous, sha: SHA, digests: { api: API_DIGEST, web: WEB_DIGEST } },
  supersedes: [3],
  ...overrides,
});

const URL = "https://pr-5.banki.dkomeza.com";

// The sequences log what they do; keep the test output to the results.
let quiet: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  quiet = [
    spyOn(console, "log").mockImplementation(() => undefined),
    spyOn(console, "error").mockImplementation(() => undefined),
  ];
});
afterEach(() => {
  for (const spy of quiet) spy.mockRestore();
});

describe("deploy", () => {
  test("runs every step in order, then routes it, marks it a success and the older ones inactive", async () => {
    const fake = fakes();

    await deploy(deployAction(), fake.services);

    expect(fake.log).toEqual([
      "status 7 in_progress starting aaaaaaa",
      // The previous project, with its images, so --rmi all removes them.
      `docker down ${OLD_API}`,
      "docker pull aaaaaaa",
      "docker migrate aaaaaaa",
      `email ${EMAIL}`,
      "docker setup aaaaaaa",
      "docker seed aaaaaaa",
      "docker up aaaaaaa",
      "docker health aaaaaaa",
      "pangolin createOrKeep 5",
      `status 7 success deployed aaaaaaa ${URL}`,
      "status 3 inactive superseded by a newer deploy",
    ]);
  });

  test("a first deploy's down names no images, so it removes none", async () => {
    const fake = fakes();

    await deploy(deployAction({ previous: undefined }), fake.services);

    expect(fake.log[1]).toBe(`docker down sha256:${"0".repeat(64)}`);
  });

  test("hands setup the Password read from its secret", async () => {
    const fake = fakes();

    await deploy(deployAction(), fake.services);

    expect(fake.passwords).toEqual([PASSWORD]);
  });

  test("a health check reporting another commit stops the Preview and fails it", async () => {
    const fake = fakes({ health: healthy("b".repeat(40)) });

    await deploy(deployAction(), fake.services);

    expect(fake.log.slice(-4)).toEqual([
      "docker health aaaaaaa",
      "docker stop aaaaaaa",
      "status 7 failure health reports wrong commit bbbbbbb",
      "status 3 inactive superseded by a newer deploy",
    ]);
    expect(fake.log).not.toContain("pangolin createOrKeep 5");
  });

  test("a health body with no commit fails it too", async () => {
    const fake = fakes({ health: ok("<html>") });

    await deploy(deployAction(), fake.services);

    expect(fake.log).toContain("status 7 failure health reports wrong commit (none)");
  });

  test("a step that fails stops the Preview, fails it with the step and its exit code, and runs nothing after", async () => {
    const fake = fakes({ seed: exited(1) });

    await deploy(deployAction(), fake.services);

    expect(fake.log.slice(-4)).toEqual([
      "docker seed aaaaaaa",
      "docker stop aaaaaaa",
      "status 7 failure seed exited 1",
      "status 3 inactive superseded by a newer deploy",
    ]);
    expect(fake.log).not.toContain("docker up aaaaaaa");
  });

  test("runs beforeStart before firstBoot, and afterHealthy once it is routed", async () => {
    const fake = fakes();

    await deploy(deployAction(), { ...fake.services, app: withPhases(AFTER_HEALTHY) });

    expect(fake.log).toEqual([
      "status 7 in_progress starting aaaaaaa",
      `docker down ${OLD_API}`,
      "docker pull aaaaaaa",
      "docker migrate aaaaaaa",
      `email ${EMAIL}`,
      "docker setup aaaaaaa",
      "docker seed aaaaaaa",
      "docker up aaaaaaa",
      "docker health aaaaaaa",
      "pangolin createOrKeep 5",
      "docker warm aaaaaaa",
      "docker notify aaaaaaa",
      `status 7 success deployed aaaaaaa ${URL}`,
      "status 3 inactive superseded by a newer deploy",
    ]);
  });

  test("a failed beforeStart command stops the Preview with its own reason, before firstBoot or up", async () => {
    const fake = fakes({ migrate: exited(1) });

    await deploy(deployAction(), fake.services);

    expect(fake.log.slice(-4)).toEqual([
      "docker migrate aaaaaaa",
      "docker stop aaaaaaa",
      "status 7 failure migrate exited 1",
      "status 3 inactive superseded by a newer deploy",
    ]);
    expect(fake.log).not.toContain("docker setup aaaaaaa");
    expect(fake.log).not.toContain("docker up aaaaaaa");
  });

  test("a failed afterHealthy command only notes it in the success, skips the phase's later commands, and logs it", async () => {
    const fake = fakes({ warm: exited(1) });

    await deploy(deployAction(), { ...fake.services, app: withPhases(AFTER_HEALTHY) });

    expect(fake.log.slice(-4)).toEqual([
      "pangolin createOrKeep 5",
      "docker warm aaaaaaa",
      `status 7 success deployed aaaaaaa, warm exited 1 ${URL}`,
      "status 3 inactive superseded by a newer deploy",
    ]);
    expect(fake.log).not.toContain("docker notify aaaaaaa");
    expect(fake.log).not.toContain("docker stop aaaaaaa");
    expect(quiet[1]).toHaveBeenCalledWith(expect.stringContaining("afterHealthy: warm exited 1"));
  });

  test("a beforeStart command that times out has its container removed before the Preview is stopped", async () => {
    const fake = fakes({ migrate: { ...exited(137), timedOut: true } });

    await deploy(deployAction(), fake.services);

    expect(fake.log.slice(-5)).toEqual([
      "docker migrate aaaaaaa",
      // Its `docker compose run` was killed, but its container runs on.
      `docker rm banki-pr-5-beforestart-1-${NOW.getTime()}`,
      "docker stop aaaaaaa",
      "status 7 failure migrate timed out",
      "status 3 inactive superseded by a newer deploy",
    ]);
  });

  test("names each command's one-off container by its project, phase, place and the deploy's start", async () => {
    const fake = fakes();
    const containers: string[] = [];
    const runCommand = fake.services.docker.runCommand;
    fake.services.docker.runCommand = (file, invocation, name) => {
      containers.push(invocation.container);
      return runCommand(file, invocation, name);
    };

    await deploy(deployAction(), fake.services);

    expect(containers).toEqual([
      `banki-pr-5-beforestart-1-${NOW.getTime()}`,
      `banki-pr-5-firstboot-1-${NOW.getTime()}`,
      `banki-pr-5-firstboot-2-${NOW.getTime()}`,
    ]);
  });

  test("an afterHealthy command that times out says so in the success", async () => {
    const fake = fakes({ notify: { ...exited(137), timedOut: true } });

    await deploy(deployAction(), { ...fake.services, app: withPhases(AFTER_HEALTHY) });

    expect(fake.log).toContain(`status 7 success deployed aaaaaaa, notify timed out ${URL}`);
    expect(fake.log).toContain(`docker rm banki-pr-5-afterhealthy-2-${NOW.getTime()}`);
    expect(fake.log).not.toContain("docker stop aaaaaaa");
  });

  test("a step that times out says so", async () => {
    const fake = fakes({ setup: { ...exited(137), timedOut: true } });

    await deploy(deployAction(), fake.services);

    expect(fake.log).toContain("status 7 failure setup timed out");
  });

  test("down and pull failures have their own reasons", async () => {
    const down = fakes({ down: exited(1) });
    const pull = fakes({ pull: exited(1) });

    await deploy(deployAction(), down.services);
    await deploy(deployAction(), pull.services);

    expect(down.log).toContain("status 7 failure couldn't remove the previous Preview");
    expect(pull.log).toContain("status 7 failure couldn't pull the images");
  });

  test("up failing names the service that isn't healthy", async () => {
    const fake = fakes({ up: exited(1) });

    await deploy(deployAction(), fake.services);

    expect(fake.log).toContain("status 7 failure api not healthy after 60 s");
    expect(fake.log).not.toContain("docker health aaaaaaa");
  });

  test("a health check refused while Caddy starts is tried again", async () => {
    const fake = fakes({ health: [exited(1), exited(1), healthy(SHA)] });

    await deploy(deployAction(), fake.services);

    expect(fake.sleeps()).toBe(2);
    expect(fake.log).toContain(`status 7 success deployed aaaaaaa ${URL}`);
  });

  test("a health check that never answers fails it after every attempt", async () => {
    const fake = fakes({ health: [exited(1)] });

    await deploy(deployAction(), fake.services);

    expect(fake.log.filter((line) => line === "docker health aaaaaaa")).toHaveLength(
      HEALTH_ATTEMPTS,
    );
    expect(fake.log).toContain("status 7 failure health check failed (exited 1)");
  });

  test("a Pangolin failure gives a short fixed reason, never Pangolin's own text: a 409 is the host taken", async () => {
    const withStatus = fakes();
    withStatus.failPangolin(
      new PangolinError("PUT /org/x/public-resource: HTTP 409 {secret body}", 409),
    );
    const network = fakes();
    network.failPangolin(new Error("connect ECONNREFUSED 10.0.0.1:3003"));

    await deploy(deployAction(), withStatus.services);
    await deploy(deployAction(), network.services);

    expect(withStatus.log).toContain("docker stop aaaaaaa");
    expect(withStatus.log).toContain("status 7 failure Pangolin: host taken");
    expect(network.log).toContain("status 7 failure Pangolin: couldn't create the resource");
    expect([...withStatus.log, ...network.log].join("\n")).not.toMatch(/secret body|ECONNREFUSED/);
  });

  test("a Pangolin call lost in an uplink stall is tried again, and the deploy succeeds", async () => {
    const fake = fakes();
    fake.failPangolin(
      new Error("The operation timed out."),
      new PangolinError("PUT /org/x/public-resource: HTTP 502 Bad Gateway", 502),
      undefined,
    );

    await deploy(deployAction(), fake.services);

    expect(fake.log.filter((line) => line === "pangolin createOrKeep 5")).toHaveLength(3);
    expect(fake.sleeps()).toBe(2);
    expect(fake.log).not.toContain("docker stop aaaaaaa");
    expect(fake.log).toContain(`status 7 success deployed aaaaaaa ${URL}`);
  });

  test("a Pangolin call that never comes back fails it once every retry is spent", async () => {
    const fake = fakes();
    fake.failPangolin(new Error("connect ETIMEDOUT 10.0.0.1:443"));

    await deploy(deployAction(), fake.services);

    expect(fake.log.filter((line) => line === "pangolin createOrKeep 5")).toHaveLength(
      PANGOLIN_RETRY_DELAYS_MS.length + 1,
    );
    expect(fake.sleeps()).toBe(PANGOLIN_RETRY_DELAYS_MS.length);
    expect(fake.log).toContain("status 7 failure Pangolin: couldn't create the resource");
  });

  test("a Pangolin refusal won't pass by itself, so it fails at once", async () => {
    for (const status of [409, 401, 400]) {
      const fake = fakes();
      fake.failPangolin(new PangolinError(`PUT /org/x/public-resource: HTTP ${status}`, status));

      await deploy(deployAction(), fake.services);

      expect(fake.log.filter((line) => line === "pangolin createOrKeep 5")).toHaveLength(1);
      expect(fake.sleeps()).toBe(0);
    }
  });

  test("a missing secret fails the command that needs it, its path only in the agent's log", async () => {
    const fake = fakes();
    fake.services.readSecret = () =>
      Promise.reject(new ConfigError("Can't read the secret age-key in /run/secrets"));

    await deploy(deployAction(), fake.services);

    expect(fake.log).toContain("status 7 failure setup: a secret is missing, see the agent's log");
    expect(fake.log.join("\n")).not.toContain("/run/secrets");
    expect(fake.log).not.toContain("docker up aaaaaaa");
  });

  test("a secret its lock can't give fails the command that needs it, saying why in its status", async () => {
    const fake = fakes();
    const why =
      "BANKI_PREVIEW_PASSWORD isn't in .dockolin/secrets.lock.yaml: run the secrets workflow";
    fake.services.readSecret = () => Promise.reject(new SecretsLockError(why));

    await deploy(deployAction(), fake.services);

    expect(fake.log).toContain(`status 7 failure setup: ${why}`);
    expect(fake.log).not.toContain("docker up aaaaaaa");
  });

  test("a health check with no commit to report passes on its exit code alone", async () => {
    const fake = fakes({ health: ok("OK") });
    const app = exampleApp();
    app.config.health = { ...app.config.health, commit: undefined };

    await deploy(deployAction(), { ...fake.services, app });

    expect(fake.log).toContain(`status 7 success deployed aaaaaaa ${URL}`);
  });

  test("an unexpected error gives a fixed reason, and its text stays in the agent's log", async () => {
    const fake = fakes();
    fake.services.readSecret = () =>
      Promise.reject(new Error("Can't read the secret age-key in /run/secrets"));

    await deploy(deployAction(), fake.services);

    expect(fake.log).toContain("status 7 failure agent error, see the agent's log");
    expect(fake.log.join("\n")).not.toContain("/run/secrets");
  });
});

describe("confirm", () => {
  test("passes with nothing taken down: health, the resource, success, and the older ones inactive", async () => {
    const fake = fakes();

    await confirm(confirmAction(), fake.services);

    expect(fake.log).toEqual([
      "docker health aaaaaaa",
      "pangolin createOrKeep 5",
      `status 7 success deployed aaaaaaa ${URL}`,
      "status 3 inactive superseded by a newer deploy",
    ]);
  });

  test("runs no lifecycle phase: the head already runs", async () => {
    const fake = fakes();

    await confirm(confirmAction(), { ...fake.services, app: withPhases(AFTER_HEALTHY) });

    expect(fake.log).toEqual([
      "docker health aaaaaaa",
      "pangolin createOrKeep 5",
      `status 7 success deployed aaaaaaa ${URL}`,
      "status 3 inactive superseded by a newer deploy",
    ]);
  });

  test("fails by stopping the Preview and marking the failure", async () => {
    const fake = fakes({ health: healthy("b".repeat(40)) });

    await confirm(confirmAction(), fake.services);

    expect(fake.log).toEqual([
      "docker health aaaaaaa",
      "docker stop aaaaaaa",
      "status 7 failure health reports wrong commit bbbbbbb",
      "status 3 inactive superseded by a newer deploy",
    ]);
  });
});

const slugPrevious: SlugProject = {
  slug: "blue",
  sha: OLD_SHA,
  deployedAt: NOW,
  digests: { api: OLD_API, web: OLD_WEB },
  services: { api: "running", web: "running" },
};

/** A Slug Preview's deploy, over the project its previous deploy made. */
const slugDeploy = (): DeployAction => ({
  pool: "slug",
  kind: "deploy",
  slug: "blue",
  sha: SHA,
  deploymentId: 7,
  digests: { api: API_DIGEST, web: WEB_DIGEST },
  previous: slugPrevious,
  supersedes: [3],
  deployedAt: NOW,
  needs: [],
});

describe("a Slug Preview's deploy", () => {
  test("runs the same steps under the slug pool's limits, and succeeds at its Slug's URL", async () => {
    const fake = fakes();

    await deploy(slugDeploy(), fake.services);

    expect(fake.log).toEqual([
      "latest status 7",
      "status 7 in_progress starting aaaaaaa",
      `docker down ${OLD_API}`,
      "docker pull aaaaaaa",
      "docker migrate aaaaaaa",
      `email ${EMAIL}`,
      "docker setup aaaaaaa",
      "docker seed aaaaaaa",
      "docker up aaaaaaa",
      "docker health aaaaaaa",
      "pangolin createOrKeep blue",
      "latest status 7",
      "status 7 success deployed aaaaaaa https://blue.banki.dkomeza.com",
      "status 3 inactive superseded by a newer deploy",
    ]);
    for (const target of fake.targets) {
      expect(target.key).toBe("blue");
      expect(previewInjection(target).resources).toEqual({
        api: { memory: "128m", cpus: "0.5" },
        web: { memory: "48m", cpus: "0.25" },
      });
    }
  });

  test("taken down once it is routed runs no afterHealthy, and is marked nothing", async () => {
    const fake = fakes();
    fake.setLatest("queued", "inactive");

    await deploy(slugDeploy(), { ...fake.services, app: withPhases(AFTER_HEALTHY) });

    expect(fake.log.slice(-4)).toEqual([
      "docker health aaaaaaa",
      "pangolin createOrKeep blue",
      "latest status 7",
      "latest status 7",
    ]);
    expect(fake.log).not.toContain("docker warm aaaaaaa");
  });

  test("whose status can't be read once it is routed still runs afterHealthy", async () => {
    const fake = fakes();
    fake.setLatest("queued", new Error("GitHub 502"), "queued");

    await deploy(slugDeploy(), { ...fake.services, app: withPhases(AFTER_HEALTHY) });

    expect(fake.log).toContain("docker warm aaaaaaa");
    expect(fake.log).toContain("status 7 success deployed aaaaaaa https://blue.banki.dkomeza.com");
  });

  test("taken down while it deployed isn't marked a success, which would bring it back", async () => {
    const fake = fakes();
    fake.setLatest("queued", "inactive");

    await deploy(slugDeploy(), fake.services);

    expect(fake.log.filter((line) => line.startsWith("status "))).toEqual([
      "status 7 in_progress starting aaaaaaa",
    ]);
  });

  test("taken down before it started touches nothing: no in_progress over the down, no Docker", async () => {
    const fake = fakes();
    fake.setLatest("inactive");

    await deploy(slugDeploy(), fake.services);

    expect(fake.log).toEqual(["latest status 7"]);
  });

  test("taken down while it deployed, then failing, is stopped and marked nothing", async () => {
    const fake = fakes({ health: healthy("b".repeat(40)) });
    fake.setLatest("queued", "inactive");

    await deploy(slugDeploy(), fake.services);

    expect(fake.log).toContain("docker stop aaaaaaa");
    expect(fake.log.filter((line) => line.startsWith("status "))).toEqual([
      "status 7 in_progress starting aaaaaaa",
    ]);
  });

  test("whose status can't be read fails before it writes or runs anything", async () => {
    const fake = fakes();
    fake.setLatest(new Error("GitHub 502"));

    const outcome = await deploy(slugDeploy(), fake.services).then(
      () => "done",
      () => "failed",
    );

    expect(outcome).toBe("failed");
    expect(fake.log).toEqual(["latest status 7"]);
  });

  test("failing, whose status then can't be read, is stopped and marked nothing", async () => {
    const fake = fakes({ health: healthy("b".repeat(40)) });
    fake.setLatest("queued", new Error("GitHub 502"));

    const outcome = await deploy(slugDeploy(), fake.services).then(
      () => "done",
      () => "failed",
    );

    expect(outcome).toBe("failed");
    expect(fake.log).toContain("docker stop aaaaaaa");
    expect(fake.log.filter((line) => line.startsWith("status "))).toEqual([
      "status 7 in_progress starting aaaaaaa",
    ]);
  });

  test("succeeding, whose status then can't be read, runs on unrecorded for the next loop to confirm", async () => {
    const fake = fakes();
    fake.setLatest("queued", new Error("GitHub 502"));

    const outcome = await deploy(slugDeploy(), fake.services).then(
      () => "done",
      () => "failed",
    );

    expect(outcome).toBe("failed");
    expect(fake.log).not.toContain("docker stop aaaaaaa");
    expect(fake.log.filter((line) => line.startsWith("status "))).toEqual([
      "status 7 in_progress starting aaaaaaa",
    ]);
  });

  test("a confirm whose status can't be read fails before it writes or checks anything", async () => {
    const fake = fakes();
    fake.setLatest(new Error("GitHub 502"));

    const outcome = await confirm(
      {
        pool: "slug",
        kind: "confirm",
        slug: "blue",
        sha: SHA,
        deploymentId: 7,
        project: { ...slugPrevious, sha: SHA },
        supersedes: [3],
      },
      fake.services,
    ).then(
      () => "done",
      () => "failed",
    );

    expect(outcome).toBe("failed");
    expect(fake.log).toEqual(["latest status 7"]);
  });

  test("a confirm of one taken down touches nothing", async () => {
    const fake = fakes();
    fake.setLatest("inactive");

    await confirm(
      {
        pool: "slug",
        kind: "confirm",
        slug: "blue",
        sha: SHA,
        deploymentId: 7,
        project: { ...slugPrevious, sha: SHA },
        supersedes: [3],
      },
      fake.services,
    );

    expect(fake.log).toEqual(["latest status 7"]);
  });

  test("a PR Preview's deploy runs under the PR Previews' limits, and never asks", async () => {
    const fake = fakes();

    await deploy(deployAction(), fake.services);

    expect(fake.log).not.toContain("latest status 7");
    for (const target of fake.targets) {
      expect(previewInjection(target).resources).toEqual({
        api: { memory: "256m", cpus: "1" },
        web: { memory: "128m", cpus: "0.5" },
      });
    }
  });
});
