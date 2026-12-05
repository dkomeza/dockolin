import {
  type AnyAction,
  type AppAction,
  type AppPlan,
  NO_PLAN,
  orderApps,
  orderPlans,
  orSkip,
  type Pool,
  runActions,
} from "./act";
import { type App, builtServices, imagesOf } from "./app";
import * as clone from "./clone";
import {
  ConfigError,
  gitHubAppId,
  NEWTS_DIR,
  newtEndpoint,
  pangolinSettings,
  readAppSecret,
  readSecret,
  SECRETS,
} from "./config";
import { confirm, deploy, type Services } from "./deploy";
import * as docker from "./docker";
import { lookUp } from "./ghcr";
import { gitHub, type GitHub } from "./github";
import { appJwt, installationTokens, type InstallationTokens } from "./github-app";
import { HELPER, removeFinishedHelper, runHelper, START_WAIT_MS } from "./helper";
import { installedApps } from "./installed";
import { appLoader } from "./load";
import { deployLongLived } from "./long-lived-deploy";
import * as longLivedDocker from "./long-lived-docker";
import { type LongLivedAction, planLongLivedParts, withoutWaiting } from "./long-lived-planner";
import { LogOnce, placeLongLivedResources } from "./long-lived-resources";
import { keyOf, shortSha } from "./naming";
import {
  type AppOnServer,
  appsOnServer,
  ensureNewts,
  loopNetworks,
  networksOnServer,
} from "./newts";
import { type Pangolin, pangolin, type RoutedApp } from "./pangolin";
import {
  type Action,
  type DockerProject,
  type ImagesReady,
  imagesToCheck,
  type PangolinResource,
  isFullReadLoop,
  type PlanParts,
  planParts,
} from "./planner";
import { updateDecision } from "./self-update";
import { ensureSites, type EnsuredSites } from "./sites";
import {
  planSlugParts,
  type SlugAction,
  type SlugImagesReady,
  type SlugProject,
  slugImagesToCheck,
} from "./slug-planner";
import { countdown, leavingApps, tearDown, teardownDocker } from "./teardown";

// The pull agent (ADR-0008, ADR-0011, ADR-0017, BAN-109): every 30 s it first
// moves itself onto the agent repo's `main` when that moved (ADR-0009,
// BAN-111), then lists the repos its GitHub App is installed on, which are
// the apps when their `main` has a deploy config (installed.ts, BAN-119), and
// tears down an app whose repo has left the installation for 24 hours
// (teardown.ts). For every app, it reads the app's deploy config from the
// app's `main`, observes its open PRs, Docker projects, Deployments, images
// and Pangolin resources, asks each pool's planner what to do, and does it,
// one action at a time. An app whose config is refused, or whose repo can't
// be read, waits; the others go on.

const SLEEP_MS = 30_000;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Settings = {
  /** The GitHub App's tokens, and the repos it is installed on: the apps. */
  tokens: InstallationTokens;
  /** The org's Pangolin: each app's sites, and its Previews' and installations' resources. */
  pangolin: Pangolin;
  /** The PANGOLIN_ENDPOINT every app's Newts reach Pangolin at. */
  newtEndpoint: string;
  /** An installation token for the agent repo, which its clone fetches with. */
  agentToken: () => Promise<string>;
};

async function start(): Promise<Settings> {
  try {
    const appId = gitHubAppId();
    // The key is read on every mint, so one `bootstrap` rewrites applies
    // without a restart; the App ID only on start. A key that can't sign
    // stops the start, not every loop.
    appJwt(appId, readSecret(SECRETS.githubAppKey), new Date());
    const tokens = installationTokens({
      appId,
      privateKey: () => readSecret(SECRETS.githubAppKey),
    });
    const org = pangolin({
      ...pangolinSettings(),
      apiKey: readSecret(SECRETS.pangolinApiKey),
    });
    const endpoint = newtEndpoint();
    // The helper whose `up` started this agent may still be finishing it.
    const leftover = await removeFinishedHelper(START_WAIT_MS).catch((error: unknown) => {
      console.error(`Couldn't remove the old ${HELPER}: ${errorText(error)}`);
    });
    if (leftover === "running") {
      console.error(
        `${HELPER} is still running after ${START_WAIT_MS / 60_000} minutes: leaving it, to be removed on the next start`,
      );
    }
    return {
      tokens,
      pangolin: org,
      newtEndpoint: endpoint,
      agentToken: () => tokens.tokenFor(clone.AGENT_REPO),
    };
  } catch (error) {
    console.error(`Can't start: ${errorText(error)}`);
    return process.exit(1);
  }
}

