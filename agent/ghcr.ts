import { imageTag, type PreviewKey, shortSha } from "./naming";
import { asObject, asString, parseJson } from "./parse";
import type { ImageDigests } from "./planner";
import { basicAuth } from "./registry-auth";
import { ghcrToken as readGhcrToken } from "./config";

// The GHCR adapter: whether CI has pushed every built service's image of a
// Preview's commit, and their digests: a pull token from the registry's
// token endpoint, then a manifest HEAD, whose Docker-Content-Digest the
// Preview then pulls by. The token endpoint is asked anonymously, which
// reaches public packages, or with the operator's GHCR token, when there is
// one, which reaches private ones too (registry-auth.ts).

const REGISTRY = "https://ghcr.io";
const TIMEOUT_MS = 30_000;

// A plain image per push (provenance off), but accept whatever CI stored.
const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/**
 * Each image's digest for `pr-<N>-<sha>` or `slug-<slug>-<sha>`, by service,
 * or undefined when GHCR answered that any is missing (a 404). Any other
 * failure throws, also when one image is missing and another's lookup
 * failed: only an answer confirms an image missing. `images` are
 * `ghcr.io/<owner>/<name>`, by service. `token` is the operator's GHCR
 * token, or undefined to ask anonymously.
 */
export async function resolveDigests(
  images: Record<string, string>,
  key: PreviewKey,
  sha: string,
  fetchFn: Fetch = fetch,
  token: string | undefined = readGhcrToken(),
): Promise<ImageDigests | undefined> {
  const tag = imageTag(key, sha);
  const found = await Promise.all(
    Object.entries(images).map(
      async ([service, image]) =>
        [service, await digestOf(repositoryOf(image), tag, fetchFn, token)] as const,
    ),
  );
  const digests: ImageDigests = {};
  for (const [service, digest] of found) {
    if (digest === undefined) return undefined;
    digests[service] = digest;
  }
  return digests;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** `owner/name` of `ghcr.io/owner/name`, as the registry's API names it. */
const repositoryOf = (image: string) => image.replace(/^ghcr\.io\//, "");

async function digestOf(
  repository: string,
  tag: string,
  fetchFn: Fetch,
  ghcrToken: string | undefined,
): Promise<string | undefined> {
  const tokenRes = await fetchFn(
    `${REGISTRY}/token?service=ghcr.io&scope=repository:${repository}:pull`,
    {
      headers: ghcrToken === undefined ? {} : { Authorization: basicAuth(ghcrToken) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (tokenRes.status === 401) {
    // Anonymous: a private package. With a token: GHCR didn't take it.
    const hint =
      ghcrToken === undefined
        ? deniedHint(undefined)
        : "Is ghcr-token a valid personal access token (classic)?";
    throw new Error(`GHCR token for ${repository}: HTTP 401. ${hint}`);
  }
  if (!tokenRes.ok) throw new Error(`GHCR token for ${repository}: HTTP ${tokenRes.status}`);
  const token = asString(
    asObject(parseJson(await tokenRes.text(), "GHCR token"), "GHCR token").token,
    "GHCR token.token",
  );

  const res = await fetchFn(`${REGISTRY}/v2/${repository}/manifests/${tag}`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_TYPES },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 404) return undefined;
  if (res.status === 401 || res.status === 403) {
    throw new Error(`GHCR ${repository}:${tag}: HTTP ${res.status}. ${deniedHint(ghcrToken)}`);
  }
  if (!res.ok) throw new Error(`GHCR ${repository}:${tag}: HTTP ${res.status}`);
  const digest = res.headers.get("docker-content-digest");
  if (digest === null || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`GHCR ${repository}:${tag}: no valid Docker-Content-Digest`);
  }
  return digest;
}

/** What to check when GHCR refuses a read, with the token sent or none. */
const deniedHint = (token: string | undefined) =>
  token === undefined
    ? "Is the package public? For a private one, set ghcr-token with bootstrap"
    : "Can ghcr-token read the package? It needs read:packages, and its user access to the package";

/**
 * A build's images, as the planners take them: both digests, `missing` when
 * GHCR answered that either isn't there, or `failed` when it couldn't be
 * asked. Only the slug pool tells the last two apart, since only it times a
 * missing build out. One Preview's lookup failing leaves only that Preview
 * waiting, not every other.
 */
export async function lookUp(
  app: { images: Record<string, string>; projectName: (key: PreviewKey) => string },
  key: PreviewKey,
  sha: string,
  resolve: typeof resolveDigests = resolveDigests,
): Promise<{ digests: ImageDigests } | "missing" | "failed"> {
  try {
    const digests = await resolve(app.images, key, sha);
    return digests === undefined ? "missing" : { digests };
  } catch (error) {
    console.error(
      `${app.projectName(key)}: couldn't look up the images of ${shortSha(sha)}, so they count as not ready: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "failed";
  }
}
