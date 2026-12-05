import type { App, EntryWithSubnets } from "./app";
import { AppConfigError, type DeployConfig, PHASES, type Phases, secretNames } from "./app-config";
import { noDigests, previewInjection, previewVariables } from "./docker";
import { longLivedInjection, longLivedVariables } from "./long-lived-docker";
import { names, shortSha } from "./naming";
import {
  type LockOnMain,
  parseSecretsLock,
  SECRETS_LOCK_PATH,
  SecretsLockError,
} from "./secrets-lock";
import { tooSmall } from "./subnets";
import {
  checkTemplateSource,
  type Injection,
  postgresServiceMount,
  render,
  servicesJoining,
  type Template,
  type TemplateKind,
} from "./template";

// Reads one app's templates and secrets lock from its `main` (BAN-109,
// BAN-122), at the commit its deploy config was read at (installed.ts,
// BAN-119), so a loop never mixes two versions. They are read again only when `main` moves, or the app's
// subnets change: an app's result, good or not, is kept for its commit and
// subnets.

/** Where an app's files come from: its GitHub adapter in the agent, a fake in tests. */
export type AppSource = {
  mainCommit(): Promise<string>;
  fileAt(path: string, sha: string): Promise<string | undefined>;
};

/** Renders a template for one sample project and checks it: template.ts's render in the agent. */
export type CheckRender = (
  template: Template,
  project: string,
  variables: Record<string, string>,
  injection: Injection,
) => Promise<unknown>;

const SAMPLE_SHA = "0".repeat(40);
const SAMPLE_DATE = new Date(0);

/** An app's deploy config, as `main` had it at `commit`. */
export type ConfigAt = { commit: string; config: DeployConfig };

/**
 * The app at `commit`: its templates, read and checked against its config,
 * and its Previews and installations checked to fit its networks' subnets.
 * Throws an {@link AppConfigError} saying what is wrong when a template is
 * missing or refused.
 */
export async function loadAt(
  entry: EntryWithSubnets,
  { commit, config }: ConfigAt,
  source: AppSource,
  checkRender: CheckRender = render,
): Promise<App> {
  const read = async (path: string) => {
    const text = await source.fileAt(path, commit);
    if (text === undefined) {
      throw new AppConfigError(`${path} doesn't exist on main ${shortSha(commit)}`);
    }
    return text;
  };
  const built = Object.keys(config.services);
  const longLivedHosts = (config.longLived?.environments ?? [])
    .map((environment) => environment.host)
    .filter((host) => host !== config.domain)
    .map((host) => host.slice(0, -config.domain.length - 1));
  const app: App = {
    ...entry,
    commit,
    config,
    secretsLock: await lockAt(source, commit, config),
    names: names({
      name: entry.name,
      domain: config.domain,
      reserved: [...(config.previews?.slug?.reserved ?? []), ...longLivedHosts],
    }),
    previewTemplate: undefined,
    longLivedTemplate: undefined,
  };

  // Each template may join one external network: its app's own of its kind.
  const networkOf = (kind: TemplateKind) =>
    kind === "preview" ? app.names.previewsNetwork : app.names.longLivedNetwork;
  const template = async (path: string, kind: TemplateKind, required: string[]) =>
    checkTemplateSource(await read(path), path, kind, built, required, [networkOf(kind)]);
  if (config.previews !== undefined) {
    app.previewTemplate = await template(config.previews.template, "preview", [
      config.route.service,
      config.health.service,
      ...phaseServices(config.previews),
    ]);
  }
  if (config.longLived !== undefined) {
    const { snapshot } = config.longLived;
    app.longLivedTemplate = await template(config.longLived.template, "long-lived", [
      config.health.service,
      ...(snapshot.strategy === "postgres" ? [snapshot.service] : []),
      ...config.longLived.environments.flatMap(phaseServices),
    ]);
  }

  // Rendered once for each pool and installation, with sample values, so a
  // template Compose refuses, or one that breaks the hardening, stops the
  // app now rather than failing its first deploy. Each render also says how
  // many of its services join the app's network, for the check of its room.
  const digests = noDigests(app);
  const joining = { previews: 0, longLived: 0 };
  for (const key of previewKeys(config)) {
    const target = { app, key, sha: SAMPLE_SHA, deployedAt: SAMPLE_DATE, digests };
    if (app.previewTemplate !== undefined) {
      const rendered = await checkRender(
        app.previewTemplate,
        app.names.projectName(key),
        previewVariables(target),
        previewInjection(target),
      );
      const found = servicesJoining(rendered, app.names.previewsNetwork);
      joining.previews = Math.max(joining.previews, found);
    }
  }
  for (const { name: environment } of config.longLived?.environments ?? []) {
    const target = { app, environment, sha: SAMPLE_SHA, deployedAt: SAMPLE_DATE, digests };
    if (app.longLivedTemplate !== undefined) {
      const rendered = await checkRender(
        app.longLivedTemplate,
        app.names.longLivedProject(environment),
        longLivedVariables(target),
        longLivedInjection(target),
      );
      const snapshot = config.longLived?.snapshot;
      if (snapshot?.strategy === "postgres") {
        postgresServiceMount(rendered, snapshot.service, app.longLivedTemplate.path);
      }
      const found = servicesJoining(rendered, app.names.longLivedNetwork);
      joining.longLived = Math.max(joining.longLived, found);
    }
  }
  checkRoom(app, joining);
  return app;
}

/**
 * The app's secrets lock at `commit`, when its config names a secret. A lock
 * that is missing or refused doesn't stop the app: only the deploys whose
 * commands need a secret fail, saying why (secrets-lock.ts).
 */