/** The `main` commits whose self-update failed, tried again only after a restart. */
const failedUpdates = new Set<string>();

/**
 * Rebuilds and restarts the agent from its own clone of the agent repo's
 * `main` when `main` isn't the commit it runs (ADR-0009, BAN-111). It blocks
 * the loop like any action; on success the new agent replaces this one in the
 * middle of it.
 */
async function keepCurrent({ agentToken }: Settings): Promise<void> {
  let main: string;
  try {
    main = await clone.fetchMain(await agentToken());
  } catch (error) {
    console.error(`Self-update: couldn't fetch main, trying again next loop: ${errorText(error)}`);
    return;
  }
  // Empty for an agent a person started; the helper sets it to what it builds.
  const running = process.env.DOCKOLIN_COMMIT?.trim() ?? "";
  const decision = updateDecision({ running, main, failed: failedUpdates });
  if (decision.kind !== "update") return;

  const target = `main ${shortSha(main)}`;
  console.log(`Self-update: rebuilding on ${target}, since ${decision.why}`);
  failedUpdates.add(main);
  try {
    const exitCode = await runHelper(main, process.env.DOCKOLIN_SECRETS ?? "");
    console.error(
      exitCode === 0
        ? `Self-update to ${target}: the helper finished, but didn't replace this agent. Keeping it, and not trying ${target} again`
        : `Self-update to ${target} failed: the helper exited ${exitCode}. Keeping this agent, and not trying ${target} again`,
    );
  } catch (error) {
    console.error(
      `Self-update to ${target} failed: ${errorText(error)}. Keeping this agent, and not trying ${target} again`,
    );
  }
}

const loader = appLoader();

/**
 * Which Preview pool's deploy goes first in each app when both have one
 * waiting, and which app's deploy goes first when more than one has. Only
 * fairness hangs on them, so losing them to a restart loses nothing that
 * matters.
 */
const turns = new Map<string, Pool>();
let appTurn = 0;

/** The refusals, each logged once while it lasts. */
const refusals = new LogOnce((line) => console.error(line));

const installed = installedApps();
const countdowns = countdown();

/** The last successful listing of the installation's repos, which stands while listing fails. */
let lastRepos: string[] | undefined;
/** The apps on the server, by their Newts, as last listed. */
let lastOnServer: AppOnServer[] = [];

/** Each repo's GitHub adapter, with its installation token. */
const gitHubs = new Map<string, GitHub>();

function gitHubOf(repo: string, tokens: InstallationTokens): GitHub {
  let found = gitHubs.get(repo);
  if (found === undefined) {
    found = gitHub(repo, () => tokens.tokenFor(repo));
    gitHubs.set(repo, found);
  }
  return found;
}

/**
 * The installation's repos, as this loop lists them or, when that fails,
 * as the last listing did, and the apps on the server whose repos have left
 * it. Counts down each one's teardown on a successful listing, and tears
 * down those that are due (teardown.ts).
 */
