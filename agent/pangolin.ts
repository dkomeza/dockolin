import type { Names, PreviewKey } from "./naming";
import { asArray, asNumber, asObject, asOptionalString, asString, parseJson } from "./parse";
import { ownedResources, type PangolinResource } from "./planner";
import { ownedSlugResources } from "./slug-planner";

// The Pangolin adapter, on the Integration API (`/v1`, Community edition),
// with the org API key: each app's two sites (sites.ts) and its Previews' and
// long-lived installations' resources, and their deletion when the app is
// torn down (teardown.ts). Every response is wrapped as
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
 * What a resource needs of its app: its names, the service and port it
 * routes to with the path of its health check, if any, and the numeric ID of
 * the one site of the app's it is made on: its Previews site for a
 * Preview's (BAN-113), its long-lived site for an installation's (BAN-121).
 */
export type RoutedApp = {
  names: Names;
  route: { service: string; port: number; health?: string | undefined };
  siteId: number;
};

/** How often Newt asks for the health path, healthy or not, and how long it waits. */
const HEALTH_INTERVAL_S = 30;
const HEALTH_TIMEOUT_S = 5;

/**
 * The fields that turn on a target's health check: Newt asks for `path` on
 * the target's own container and port, over HTTP, and takes any 2xx as
 * healthy. Pangolin keeps a field left out as null, and never sends Newt a
 * check without its host, port, interval, path or method, so every one is set.
 */
const healthCheckFields = (ip: string, port: number, path: string) => ({
  hcEnabled: true,
  hcMode: "http",
  hcScheme: "http",
  hcMethod: "GET",
  hcHostname: ip,
  hcPort: port,
  hcPath: path,
  hcInterval: HEALTH_INTERVAL_S,
  hcUnhealthyInterval: HEALTH_INTERVAL_S,
  hcTimeout: HEALTH_TIMEOUT_S,
});

/** Where a resource of the agent's routes: a container and port on a site, and its health check path, if any. */
export type RoutedTarget = { siteId: number; ip: string; port: number; health: string | undefined };

/**
 * The target the agent makes for `target`: HTTP to its container and port,
 * with its health check when `health` is set. `method` is always set:
 * without it, Newt silently drops the target. Without `health`, a new
 * target's body has no health check field at all, so an older Pangolin
 * isn't sent fields it would refuse; an updated one's has `hcEnabled: false`,
 * since an update that leaves it out turns the check off anyway.
 */
export function targetBody(target: RoutedTarget, update = false): Record<string, unknown> {
  const { siteId, ip, port, health } = target;
  return {
    siteId,
    ip,
    port,
    method: "http",
    ...(health !== undefined
      ? healthCheckFields(ip, port, health)
      : update
        ? { hcEnabled: false }
        : {}),
  };
}

/** A resource's target, as Pangolin lists it: its ID and site, and every field it lists. */
export type ListedTarget = { targetId: number; siteId: number; fields: Record<string, unknown> };

/**
 * Whether `listed` routes elsewhere than `target`, or checks its health
 * otherwise: some field of the target's body differs from what Pangolin
 * lists. A check that is off may be listed as false, null or not at all.
 */
export function isStale(listed: ListedTarget, target: RoutedTarget): boolean {
  return Object.entries(targetBody(target, true)).some(([key, wanted]) => {
    const value = listed.fields[key];
    return wanted === false ? value !== false && value != null : value !== wanted;
  });
}

/** A site of the org, as {@link pangolin}'s `site` finds it by its niceId. */
export type Site = {
  siteId: number;
  niceId: string;
  /** `newt` for every site the agent makes. */
  type: string;
  /** Its Newt's ID, which Pangolin keeps; its secret is kept hashed, so never read back. */
  newtId: string | undefined;
};

/** A Newt site just made, with the only copy of its Newt's secret Pangolin ever gives out. */
export type CreatedSite = { siteId: number; newtId: string; secret: string };

/** One long-lived installation, as its resource needs it: its environment's name and host. */
export type LongLivedHost = { name: string; host: string };

