// The names an app's Previews and long-lived installations go by, in Docker,
// GHCR, Pangolin and GitHub (BAN-109). Each one is built here from the app's
// name (its config's `name` or its repo's, installed.ts) and its domain,
// from its deploy config, and parsed back here, so the two can't drift apart. They are the
// names an app's own agent used before the move (`<app>-pr-5`,
// `<app>.preview.sha`, `<app>-edge-data`), so its running containers carry
// on under the shared one.
//
// A Preview is keyed by its pull request's number (a PR Preview) or by its
// Slug (a Slug Preview, ADR-0011). A Slug always starts with a letter, so the
// two never collide, even as strings.

/** A PR Preview's PR number, or a Slug Preview's Slug. */
export type PreviewKey = number | string;

/** The key of anything that names its Preview by `pr` or by `slug`: a project or an action. */
export const keyOf = (preview: { pr: number } | { slug: string }): PreviewKey =>
  "pr" in preview ? preview.pr : preview.slug;

/** Which pool a key's Preview is in. */
export const poolOf = (key: PreviewKey): "pr" | "slug" => (typeof key === "number" ? "pr" : "slug");

export const shortSha = (sha: string) => sha.slice(0, 7);

/**
 * The tag every image of a Preview's commit carries. PR `<N>`'s push of
 * `<sha>` is `pr-<N>-<sha>`: only PR `<N>` ever pushes it, while the shared
 * `sha-<sha>` tag can belong to another PR on the same commit, whose cleanup
 * deletes it. A Slug Preview's build is `slug-<slug>-<sha>`.
 */
export const imageTag = (key: PreviewKey, sha: string) =>
  typeof key === "number" ? `pr-${key}-${sha}` : `slug-${key}-${sha}`;

/**
 * Names no Slug may take, whatever the app: `<slug>.<domain>` shares its
 * namespace with the subdomains an app's installations may need. Each app
 * adds its own name, its long-lived installations' hosts and its config's
 * `reserved`.
 */
export const RESERVED_SLUGS: readonly string[] = [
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
];

/** The shape of a Slug: 2 to 40 lowercase letters, digits and single hyphens, from a letter to a letter or digit. */
const SLUG_SHAPE = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;

const POSITIVE_INT = "[1-9][0-9]*";

/** A Preview's subdomain under its app's domain: `pr-<N>` or the Slug. */
const previewSubdomain = (key: PreviewKey) => (typeof key === "number" ? `pr-${key}` : key);

/** The names of an app's two networks and its Newts' project, from its name alone (BAN-113). */
export const newtsNames = (app: string) => ({
  /**
   * The app's Previews network: its Previews' routed containers and its
   * Previews Newt, and nothing of any other app. Internal.
   */
  previewsNetwork: `${app}-previews`,
  /** The app's long-lived network: its installations' routed containers and its long-lived Newt. Internal. */
  longLivedNetwork: `${app}-long-lived`,
  /** The Compose project of the app's two Newts and two networks, which the agent keeps up. */
  newtsProject: `${app}-newts`,
  /** The niceId and name of the app's Previews site in Pangolin, which the agent makes (BAN-121). */
  previewsSite: `${app}-previews`,
  /** The niceId and name of the app's long-lived site in Pangolin, which the agent makes. */
  longLivedSite: `${app}-long-lived`,
});

export type Names = ReturnType<typeof names>;

/** Every name of one app's objects. */
export function names(options: {
  /** The app's name: its config's `name`, or its repo's (installed.ts). */
  name: string;
  domain: string;
  /** More names no Slug may take. */
  reserved?: Iterable<string>;
}) {
  const { name: app, domain } = options;
  const reserved = new Set([...RESERVED_SLUGS, app, ...(options.reserved ?? [])]);

  /**
   * Whether `slug` may be a Slug: the pattern, no `--`, not `pr-…` (a PR
   * Preview's host) and not reserved.
   */
  const isSlug = (slug: string) =>
    SLUG_SHAPE.test(slug) && !slug.includes("--") && !slug.startsWith("pr-") && !reserved.has(slug);

  const projectName = (key: PreviewKey) =>
    typeof key === "number" ? `${app}-pr-${key}` : `${app}-slug-${key}`;

  const previewHost = (key: PreviewKey) => `${previewSubdomain(key)}.${domain}`;

  const previewLabels = {
    pr: `${app}.preview.pr`,
    slug: `${app}.preview.slug`,
    sha: `${app}.preview.sha`,
    deployedAt: `${app}.preview.deployed-at`,
    /** `<app>.preview.<service>-digest`: the image each built service was deployed from. */
    digest: (service: string) => `${app}.preview.${service}-digest`,
  };

  const longLivedLabels = {
    environment: `${app}.long-lived.environment`,
    sha: `${app}.long-lived.sha`,
    deployedAt: `${app}.long-lived.deployed-at`,
    digest: (service: string) => `${app}.long-lived.${service}-digest`,
    /** On the data volume only: the Deployment whose first boot created it. */
    deployment: `${app}.long-lived.deployment`,
  };

  return {
    app,
    domain,
    isSlug,
    projectName,
    previewSubdomain,
    previewHost,
    previewUrl: (key: PreviewKey) => `https://${previewHost(key)}`,

    /** The PR number of a Compose project named `<app>-pr-<N>`, or undefined for any other name. */
    prFromProjectName(project: string): number | undefined {
      const match = new RegExp(`^${app}-pr-(${POSITIVE_INT})$`).exec(project);
      return match?.[1] === undefined ? undefined : Number(match[1]);
    },

    /** The Slug of a Compose project named `<app>-slug-<slug>`, or undefined for any other name. */
    slugFromProjectName(project: string): string | undefined {
      const prefix = `${app}-slug-`;
      const slug = project.startsWith(prefix) ? project.slice(prefix.length) : undefined;
      return slug !== undefined && isSlug(slug) ? slug : undefined;
    },

    /**
     * The PR number of a Preview's exact host name, `pr-<N>.<domain>`, or
     * undefined for any other: `pr-05.…`, `x.pr-5.…` and `pr-5.….evil` included.
     */
    prFromHost(host: string): number | undefined {
      const match = new RegExp(`^pr-(${POSITIVE_INT})\\.`).exec(host);
      if (match?.[1] === undefined) return undefined;
      const pr = Number(match[1]);
      return host === previewHost(pr) ? pr : undefined;
    },

    /**
     * The Slug of a Slug Preview's exact host name, `<slug>.<domain>` for a
     * valid Slug, or undefined for any other: a PR Preview's host, a reserved
     * name, `x.<slug>.…` and `<slug>.….evil` included.
     */
    slugFromHost(host: string): string | undefined {
      const suffix = `.${domain}`;
      if (!host.endsWith(suffix)) return undefined;
      const slug = host.slice(0, -suffix.length);
      return isSlug(slug) ? slug : undefined;
    },

    /** The name Compose gives a Preview's `service` container, which Newt reaches by name. */
    containerName: (key: PreviewKey, service: string) => `${projectName(key)}-${service}-1`,

    previewLabels,
    longLivedLabels,

    /** `<app>-<environment>`: a long-lived installation's project. */
    longLivedProject: (environment: string) => `${app}-${environment}`,

    /** The name Compose gives an installation's `service` container, which its long-lived Newt reaches by name. */
    longLivedContainer: (environment: string, service: string) =>
      `${app}-${environment}-${service}-1`,

    /** The installation's data volume, external to its project, so no `down` can remove it. */
    longLivedVolume: (environment: string) => `${app}-${environment}-data`,

    ...newtsNames(app),
  };
}