async function installation(settings: Settings, now: Date) {
  const listed = await settings.tokens.installedRepos().catch((error: unknown) => {
    refusals.note(
      `Couldn't list the repos the GitHub App is installed on, so the last list stands, and no app is torn down: ${errorText(error)}`,
    );
    return undefined;
  });
  if (listed !== undefined) lastRepos = listed;
  const onServer = await appsOnServer().catch((error: unknown) => {
    refusals.note(
      `Couldn't list the apps on the server, so no app is torn down: ${errorText(error)}`,
    );
    return undefined;
  });
  if (onServer !== undefined) lastOnServer = onServer;
  const repos = lastRepos ?? [];
  if (listed !== undefined && onServer !== undefined) {
    const { due, lines } = countdowns.update(onServer, listed, now);
    for (const line of lines) console.log(line);
    for (const app of due) {
      try {
        const { kept } = await tearDown(app.name, {
          docker: teardownDocker,
          pangolin: settings.pangolin,
          newtsDir: NEWTS_DIR,
        });
        console.log(
          kept.length === 0
            ? `${app.name}: torn down, since ${app.repo} left the GitHub App's installation. It had no data volumes`
            : `${app.name}: torn down, since ${app.repo} left the GitHub App's installation. Kept its data volumes, with their Snapshots: delete them by hand once you no longer need them: docker volume rm ${kept.join(" ")}`,
        );
      } catch (error) {
        refusals.note(
          `${app.name}: couldn't finish its teardown, so it is tried again next loop: ${errorText(error)}`,
        );
      }
    }
  }
  return { repos, leaving: leavingApps(lastOnServer, repos) };
}

/** One app this loop: its config, its GitHub adapter, and what its actions act through. */
type Context = {
  app: App;
  github: GitHub;
  pangolin: Pangolin;
  /** The app's own sites' numeric IDs, as this loop found or made them. */
  siteIds: EnsuredSites["siteIds"];
  now: Date;
};

async function reconcile(settings: Settings, loop: number): Promise<void> {
  const { pangolin: org } = settings;
  const loaded: Context[] = [];
  // What the last loop refused is what this loop's refusals are checked against.
  refusals.next();
  const now = new Date();
  // The apps, after any teardown that is due, which frees its name.
  const { repos, leaving } = await installation(settings, now);
  const found = await installed.find(repos, (repo) => gitHubOf(repo, settings.tokens), leaving);
  for (const line of found.refused) refusals.note(line);
  // Every app's subnets come from the networks on the server (BAN-120): its
  // own, read back, or a new block clear of all of them and of the blocks
  // picked for the apps before it this loop.
  const networksOf = await loopNetworks({
    listNetworks: networksOnServer,
    ensureNewts: (entry) => ensureNewts(entry, NEWTS_DIR),
    log: (line) => console.log(line),
  });
  for (const { entry, commit, config } of found.apps) {
    const github = gitHubOf(entry.repo, settings.tokens);
    // The app's sites, then its networks and Newts: its Previews and
    // installations join those networks, and Pangolin routes to them through
    // those Newts, each of which serves one of the sites with the settings
    // the sites gave it.
    const sites = await ensureSites(entry.name, {
      pangolin: org,
      dir: NEWTS_DIR,
      endpoint: settings.newtEndpoint,
    }).catch((error: unknown) => errorText(error));
    if (typeof sites === "string") {
      const message = `${entry.name}: couldn't find or make its Pangolin sites, so its deploys wait: ${sites}`;
      refusals.note(message);
      continue;
    }
    for (const line of sites.done) console.log(`${entry.name}: ${line}`);
    const networks = await networksOf(entry);
    if ("waits" in networks) {
      refusals.note(networks.waits);
      continue;
    }
    const app = await loader.load(
      { ...entry, subnets: networks.subnets },
      { commit, config },
      github,
    );
    if (app === undefined) continue;
    // Every Preview's and installation's resource is at a host of the app's domain.
    const domain = await org.domainId(app.config.domain).catch((error: unknown) => {
      // Pangolin's, not the config's: the app waits this loop only.
      console.error(
        `${app.name}: couldn't ask Pangolin for its domain, so its deploys wait: ${errorText(error)}`,
      );
      return null;
    });
    if (domain === null) continue;
    if (domain === undefined) {
      refusals.note(
        `${app.name}: the deploy config at main ${shortSha(app.commit)} can't be deployed, so nothing of ${app.repo} is: Pangolin has no domain ${app.config.domain}`,
      );
      continue;
    }
    loaded.push({ app, github, pangolin: org, siteIds: sites.siteIds, now });
  }

  // Pangolin serves every app's Previews and installations, so failing it
  // fails the loop.
  const resources = loaded.length > 0 ? await org.resources() : [];
  // Each installation's resource, made when it is missing. One that isn't
  // in place by now waits this loop, untouched.
  const waiting = new Map<string, Set<string>>();
  for (const { app, siteIds } of loaded) {
    const placed = await placeLongLivedResources({
      app: {
        names: app.names,
        route: app.config.route,
        environments: app.config.longLived?.environments ?? [],
      },
      siteId: siteIds.longLived,
      resources,
      createLongLived: (routed, environment, orphans) =>
        org.createLongLived(routed, environment, orphans),
    });
    for (const line of placed.made) console.log(line);
    for (const line of placed.failed) console.error(line);
    for (const line of placed.held) refusals.note(line);
    waiting.set(app.name, placed.waiting);
  }

  const full = isFullReadLoop(loop);
  const plans: { app: string; plan: AppPlan }[] = [];
  for (const context of loaded) {
    // Docker failing for one app fails only that app's loop.
    const plan = await orSkip(context.app.name, () =>
      planApp(context, resources, full, waiting.get(context.app.name) ?? new Set()),
    );
    if (plan !== undefined) plans.push({ app: context.app.name, plan });
  }

  const ordered = orderApps(plans, appTurn);
  appTurn = ordered.turn;
  const contexts = new Map(loaded.map((context) => [context.app.name, context]));
  await runActions(
    ordered.actions,
    (action) => summary(action, contexts),
    (action) => {
      const context = contexts.get(action.app);
      if (context === undefined) throw new Error(`no app ${action.app}`);
      return isLongLivedAction(action)
        ? executeLongLived(action, context)
        : isSlugAction(action)
          ? executeSlug(action, context)
          : execute(action, context);
    },
  );
}