/**
 * The org's Pangolin adapter. Each app's sites are found by their niceIds
 * with `site`, and made with `createSite` (sites.ts), and each app's domain
 * is looked up when it is first needed. `fetchFn` is a fake in tests.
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

  /** The org's site `niceId`, or undefined when the org has none such. */
  async function site(niceId: string): Promise<Site | undefined> {
    let data: unknown;
    try {
      data = await call("GET", `${org}/site/${encodeURIComponent(niceId)}`);
    } catch (error) {
      if (error instanceof PangolinError && error.status === 404) return undefined;
      throw error;
    }
    const found = asObject(data, "site");
    return {
      siteId: asNumber(found.siteId, "site.siteId"),
      niceId: asString(found.niceId, "site.niceId"),
      type: asString(found.type, "site.type"),
      newtId: asOptionalString(found.newtId, "site.newtId"),
    };
  }

  /**
   * Makes the Newt site `niceId`, named the same. Pangolin makes up its
   * Newt's ID and secret, and this is the only answer that ever holds the
   * secret.
   */
  async function createSite(niceId: string): Promise<CreatedSite> {
    // A strict object in Pangolin: nothing more than these.
    const created = asObject(
      await call("PUT", `${org}/site`, { name: niceId, niceId, type: "newt" }),
      "site",
    );
    return {
      siteId: asNumber(created.siteId, "site.siteId"),
      newtId: asString(created.newtId, "site.newtId"),
      secret: asString(created.secret, "site.secret"),
    };
  }

  /**
   * Gives the site's Newt `secret`, which the caller chooses, keeping its
   * Newt ID. A Newt still connected with the old one is disconnected.
   */
  async function reKeySite(siteId: number, secret: string): Promise<void> {
    await call("POST", `/re-key/${siteId}/regenerate-site-secret`, {
      type: "newt",
      secret,
      disconnect: true,
    });
  }

  /**
   * Deletes the site `siteId` (BAN-119), already gone counting as deleted.
   * Its resources aren't deleted with it: `deleteResources=true` is refused
   * to an API key, so the caller deletes its own first.
   */
  async function deleteSite(siteId: number): Promise<void> {
    try {
      await call("DELETE", `/site/${siteId}`);
    } catch (error) {
      if (error instanceof PangolinError && error.status === 404) return;
      throw error;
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

  /**
   * Makes an HTTP resource at `subdomain` of the app's domain (its apex when
   * undefined), with SSO off (the app's own sign-in is the only gate),
   * targeting `ip:port` on `siteId`, with a health check of `health` there
   * when it is set. A half-made resource is deleted again.
   */
  async function createRouted(
    resource: RoutedTarget & {
      name: string;
      domain: string;
      host: string;
      subdomain: string | undefined;
    },
  ): Promise<void> {
    const domain = await domainId(resource.domain);
    if (domain === undefined) {
      throw new Error(`Pangolin org "${options.orgId}" has no domain ${resource.domain}`);
    }
    let resourceId: number;
    try {
      const created = asObject(
        await call("PUT", `${org}/public-resource`, {
          name: resource.name,
          mode: "http",
          domainId: domain,
          // Without a subdomain, Pangolin puts it at the domain itself.
          ...(resource.subdomain === undefined ? {} : { subdomain: resource.subdomain }),
        }),
        "resource",
      );
      resourceId = asNumber(created.resourceId, "resource.resourceId");
    } catch (error) {
      if (error instanceof PangolinError && error.status === 409) {
        throw new PangolinError(
          `${resource.host} is taken by a Pangolin resource the agent doesn't own`,
          409,
          { cause: error },
        );
      }
      throw error;
    }
    try {
      // Every new resource starts with SSO on.
      await call("POST", `/public-resource/${resourceId}`, { sso: false });
      await call("PUT", `/public-resource/${resourceId}/target`, targetBody(resource));
    } catch (error) {
      await deleteResource(resourceId).catch(() => undefined);
      throw error;
    }
  }

  return {
    site,
    createSite,
    reKeySite,
    deleteSite,

    domainId,

    /** Every resource of the org; the planners decide which it owns. */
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
      const all = await resources();
      const owned =
        typeof key === "number"
          ? ownedResources(all, siteId, names).filter((resource) => resource.pr === key)
          : ownedSlugResources(all, siteId, names).filter((resource) => resource.slug === key);
      if (owned.some((resource) => !resource.orphan)) return;
      for (const orphan of owned) await deleteResource(orphan.resourceId);
      await createRouted({
        name: names.projectName(key),
        domain: names.domain,
        host: names.previewHost(key),
        subdomain: names.previewSubdomain(key),
        siteId,
        ip: names.containerName(key, route.service),
        port: route.port,
        health: route.health,
      });
    },

    /**
     * Creates a long-lived installation's resource, after deleting the
     * `orphans` an earlier, cut-short create left at its host: HTTP at its
     * host, such as `edge.<domain>` or the domain itself, to its routed
     * service's container, such as `<app>-edge-web-1:8080`, on the app's own
     * long-lived site (`app.siteId`), with SSO off. Whether one is needed is
     * long-lived-planner.ts's {@link longLivedResourceAt}'s to say.
     */
    async createLongLived(
      app: RoutedApp,
      environment: LongLivedHost,
      orphans: number[],
    ): Promise<void> {
      const { names, route, siteId } = app;
      for (const orphan of orphans) await deleteResource(orphan);
      const { host } = environment;
      await createRouted({
        name: names.longLivedProject(environment.name),
        domain: names.domain,
        host,
        subdomain: host === names.domain ? undefined : host.slice(0, -names.domain.length - 1),
        siteId,
        ip: names.longLivedContainer(environment.name, route.service),
        port: route.port,
        health: route.health,
      });
    },

    deleteResource,

    /** The targets of resource `resourceId`. */
    async targets(resourceId: number): Promise<ListedTarget[]> {
      const data = asObject(await call("GET", `/public-resource/${resourceId}/targets`), "targets");
      return asArray(data.targets, "targets.targets").map((value) => {
        const target = asObject(value, "target");
        return {
          targetId: asNumber(target.targetId, "target.targetId"),
          siteId: asNumber(target.siteId, "target.siteId"),
          fields: target,
        };
      });
    },

    /** Sets target `targetId` to route to `target`, health check and all. */
    async updateTarget(targetId: number, target: RoutedTarget): Promise<void> {
      await call("POST", `/target/${targetId}`, targetBody(target, true));
    },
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
