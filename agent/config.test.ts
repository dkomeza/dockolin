import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appsFrom as readAppsFrom,
  ConfigError,
  gitHubAppId,
  newtEndpoint,
  readAppSecret,
} from "./config";

// The agent's own settings come from agent.env, which a person edits by
// hand, and each app's secrets from its secrets directory: a wrong value
// stops the agent on start, or fails the step that reads it, instead of
// being guessed at. The limits moved to each app's deploy config
// (app-config.test.ts).

describe("the GitHub App ID", () => {
  test("is read from the environment, without surrounding whitespace", () => {
    expect(gitHubAppId({ GITHUB_APP_ID: " 12345 " })).toBe("12345");
  });

  for (const value of [undefined, "", " "]) {
    test(`is required: refuses ${JSON.stringify(value)}`, () => {
      expect(() => gitHubAppId({ GITHUB_APP_ID: value })).toThrow(/GITHUB_APP_ID is not set/);
    });
  }

  for (const value of ["my-app", "Iv23li", "12 34", "-1"]) {
    test(`refuses ${value}, which isn't a numeric ID`, () => {
      expect(() => gitHubAppId({ GITHUB_APP_ID: value })).toThrow(ConfigError);
    });
  }
});

describe("the Newts' endpoint", () => {
  test("is read from the environment, without surrounding whitespace", () => {
    expect(newtEndpoint({ NEWT_ENDPOINT: " https://pangolin.example.com " })).toBe(
      "https://pangolin.example.com",
    );
  });

  test("is required", () => {
    expect(() => newtEndpoint({})).toThrow("NEWT_ENDPOINT is not set. Run bootstrap.");
  });

  for (const value of ["pangolin.example.com", "https://a b", "https://$HOST", "ftp://x"]) {
    test(`refuses ${JSON.stringify(value)}, which isn't a URL a Newt's env file can hold`, () => {
      expect(() => newtEndpoint({ NEWT_ENDPOINT: value })).toThrow(ConfigError);
    });
  }
});

describe("an app's secrets", () => {
  const dir = mkdtempSync(join(tmpdir(), "dockolin-app-secrets-"));
  writeFileSync(join(dir, "preview-email"), " preview@example.com \n");
  writeFileSync(join(dir, "empty"), "\n");
  const app = { name: "banki", secretsDir: dir };

  test("are read from the app's own secrets directory, without surrounding whitespace", () => {
    expect(readAppSecret(app, "preview-email")).toBe("preview@example.com");
  });

  test("refuse a missing or empty file, naming the app", () => {
    expect(() => readAppSecret(app, "nope")).toThrow(/banki's secret nope/);
    expect(() => readAppSecret(app, "empty")).toThrow(/is empty/);
  });

  test("refuse the agent's own secrets, by name or by a directory that holds them", () => {
    writeFileSync(join(dir, "github-app-key"), "key\n");
    expect(() => readAppSecret(app, "github-app-key")).toThrow("one of the agent's own secrets");
    expect(() =>
      readAppSecret({ name: "banki", secretsDir: "/run/secrets" }, "preview-email"),
    ).toThrow("one of the agent's own secrets");
  });

  for (const name of ["../github-app-key", "/run/secrets/github-app-key", "a/b", ".hidden", ""]) {
    test(`refuse ${JSON.stringify(name)}, so a deploy config reads only its app's own files`, () => {
      expect(() => readAppSecret(app, name)).toThrow(ConfigError);
    });
  }

  test("cleanup", () => {
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the list of apps", () => {
  // SECRETS_DIR is read on import, so the agent's own directory is /run/secrets here.
  test("gives each app its own secrets directory under app-secrets, which holds none of the agent's", () => {
    const apps = readAppsFrom("banki dkomeza/banki\npop dkomeza/pop");
    expect(apps.map((app) => app.secretsDir)).toEqual([
      "/run/secrets/app-secrets/banki",
      "/run/secrets/app-secrets/pop",
    ]);
  });

  test("stops the agent on a line it can't parse, saying to fix it", () => {
    expect(() => readAppsFrom("banki dkomeza/banki /run/secrets")).toThrow(ConfigError);
    expect(() => readAppsFrom("banki dkomeza/banki /run/secrets")).toThrow("Fix it");
  });
});