/** One app's observations, and its pools' plans, ordered. */
async function planApp(
  context: Context,
  resources: PangolinResource[],
  full: boolean,
  waiting: ReadonlySet<string>,
): Promise<AppPlan> {
  const { app, github, siteIds, now } = context;
  const { config, names } = app;
  const name = app.name;
  // The Deployments are read only as far back as the open PRs and the Docker
  // projects need, so Docker comes first (it is local and quick). Each pool's
  // own GitHub reads fail only that pool, which then waits, untouched.
  const projects =
    config.previews === undefined ? { prs: [], slugs: [] } : await docker.discoverProjects(app);
  const installations =
    config.longLived === undefined ? {} : await longLivedDocker.discoverLongLived(app);
  const prPool = config.previews?.pr;
  const slugPool = config.previews?.slug;
  const longLived = config.longLived;
  const [prRead, slugDeployments, longLivedDeployments] = await Promise.all([
    prPool === undefined
      ? undefined
      : orSkip(`${name}: PR Previews`, async () => {
          const pullRequests = await github.openPullRequests();
          const deployments = await github.previewDeployments(
            prPool.environment,
            pullRequests,
            projects.prs,
            { full },
          );
          return { pullRequests, deployments };
        }),
    slugPool === undefined
      ? undefined
      : orSkip(`${name}: Slug Previews`, () =>
          github.slugPreviewDeployments(slugPool.environment, names, projects.slugs, { full }),
        ),
    longLived === undefined
      ? undefined
      : orSkip(`${name}: long-lived installations`, () =>
          github.longLivedDeployments(
            longLived.environments.map((environment) => environment.name),
            builtServices(app),
            { full },
          ),
        ),
  ]);
  const shared = { resources, siteId: siteIds.previews, now };
  const images = { images: imagesOf(app), projectName: names.projectName };
  const routed = config.route.service;

  let prPlan: PlanParts<Action> = NO_PLAN;
  if (prPool !== undefined && prRead !== undefined) {
    const observed = {
      ...prRead,
      ...shared,
      app: { repo: app.repo, names, routed },
      projects: projects.prs,
      limits: { cap: prPool.cap, idleDays: prPool.idleDays },
    };
    const ready: ImagesReady[] = [];
    // The PR pool has no timeout, so a failed lookup counts as not ready.
    for (const { pr, sha } of imagesToCheck(observed)) {
      const found = await lookUp(images, pr, sha);
      if (typeof found === "object") ready.push({ pr, sha, digests: found.digests });
    }
    prPlan = planParts({ ...observed, images: ready });
  }

  let slugPlan: PlanParts<SlugAction> = NO_PLAN;
  if (slugPool !== undefined && slugDeployments !== undefined) {
    const observed = {
      ...shared,
      app: { names, routed },
      deployments: slugDeployments,
      projects: projects.slugs,
      limits: { cap: slugPool.cap },
    };
    const ready: SlugImagesReady[] = [];
    const missing: { slug: string; sha: string }[] = [];
    for (const { slug, sha } of slugImagesToCheck(observed)) {
      const found = await lookUp(images, slug, sha);
      if (typeof found === "object") ready.push({ slug, sha, digests: found.digests });
      else if (found === "missing") missing.push({ slug, sha });
    }
    slugPlan = planSlugParts({ ...observed, images: ready, missing });
  }

  // No images to look up: a long-lived Deployment's payload names them. An
  // installation whose resource isn't in place waits.
  const longLivedPlan =
    longLived === undefined || longLivedDeployments === undefined
      ? NO_PLAN
      : withoutWaiting(
          planLongLivedParts({
            app: {
              environments: longLived.environments.map((environment) => ({
                name: environment.name,
                resettable: environment.resettable,
              })),
              images: imagesOf(app),
            },
            installations,
            deployments: longLivedDeployments,
            now,
          }),
          waiting,
        );

  const ordered = orderPlans(prPlan, slugPlan, turns.get(name) ?? "pr", longLivedPlan);
  turns.set(name, ordered.turn);
  return ordered;
}

