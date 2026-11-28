import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "./app";
import { DEPLOY_CONFIG_PATH, parseDeployConfig } from "./app-config";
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

/** The external networks banki's line in the server's list of apps lets its templates join. */
const NETWORKS = ["banki-previews", "banki-long-lived"];

/** banki's App, from the worked example, with `overrides` on top. */
export function exampleApp(overrides: Partial<App> = {}): App {
  const config = parseDeployConfig(exampleFile(DEPLOY_CONFIG_PATH));
  const built = Object.keys(config.services);
  const previews = config.previews;
  const longLived = config.longLived;
  return {
    name: "banki",
    repo: "dkomeza/banki",
    secretsDir: "/run/secrets/apps/banki",
    networks: NETWORKS,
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
            NETWORKS,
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
            NETWORKS,
          ),
    ...overrides,
  };
}

/** banki's names, as every planner test uses them. */
export const BANKI_NAMES = exampleApp().names;
