import type { Names, PreviewKey } from "./naming";
import { asArray, asNumber, asObject, asString, parseJson } from "./parse";
import { ownedResources, type PangolinResource } from "./planner";
import { ownedSlugResources } from "./slug-planner";

// The Pangolin adapter, on the Integration API (`/v1`, Community edition),
// with the org API key. Every response is wrapped as
// `{ data, success, error, message, status }`.

const TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;
// A guard against a server that never stops paging.
const MAX_PAGES = 50;

export class PangolinError extends Error {
  override name = "PangolinError";
  constructor(
    message: string,
    /** The HTTP status Pangolin answered with. */
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export type Pangolin = Awaited<ReturnType<typeof pangolin>>;

/**
 * What a Preview's resource needs of its app: its names, the service and
 * port it routes to, and its own Previews site's numeric ID, the only site
 * its resources are made on (BAN-113).
 */
export type RoutedApp = { names: Names; route: { service: string; port: number }; siteId: number };

/**
 * The org's Pangolin adapter. Each app's Previews site is resolved from its
 * niceId with {@link findSite}, and each app's domain when it is first needed.
 * `fetchFn` is a fake in tests.
 */
export function pangolin(
  options: { apiUrl: string; apiKey: string; orgId: string },
  fetchFn: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  // The Integration API's URL, with or without its /v1.
  const trimmed = options.apiUrl.replace(/\/+$/, "");
  const base = trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
  const org = `/org/${encodeURIComponent(options.orgId)}`;

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetchFn(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new PangolinError(
        `Pangolin ${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`,
        res.status,
      );
    }
    const wrapped = asObject(parseJson(text, `Pangolin ${path}`), `Pangolin ${path}`);
    if (wrapped.success === false) {
      throw new PangolinError(`Pangolin ${method} ${path}: ${String(wrapped.message)}`, res.status);
    }
    return wrapped.data;
  }

  /** The numeric ID of the org's site `niceId`. Throws, naming it, when the org has none such. */
  async function findSite(niceId: string): Promise<number> {
    try {
      const site = asObject(await call("GET", `${org}/site/${encodeURIComponent(niceId)}`), "site");
      return asNumber(site.siteId, "site.siteId");
    } catch (error) {
      throw new Error(
        `Can't find the Previews site "${niceId}" in org "${options.orgId}": ${message(error)}`,
        { cause: error },
      );
    }
  }

  const domainIds = new Map<string, string>();

  /** The ID of the org's domain `baseDomain`, or undefined when the org has none such. */
  async function domainId(baseDomain: string): Promise<string | undefined> {
    const known = domainIds.get(baseDomain);
    if (known !== undefined) return known;
    const domains = asArray(
      asObject(await call("GET", `${org}/domains`), "domains").domains,
      "domains.domains",
    );
    const domain = domains
      .map((value) => asObject(value, "domain"))
      .find((value) => value.baseDomain === baseDomain);
    if (domain === undefined) return undefined;
    const id = asString(domain.domainId, "domain.domainId");
    domainIds.set(baseDomain, id);
    return id;
  }

  async function deleteResource(resourceId: number): Promise<void> {
    try {
      await call("DELETE", `/public-resource/${resourceId}`);
    } catch (error) {
      // Already gone.
      if (error instanceof PangolinError && error.status === 404) return;
      throw error;
    }
  }

  async function resources(): Promise<PangolinResource[]> {
    const found: PangolinResource[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = asObject(
        await call(
          "GET",
          // The whole org, not just the Previews site: an orphan (created, but
          // cut short before its target) is on no site at all.
          `${org}/public-resources?page=${page}&pageSize=${PAGE_SIZE}`,
        ),
        "resources",
      );
      const batch = asArray(data.resources, "resources.resources").map(parseResource);
      found.push(...batch);
      const pagination = asObject(data.pagination, "resources.pagination");
      const total = asNumber(pagination.total, "pagination.total");
      const pageSize = asNumber(pagination.pageSize, "pagination.pageSize");
      if (batch.length === 0 || page * pageSize >= total) break;
    }
    return found;
  }

  return {
    siteId: findSite,

    domainId,

    /** Every resource of the org; the planner decides which it owns. */
    resources,

    /**
     * Creates the Preview's resource unless an owned one exists: HTTP to its
     * routed service's container, such as `<app>-pr-<N>-web-1:8080`, on the
     * app's own Previews site, whose Newt alone is on the app's Previews
     * network, with SSO off (the app's own sign-in is the only gate). A
     * half-made resource is deleted again, and so is an orphan an earlier,
     * cut-short create left holding the host. Only the key's own pool's
     * resources count as owned.
     */
    async createOrKeep(app: RoutedApp, key: PreviewKey): Promise<void> {
      const { names, route, siteId } = app;
      const host = names.previewHost(key);
      const all = await resources();
      const owned =
        typeof key === "number"
          ? ownedResources(all, siteId, names).filter((resource) => resource.pr === key)
          : ownedSlugResources(all, siteId, names).filter((resource) => resource.slug === key);
      if (owned.some((resource) => !resource.orphan)) return;
      for (const orphan of owned) await deleteResource(orphan.resourceId);

      const domain = await domainId(names.domain);
      if (domain === undefined) {
        throw new Error(`Pangolin org "${options.orgId}" has no domain ${names.domain}`);
      }
      let resourceId: number;
      try {
        const created = asObject(
          await call("PUT", `${org}/public-resource`, {
            name: names.projectName(key),
            mode: "http",
            domainId: domain,
            subdomain: names.previewSubdomain(key),
          }),
          "resource",
        );
        resourceId = asNumber(created.resourceId, "resource.resourceId");
      } catch (error) {
        if (error instanceof PangolinError && error.status === 409) {
          throw new PangolinError(
            `${host} is taken by a Pangolin resource the agent doesn't own`,
            409,
            { cause: error },
          );
        }
        throw error;
      }
      try {
        // Every new resource starts with SSO on.
        await call("POST", `/public-resource/${resourceId}`, { sso: false });
        // Without `method`, Newt silently drops the target.
        await call("PUT", `/public-resource/${resourceId}/target`, {
          siteId,
          ip: names.containerName(key, route.service),
          port: route.port,
          method: "http",
        });
      } catch (error) {
        await deleteResource(resourceId).catch(() => undefined);
        throw error;
      }
    },

    deleteResource,
  };
}

const listOf = (list: unknown, at: string): unknown[] =>
  list === undefined || list === null ? [] : asArray(list, at);

/** The `siteId`s in a resource's `sites` or `targets`. */
const siteIdsOf = (list: unknown, at: string): number[] =>
  listOf(list, at).flatMap((item) => {
    const siteId = asObject(item, at).siteId;
    return typeof siteId === "number" ? [siteId] : [];
  });

function parseResource(value: unknown): PangolinResource {
  const resource = asObject(value, "resource");
  return {
    resourceId: asNumber(resource.resourceId, "resource.resourceId"),
    fullDomain: typeof resource.fullDomain === "string" ? resource.fullDomain : "",
    name: typeof resource.name === "string" ? resource.name : "",
    // `sites` lists the sites of its targets, so either list says it has one.
    hasTargets:
      listOf(resource.targets, "resource.targets").length > 0 ||
      listOf(resource.sites, "resource.sites").length > 0,
    siteIds: [
      ...new Set([
        ...siteIdsOf(resource.sites, "resource.sites"),
        ...siteIdsOf(resource.targets, "resource.targets"),
      ]),
    ],
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
