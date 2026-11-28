import { describe, expect, spyOn, test } from "bun:test";
import { lookUp, resolveDigests } from "./ghcr";

// What a build's lookup tells the planners: found, confirmed missing, or
// unknown. Only an answer from GHCR confirms an image missing, so only that
// can time a Slug Preview's Deployment out.

const SHA = "a".repeat(40);
const APP = {
  images: { api: "ghcr.io/dkomeza/banki-api", web: "ghcr.io/dkomeza/banki-web" },
  projectName: (key: string | number) => `banki-slug-${key}`,
};
const digests = { api: `sha256:${"1".repeat(64)}`, web: `sha256:${"2".repeat(64)}` };

describe("looking up a build's images", () => {
  test("gives the digests when every image exists", async () => {
    expect(await lookUp(APP, "blue", SHA, () => Promise.resolve(digests))).toEqual({ digests });
  });

  test("is `missing` when GHCR answered that any isn't there", async () => {
    expect(await lookUp(APP, "blue", SHA, () => Promise.resolve(undefined))).toBe("missing");
  });

  test("is `failed`, not missing, when GHCR couldn't be asked", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      const outcome = await lookUp(APP, "blue", SHA, () => Promise.reject(new Error("HTTP 502")));

      expect(outcome).toBe("failed");
      expect(String(error.mock.calls[0]?.[0])).toContain("banki-slug-blue");
    } finally {
      error.mockRestore();
    }
  });
});

/** GHCR with the api image of every tag, and no web image. */
const webMissing = (url: string) =>
  Promise.resolve(
    url.includes("/token?")
      ? new Response(JSON.stringify({ token: "t" }))
      : url.includes("banki-web")
        ? new Response(null, { status: 404 })
        : new Response(null, { headers: { "docker-content-digest": digests.api } }),
  );

describe("resolving a build's digests", () => {
  test("asks for every built service's image, by its repository and the build's tag", async () => {
    const asked: string[] = [];
    const fetchFn = (url: string) => {
      asked.push(url);
      if (url.includes("/token?"))
        return Promise.resolve(new Response(JSON.stringify({ token: "t" })));
      const service = /banki-(\w+)\//.exec(url)?.[1] ?? "";
      return Promise.resolve(
        new Response(null, {
          headers: { "docker-content-digest": service === "api" ? digests.api : digests.web },
        }),
      );
    };

    expect(await resolveDigests(APP.images, 5, SHA, fetchFn)).toEqual(digests);
    expect(asked.filter((url) => url.includes("/manifests/")).toSorted()).toEqual([
      `https://ghcr.io/v2/dkomeza/banki-api/manifests/pr-5-${SHA}`,
      `https://ghcr.io/v2/dkomeza/banki-web/manifests/pr-5-${SHA}`,
    ]);
  });

  test("is undefined when any image is missing", async () => {
    expect(await resolveDigests(APP.images, 5, SHA, webMissing)).toBeUndefined();
  });
});
