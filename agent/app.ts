import type { AppEntry, DeployConfig, Resources } from "./app-config";
import type { Names } from "./naming";
import type { PreviewKey } from "./naming";
import type { Subnets } from "./subnets";
import type { Template } from "./template";

// One app as a loop deploys it (BAN-109): its line in the server's list of
// apps, its networks' subnets, and its deploy config and templates as `main`
// had them at `commit`.

/** An app's line in the server's list, with its networks' subnets as the agent found or picked them (BAN-120). */
export type EntryWithSubnets = AppEntry & { subnets: Subnets };

export type App = EntryWithSubnets & {
  /** The `main` commit its config and templates were read at. */
  commit: string;
  config: DeployConfig;
  names: Names;
  /** Set when the config has `previews`. */
  previewTemplate: Template | undefined;
  /** Set when the config has `longLived`. */
  longLivedTemplate: Template | undefined;
};

/** Each built service's image, `ghcr.io/<owner>/<name>`, by service. */
export const imagesOf = (app: Pick<App, "config">): Record<string, string> =>
  Object.fromEntries(
    Object.entries(app.config.services).map(([service, { image }]) => [service, image]),
  );

/** The built services, which CI pushes an image of for each build. */
export const builtServices = (app: Pick<App, "config">): string[] =>
  Object.keys(app.config.services);

/** The memory and CPU limits of a key's pool. */
export const previewResources = (app: Pick<App, "config">, key: PreviewKey): Resources =>
  (typeof key === "number" ? app.config.previews?.pr : app.config.previews?.slug)?.resources ?? {};

/** A file of the app's secrets directory, as config.ts reads the agent's own. */
export type ReadSecret = (name: string) => string;