const isSlugAction = (action: AnyAction): action is SlugAction & { app: string } =>
  "pool" in action && action.pool === "slug";

const isLongLivedAction = (action: AnyAction): action is LongLivedAction & { app: string } =>
  "pool" in action && action.pool === "long-lived";

/** The app as its Previews' resources need it: on its Previews site. */
const routedOf = ({ app, siteIds }: Context): RoutedApp => ({
  names: app.names,
  route: app.config.route,
  siteId: siteIds.previews,
});

async function execute(action: Action, context: Context) {
  const { app, github, pangolin: org } = context;
  switch (action.kind) {
    case "create-deployment": {
      const environment = app.config.previews?.pr?.environment;
      if (environment === undefined) throw new Error(`${app.name} has no PR Previews`);
      const id = await github.createDeployment(environment, action.pr, action.sha);
      await github.setStatus(id, "queued", `waiting for images of ${shortSha(action.sha)}`);
      return;
    }
    case "mark-queued":
      return github.setStatus(
        action.deploymentId,
        "queued",
        `waiting for images of ${shortSha(action.sha)}`,
      );
    case "deploy":
      return deploy(action, services(context));
    case "confirm":
      return confirm(action, services(context));
    case "teardown":
      return teardown(action.project, context);
    case "remove": {
      // Marked first: should the rest fail, the next loop sees the mark and
      // finishes the teardown, and the head waits for the next push.
      if (action.deploymentId !== undefined) {
        await github.setStatus(action.deploymentId, "inactive", action.description);
      }
      for (const resourceId of action.resourceIds) await org.deleteResource(resourceId);
      return teardown(action.project, context);
    }
    case "mark-inactive":
      return github.setStatus(
        action.deploymentId,
        "inactive",
        action.reason === "closed" ? "PR closed" : "superseded by a newer deploy",
      );
    case "create-resource":
      return org.createOrKeep(routedOf(context), action.pr);
    case "delete-resource":
      return org.deleteResource(action.resourceId);
  }
}

