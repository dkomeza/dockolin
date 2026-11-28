import { describe, expect, test } from "bun:test";
import { imageTag, names } from "./naming";

// A Preview's key is its PR number or its Slug; every name is built from it
// and the app's name and domain, and parsed back, so a PR Preview's names
// and a Slug Preview's never meet, nor one app's and another's. App banki's
// are the ones its own agent used before the move, so its running
// containers carry on.

const banki = names({ name: "banki", domain: "banki.dkomeza.com", reserved: ["runner"] });
const pop = names({ name: "pop", domain: "pop.example.com" });

const GOOD_SLUGS = ["ab", "blue", "a1", "proto-blue-2", "x-y-z", "a".repeat(40), "pr5"];

const BAD_SLUGS = [
  "",
  "a",
  "a".repeat(41),
  "Blue",
  "1blue",
  "-blue",
  "blue-",
  "a--b",
  "blue_green",
  "blue.green",
  "blue green",
  "pr-5",
  "pr-blue",
  "www",
  "api",
  "app",
  "admin",
  "auth",
  "mail",
  "status",
  "preview",
  "previews",
  "edge",
  "prod",
  "production",
  "staging",
  // The app's own name, and the config's `reserved`.
  "banki",
  "runner",
];

describe("a Slug", () => {
  for (const slug of GOOD_SLUGS) {
    test(`may be ${JSON.stringify(slug)}`, () => {
      expect(banki.isSlug(slug)).toBe(true);
    });
  }

  for (const slug of BAD_SLUGS) {
    test(`may not be ${JSON.stringify(slug)}`, () => {
      expect(banki.isSlug(slug)).toBe(false);
    });
  }

  test("may be another app's name or reserved word, only not its own app's", () => {
    expect(pop.isSlug("banki")).toBe(true);
    expect(pop.isSlug("runner")).toBe(true);
    expect(pop.isSlug("pop")).toBe(false);
  });
});

describe("a Slug Preview's names", () => {
  test("are <app>-slug-<slug> in Docker and Pangolin, at <slug>.<domain>", () => {
    expect(banki.projectName("blue")).toBe("banki-slug-blue");
    expect(banki.containerName("blue", "web")).toBe("banki-slug-blue-web-1");
    expect(banki.previewHost("blue")).toBe("blue.banki.dkomeza.com");
    expect(banki.previewUrl("blue")).toBe("https://blue.banki.dkomeza.com");
    expect(imageTag("blue", "a".repeat(40))).toBe(`slug-blue-${"a".repeat(40)}`);
  });

  test("leave a PR Preview's as they were", () => {
    expect(banki.projectName(5)).toBe("banki-pr-5");
    expect(banki.containerName(5, "web")).toBe("banki-pr-5-web-1");
    expect(banki.previewUrl(5)).toBe("https://pr-5.banki.dkomeza.com");
    expect(imageTag(5, "a".repeat(40))).toBe(`pr-5-${"a".repeat(40)}`);
  });

  test("are parsed back from a project's name, and only from a valid Slug's", () => {
    expect(banki.slugFromProjectName("banki-slug-blue")).toBe("blue");
    for (const name of ["banki-pr-5", "banki-slug-", "banki-slug-www", "banki-slug-Blue", "x"]) {
      expect(banki.slugFromProjectName(name)).toBeUndefined();
    }
    expect(banki.prFromProjectName("banki-slug-blue")).toBeUndefined();
  });

  test("are parsed back from the exact host only", () => {
    expect(banki.slugFromHost("blue.banki.dkomeza.com")).toBe("blue");
    for (const host of [
      "pr-5.banki.dkomeza.com",
      "www.banki.dkomeza.com",
      "x.blue.banki.dkomeza.com",
      "blue.banki.dkomeza.com.evil",
      "blue.example.com",
      "banki.dkomeza.com",
      ".banki.dkomeza.com",
    ]) {
      expect(banki.slugFromHost(host)).toBeUndefined();
    }
    expect(banki.prFromHost("blue.banki.dkomeza.com")).toBeUndefined();
  });
});

describe("another app's names", () => {
  test("carry its own name and domain, so its PR 5 never clashes with banki's", () => {
    expect(pop.projectName(5)).toBe("pop-pr-5");
    expect(pop.previewHost(5)).toBe("pr-5.pop.example.com");
    expect(pop.longLivedProject("edge")).toBe("pop-edge");
    expect(pop.longLivedVolume("edge")).toBe("pop-edge-data");
    expect(pop.previewLabels.sha).toBe("pop.preview.sha");
  });

  test("never parse back as banki's, nor banki's as its", () => {
    expect(banki.prFromProjectName("pop-pr-5")).toBeUndefined();
    expect(pop.prFromProjectName("banki-pr-5")).toBeUndefined();
    expect(banki.prFromHost("pr-5.pop.example.com")).toBeUndefined();
    expect(pop.slugFromHost("blue.banki.dkomeza.com")).toBeUndefined();
  });
});

describe("banki's labels", () => {
  test("are those its own agent put on its running containers", () => {
    expect(banki.previewLabels).toMatchObject({
      pr: "banki.preview.pr",
      slug: "banki.preview.slug",
      sha: "banki.preview.sha",
      deployedAt: "banki.preview.deployed-at",
    });
    expect(banki.previewLabels.digest("api")).toBe("banki.preview.api-digest");
    expect(banki.longLivedLabels.digest("web")).toBe("banki.long-lived.web-digest");
    expect(banki.longLivedLabels.deployment).toBe("banki.long-lived.deployment");
    expect(banki.longLivedProject("production")).toBe("banki-production");
    expect(banki.longLivedVolume("edge")).toBe("banki-edge-data");
  });
});
