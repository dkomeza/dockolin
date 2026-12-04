import type { App } from "./app";
import {
  AppConfigError,
  type AppEntry,
  DEPLOY_CONFIG_PATH,
  type DeployConfig,
  parseDeployConfig,
  PHASES,
  type Phases,
} from "./app-config";
import { noDigests, previewInjection, previewVariables } from "./docker";
import { longLivedInjection, longLivedVariables } from "./long-lived-docker";
import { names, shortSha } from "./naming";
import {
  checkTemplateSource,
  type Injection,
  postgresServiceMount,
  render,
  type Template,
  type TemplateKind,
} from "./template";

// Reads one app's deploy config and templates from its `main` (BAN-109).
// Every loop asks GitHub where `main` is, then reads the config and both
// templates at that one commit, so a loop never mixes two versions. They are
// read again only when `main` moves: an app's result, good or not, is kept
// for its commit.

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

/**
 * The app at `commit`: its config and templates, read and checked. Throws an
 * {@link AppConfigError} saying what is wrong when any of them is missing or
 * refused.
 */
export async function loadAt(
  entry: AppEntry,
  commit: string,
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
  const config = parseDeployConfig(await read(DEPLOY_CONFIG_PATH));
  const built = Object.keys(config.services);
  const longLivedHosts = (config.longLived?.environments ?? [])
    .map((environment) => environment.host)
    .filter((host) => host !== config.domain)
    .map((host) => host.slice(0, -config.domain.length - 1));
  const app: App = {
    ...entry,
    commit,
    config,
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
  // app now rather than failing its first deploy.
  const digests = noDigests(app);
  for (const key of previewKeys(config)) {
    const target = { app, key, sha: SAMPLE_SHA, deployedAt: SAMPLE_DATE, digests };
    if (app.previewTemplate !== undefined) {
      await checkRender(
        app.previewTemplate,
        app.names.projectName(key),
        previewVariables(target),
        previewInjection(target),
      );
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
    }
  }
  return app;
}

/** The services every lifecycle phase's commands run in, which the template must have. */
const phaseServices = (phases: Phases) =>
  PHASES.flatMap((phase) => phases[phase].map((command) => command.service));

/** A sample key of each Preview pool the config has. */
const previewKeys = (config: DeployConfig) => [
  ...(config.previews?.pr === undefined ? [] : [1]),
  ...(config.previews?.slug === undefined ? [] : ["sample"]),
];

/** An app's latest load: the commit it was read at, and the app, or why it can't be deployed. */
type Loaded = { commit: string; result: App | AppConfigError };

/**
 * Loads apps, each read again only when its `main` moves, and logs a
 * config's error once per commit, not every loop.
 */
export function appLoader(checkRender: CheckRender = render) {
  const loaded = new Map<string, Loaded>();
  return {
    /**
     * The app as `main` has it now, or undefined when it can't be deployed
     * this loop: its config is refused (logged once per commit), or GitHub
     * couldn't be read (logged every time, and tried again next loop).
     */
    async load(entry: AppEntry, source: AppSource): Promise<App | undefined> {
      let commit: string;
      try {
        commit = await source.mainCommit();
      } catch (error) {
        console.error(
          `${entry.name}: couldn't read ${entry.repo}'s main, so its deploys wait: ${errorText(error)}`,
        );
        return undefined;
      }
      const previous = loaded.get(entry.name);
      if (previous?.commit === commit) {
        return previous.result instanceof AppConfigError ? undefined : previous.result;
      }
      let result: App | AppConfigError;
      try {
        result = await loadAt(entry, commit, source, checkRender);
      } catch (error) {
        if (!(error instanceof AppConfigError)) {
          // GitHub or Docker failed, not the config: tried again next loop.
          console.error(
            `${entry.name}: couldn't read its deploy config at main ${shortSha(commit)}, so its deploys wait: ${errorText(error)}`,
          );
          return undefined;
        }
        result = error;
      }
      loaded.set(entry.name, { commit, result });
      if (result instanceof AppConfigError) {
        console.error(
          `${entry.name}: the deploy config at main ${shortSha(commit)} is refused, so nothing of ${entry.repo} is deployed until main fixes it: ${result.message}`,
        );
        return undefined;
      }
      console.log(
        `${entry.name}: deploying ${entry.repo} by its config at main ${shortSha(commit)}`,
      );
      return result;
    },
  };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