async function executeSlug(action: SlugAction, context: Context) {
  const { github, pangolin: org } = context;
  switch (action.kind) {
    case "mark-queued":
      return github.setStatus(
        action.deploymentId,
        "queued",
        `waiting for images of ${shortSha(action.sha)}`,
      );
    case "deploy":
      return deploy(action, services(context));
    case "confirm":
      return confirm(action, services(context));
    case "teardown":
      return teardown(action.project, context);
    case "remove": {
      // Marked first, as a PR Preview's: should the rest fail, the next loop
      // sees it inactive and finishes the teardown, and it stays down.
      if (action.deploymentId !== undefined) {
        await github.setStatus(action.deploymentId, "inactive", action.description);
      }
      for (const resourceId of action.resourceIds) await org.deleteResource(resourceId);
      if (action.project !== undefined) await teardown(action.project, context);
      return;
    }
    case "mark-inactive":
      return github.setStatus(action.deploymentId, "inactive", "superseded by a newer deploy");
    case "mark-invalid":
      return github.setStatus(action.deploymentId, "failure", "invalid slug");
    case "mark-failed":
      return github.setStatus(action.deploymentId, "failure", action.description);
    case "create-resource":
      return org.createOrKeep(routedOf(context), action.slug);
    case "delete-resource":
      return org.deleteResource(action.resourceId);
  }
}

async function executeLongLived(action: LongLivedAction, { app, github }: Context) {
  switch (action.kind) {
    case "deploy":
      return deployLongLived(action, {
        app,
        github,
        docker: longLivedDocker,
        readSecret: (name) => readAppSecret(app, name),
        sleep: (ms) => Bun.sleep(ms),
      });
    case "mark-inactive":
      return github.setStatus(action.deploymentId, "inactive", "superseded by a newer deploy");
    case "mark-invalid":
      return github.setStatus(action.deploymentId, "failure", "invalid payload");
  }
}

async function teardown(project: DockerProject | SlugProject, context: Context): Promise<void> {
  const prepared = await docker.prepare(docker.targetOf(context.app, project, context.now));
  const result = await docker.down(prepared);
  if (result.exitCode !== 0) throw new Error(`down ${docker.failure(result)}`);
}

const services = (context: Context): Services => ({
  app: context.app,
  github: context.github,
  pangolin: { createOrKeep: (key) => context.pangolin.createOrKeep(routedOf(context), key) },
  docker,
  readSecret: (name) => readAppSecret(context.app, name),
  sleep: (ms) => Bun.sleep(ms),
});

function summary(action: AppAction, contexts: Map<string, Context>): string {
  const names = contexts.get(action.app)?.app.names;
  if (names === undefined) return `${action.app}: ${action.kind}`;
  if (isLongLivedAction(action)) {
    const project = names.longLivedProject(action.environment);
    if (action.kind === "deploy") return `${project}: deploy ${shortSha(action.sha)}`;
    return `${project}: ${action.kind} deployment ${action.deploymentId}`;
  }
  if (action.kind === "mark-invalid") {
    return `${action.app} Slug Preview deployment ${action.deploymentId}: mark-invalid`;
  }
  const project = names.projectName(
    action.kind === "teardown" ? keyOf(action.project) : keyOf(action),
  );
  if (action.kind === "remove") return `${project}: remove (${action.reason})`;
  if (action.kind === "mark-inactive") {
    return `${project}: mark-inactive deployment ${action.deploymentId} (${action.reason})`;
  }
  if (action.kind === "delete-resource") {
    return `${project}: delete-resource ${action.resourceId}`;
  }
  if ("sha" in action) return `${project}: ${action.kind} ${shortSha(action.sha)}`;
  return `${project}: ${action.kind}`;
}

const settings = await start();
for (let loop = 0; ; loop++) {
  // A failed update is logged and leaves this agent running: the apps are
  // reconciled regardless.
  await keepCurrent(settings).catch((error: unknown) => {
    console.error(`Self-update failed: ${errorText(error)}`);
  });
  try {
    await reconcile(settings, loop);
  } catch (error) {
    console.error(`Loop failed: ${errorText(error)}`);
    if (error instanceof ConfigError) process.exit(1);
  }
  await Bun.sleep(SLEEP_MS);
}