async function lockAt(
  source: AppSource,
  commit: string,
  config: DeployConfig,
): Promise<LockOnMain> {
  if (secretNames(config).length === 0) return { kind: "missing" };
  const text = await source.fileAt(SECRETS_LOCK_PATH, commit);
  if (text === undefined) return { kind: "missing" };
  try {
    return { kind: "lock", lock: parseSecretsLock(text) };
  } catch (error) {
    if (!(error instanceof SecretsLockError)) throw error;
    return { kind: "refused", why: error.message };
  }
}

/** What is wrong with the app's secrets lock for its config, if anything. */
function lockProblem(app: App): string | undefined {
  const named = secretNames(app.config);
  const lock = app.secretsLock;
  const at = shortSha(app.commit);
  if (named.length === 0) return undefined;
  if (lock.kind === "missing") {
    return `main ${at} has no ${SECRETS_LOCK_PATH}, which the secrets its config names come from`;
  }
  if (lock.kind === "refused") return `${SECRETS_LOCK_PATH} at main ${at} is refused: ${lock.why}`;
  const lacking = named.filter((name) => lock.lock.secrets[name] === undefined);
  if (lacking.length === 0) return undefined;
  return `${SECRETS_LOCK_PATH} at main ${at} lacks ${lacking.join(", ")}, which its config names`;
}

/**
 * Refuses a config whose Previews or installations don't fit the app's
 * networks: every Preview the pools' caps allow, or every environment, times
 * the services of its template that join the network, each need an address
 * Docker hands out on it.
 */
function checkRoom(app: App, joining: { previews: number; longLived: number }): void {
  const { config, subnets } = app;
  const { previewsNetwork, longLivedNetwork } = app.names;
  const problems: (string | undefined)[] = [];
  if (config.previews !== undefined) {
    const { pr, slug } = config.previews;
    const caps = [
      ...(pr === undefined ? [] : [`pr.cap ${pr.cap}`]),
      ...(slug === undefined ? [] : [`slug.cap ${slug.cap}`]),
    ];
    const previews = (pr?.cap ?? 0) + (slug?.cap ?? 0);
    problems.push(
      tooSmall(
        previewsNetwork,
        subnets.previews,
        previews * joining.previews,
        `its Previews (${caps.join(" + ")}, ${each(joining.previews)})`,
      ),
    );
  }
  if (config.longLived !== undefined) {
    const environments = config.longLived.environments.length;
    problems.push(
      tooSmall(
        longLivedNetwork,
        subnets.longLived,
        environments * joining.longLived,
        `its installations (${environments} ${environments === 1 ? "environment" : "environments"}, ${each(joining.longLived)})`,
      ),
    );
  }
  const problem = problems.find((found) => found !== undefined);
  if (problem !== undefined) throw new AppConfigError(problem);
}

/** The services every lifecycle phase's commands run in, which the template must have. */
const phaseServices = (phases: Phases) =>
  PHASES.flatMap((phase) => phases[phase].map((command) => command.service));

/** A sample key of each Preview pool the config has. */
const previewKeys = (config: DeployConfig) => [
  ...(config.previews?.pr === undefined ? [] : [1]),
  ...(config.previews?.slug === undefined ? [] : ["sample"]),
];

/** How many services of a template join its network, in a refusal. */
const each = (services: number) =>
  `${services} ${services === 1 ? "service" : "services"} on it each`;

/** An app's latest load: the commit it was read at, its subnets then, and the app, or why it can't be deployed. */
type Loaded = { commit: string; subnets: string; result: App | AppConfigError };

const subnetsKey = ({ subnets }: EntryWithSubnets) => `${subnets.previews} ${subnets.longLived}`;

/**
 * Loads apps, each read again only when its `main` moves or its subnets
 * change, and logs a template's refusal once per commit and subnets, not
 * every loop.
 */
export function appLoader(checkRender: CheckRender = render) {
  const loaded = new Map<string, Loaded>();
  return {
    /**
     * The app as `main` has it at `found.commit`, or undefined when it can't
     * be deployed this loop: a template is refused (logged once per commit
     * and subnets), or GitHub couldn't be read (logged every time, and tried
     * again next loop).
     */
    async load(
      entry: EntryWithSubnets,
      found: ConfigAt,
      source: AppSource,
    ): Promise<App | undefined> {
      const { commit } = found;
      const previous = loaded.get(entry.name);
      if (previous?.commit === commit && previous.subnets === subnetsKey(entry)) {
        if (previous.result instanceof AppConfigError) return undefined;
        // The repo may have been renamed or transferred since, its commit
        // and subnets the same: the App carries its full name now, which
        // its PRs' head repo is checked against.
        const current: App = { ...previous.result, ...entry };
        previous.result = current;
        return current;
      }
      let result: App | AppConfigError;
      try {
        result = await loadAt(entry, found, source, checkRender);
      } catch (error) {
        if (!(error instanceof AppConfigError)) {
          // GitHub or Docker failed, not the config: tried again next loop.
          console.error(
            `${entry.name}: couldn't read its templates at main ${shortSha(commit)}, so its deploys wait: ${errorText(error)}`,
          );
          return undefined;
        }
        result = error;
      }
      loaded.set(entry.name, { commit, subnets: subnetsKey(entry), result });
      if (result instanceof AppConfigError) {
        console.error(
          `${entry.name}: the deploy config at main ${shortSha(commit)} is refused, so nothing of ${entry.repo} is deployed until main fixes it: ${result.message}`,
        );
        return undefined;
      }
      console.log(
        `${entry.name}: deploying ${entry.repo} by its config at main ${shortSha(commit)}`,
      );
      const problem = lockProblem(result);
      if (problem !== undefined) {
        console.error(`${entry.name}: ${problem}: run the secrets workflow`);
      }
      return result;
    },
  };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
