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

/** GHCR with every image, recording each token request's Authorization header. */
const recording = () => {
  const sent: (string | null)[] = [];
  const fetchFn = (url: string, init: RequestInit) => {
    if (url.includes("/token?")) {
      sent.push(new Headers(init.headers).get("authorization"));
      return Promise.resolve(new Response(JSON.stringify({ token: "t" })));
    }
    const service = /banki-(\w+)\//.exec(url)?.[1] ?? "";
    return Promise.resolve(
      new Response(null, {
        headers: { "docker-content-digest": service === "api" ? digests.api : digests.web },
      }),
    );
  };
  return { sent, fetchFn };
};

/** The message a promise rejects with. */
const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "resolved";
};

/** GHCR refusing a read: at the token endpoint (401) or the manifest (403). */
const refusing = (at: "token" | "manifest") => (url: string) =>
  Promise.resolve(
    url.includes("/token?")
      ? at === "token"
        ? new Response("{}", { status: 401 })
        : new Response(JSON.stringify({ token: "t" }))
      : new Response(null, { status: 403 }),
  );

describe("the GHCR token", () => {
  test("is sent as Basic auth on every token request, with any user name", async () => {
    const { sent, fetchFn } = recording();

    expect(await resolveDigests(APP.images, 5, SHA, fetchFn, "ghp_secret")).toEqual(digests);

    const expected = `Basic ${Buffer.from("dockolin:ghp_secret").toString("base64")}`;
    expect(sent).toEqual([expected, expected]);
  });

  test("without one, the token requests are anonymous", async () => {
    const { sent, fetchFn } = recording();

    await resolveDigests(APP.images, 5, SHA, fetchFn, undefined);

    expect(sent).toEqual([null, null]);
  });

  test("a private package read anonymously says to set one", async () => {
    expect(
      await rejection(resolveDigests(APP.images, 5, SHA, refusing("token"), undefined)),
    ).toEndWith(
      "HTTP 401. Is the package public? For a private one, set ghcr-token with bootstrap",
    );
  });

  test("a token GHCR doesn't take says to check it", async () => {
    expect(
      await rejection(resolveDigests(APP.images, 5, SHA, refusing("token"), "ghp_bad")),
    ).toEndWith("HTTP 401. Is ghcr-token a valid personal access token (classic)?");
  });

  test("a refusal with one says to check its scope and access, never showing it", async () => {
    const message = await rejection(
      resolveDigests(APP.images, 5, SHA, refusing("manifest"), "ghp_secret"),
    );

    expect(message).toContain("HTTP 403. Can ghcr-token read the package?");
    expect(message).not.toContain("ghp_secret");
  });
});
