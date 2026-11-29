import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "./app";
import { type AppEntry, DEPLOY_CONFIG_PATH, parseDeployConfig } from "./app-config";
import { names } from "./naming";
import { checkTemplateSource } from "./template";

// For tests only: banki's App, from the worked example in
// docs/examples/banki/, as the agent loads it from banki's main. Built
// synchronously, without rendering the templates: load.test.ts and the
// template tests render them.

/** The worked example's directory: an app repo's root. */
export const EXAMPLE_REPO = join(import.meta.dir, "..", "docs", "examples", "banki");

/** A file of the worked example, by its path in the app repo. */
export const exampleFile = (path: string) => readFileSync(join(EXAMPLE_REPO, path), "utf8");

export const EXAMPLE_COMMIT = "c".repeat(40);

/**
 * banki's line in the server's list of apps: the subnets its own agent's
 * networks had, so its Newts keep their addresses.
 */
export const BANKI_ENTRY: AppEntry = {
  name: "banki",
  repo: "dkomeza/banki",
  previewsSite: "banki-previews",
  subnets: { previews: "172.31.255.0/24", longLived: "172.31.254.0/24" },
  secretsDir: "/run/secrets/app-secrets/banki",
};

/** banki's App, from the worked example, with `overrides` on top. */
export function exampleApp(overrides: Partial<App> = {}): App {
  const config = parseDeployConfig(exampleFile(DEPLOY_CONFIG_PATH));
  const built = Object.keys(config.services);
  const previews = config.previews;
  const longLived = config.longLived;
  return {
    ...BANKI_ENTRY,
    commit: EXAMPLE_COMMIT,
    config,
    names: names({
      name: "banki",
      domain: config.domain,
      reserved: [...(previews?.slug?.reserved ?? []), "edge"],
    }),
    previewTemplate:
      previews === undefined
        ? undefined
        : checkTemplateSource(
            exampleFile(previews.template),
            previews.template,
            "preview",
            built,
            ["web", "api"],
            ["banki-previews"],
          ),
    longLivedTemplate:
      longLived === undefined
        ? undefined
        : checkTemplateSource(
            exampleFile(longLived.template),
            longLived.template,
            "long-lived",
            built,
            ["web", "api"],
            ["banki-long-lived"],
          ),
    ...overrides,
  };
}

/** banki's names, as every planner test uses them. */
export const BANKI_NAMES = exampleApp().names;
