import { describe, expect, test } from "bun:test";
import {
  ageIdentity,
  agentRepo,
  ConfigError,
  DEFAULT_AGENT_REPO,
  ghcrToken,
  gitHubAppId,
  newtEndpoint,
} from "./config";
import { TEST_IDENTITY } from "./test-secrets";

// The agent's own settings come from agent.env and its secret files, which
// bootstrap writes: a wrong value stops the agent on start, or fails the
// step that reads it, instead of being guessed at. The limits moved to each
// app's deploy config (app-config.test.ts), and each app's secrets to its
// secrets lock (secrets-lock.test.ts).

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

describe("the agent repo", () => {
  test("is read from the environment, without surrounding whitespace", () => {
    expect(agentRepo({ DOCKOLIN_REPO: " you/dockolin " })).toBe("you/dockolin");
  });

  for (const value of [undefined, "", " "]) {
    test(`is upstream dockolin when unset: ${JSON.stringify(value)}`, () => {
      expect(agentRepo({ DOCKOLIN_REPO: value })).toBe(DEFAULT_AGENT_REPO);
    });
  }

  for (const value of [
    "dockolin",
    "https://github.com/you/dockolin",
    "you/dockolin.git",
    "a/b/c",
    "you/$X",
  ]) {
    test(`refuses ${JSON.stringify(value)}, which isn't owner/name`, () => {
      expect(() => agentRepo({ DOCKOLIN_REPO: value })).toThrow(ConfigError);
    });
  }
});

describe("the server's age identity", () => {
  test("is read from its secret file, as bootstrap writes it", () => {
    expect(ageIdentity(() => TEST_IDENTITY)).toBe(TEST_IDENTITY);
  });

  for (const value of ["age1abc", "AGE-SECRET-KEY-PQ-1ABC", "key"]) {
    test(`refuses ${JSON.stringify(value)}, which isn't an X25519 identity`, () => {
      expect(() => ageIdentity(() => value)).toThrow(
        "age-key isn't an age identity, AGE-SECRET-KEY-1…. Run bootstrap.",
      );
    });
  }
});

/** A reader of the agent's secrets that has `content` in ghcr-token. */
const reading = (content: string) => (name: string) => {
  expect(name).toBe("ghcr-token");
  return content;
};

describe("the GHCR token", () => {
  test("is the file's token, read without surrounding whitespace", () => {
    expect(ghcrToken(reading("ghp_abc123"))).toBe("ghp_abc123");
  });

  test("is undefined when the file is empty: GHCR is then read anonymously", () => {
    expect(ghcrToken(reading(""))).toBeUndefined();
  });

  test("refuses a value with a space inside, without showing it", () => {
    expect(() => ghcrToken(reading("ghp_abc def"))).toThrow(ConfigError);
    expect(() => ghcrToken(reading("ghp_abc def"))).not.toThrow("ghp_abc");
  });
});
