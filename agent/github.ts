import { readEnoughLongLived, type LongLivedDeployment } from "./long-lived-planner";
import type { Names } from "./naming";
import {
  asArray,
  asNumber,
  asObject,
  asOptionalString,
  asString,
  isRecord,
  parseJson,
} from "./parse";
import {
  type Deployment,
  type DeploymentStatus,
  type DockerProject,
  type PullRequest,
  readEnoughDeployments,
} from "./planner";
import { readEnoughSlugDeployments, type SlugDeployment, type SlugProject } from "./slug-planner";

// The GitHub adapter, one per app repo. Every call sends an installation
// token of the agent's GitHub App for that repo (see github-app.ts): the
// anonymous limit of 60 calls an hour is less than one poll every 30 s
// needs. The token is fetched for each call, from the cache, so a long
// deploy never holds one past its hour.

const API = "https://api.github.com";
/** A backstop on paging the Deployments: 2000 of them. */
const MAX_DEPLOYMENT_PAGES = 20;
const TIMEOUT_MS = 30_000;

export type GitHub = ReturnType<typeof gitHub>;

/** A GitHub answer that wasn't a success, with its HTTP status. */
export class GitHubError extends Error {
  override name = "GitHubError";
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * `repo` is `owner/name`; `token` gives the token for each call: an
 * installation token for it. `fetchFn` is a fake in tests.
 */
export function gitHub(
  repo: string,
  token: () => Promise<string>,
  fetchFn: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const [owner = "", name = ""] = repo.split("/");

  async function call(
    method: string,
    url: string,
    body?: unknown,
    accept = "application/vnd.github+json",
  ): Promise<Response> {
    const res = await fetchFn(url.startsWith("https://") ? url : `${API}${url}`, {
      method,
      headers: {
        Authorization: `Bearer ${await token()}`,
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dockolin",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new GitHubError(
        `GitHub ${method} ${url}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`,
        res.status,
      );
    }
    return res;
  }

  const json = async (method: string, url: string, body?: unknown) => {
    const res = await call(method, url, body);
    return parseJson(await res.text(), `GitHub ${method} ${url}`);
  };

  /**
   * One environment's Deployments with their latest statuses, newest first,
   * until `enough` says so or there are none left, up to the page cap.
   * GraphQL gets them with their statuses 100 at a time; REST would need one
   * call per Deployment.
   */
  async function deploymentsOf<D>(
    environment: string,
    parse: (node: unknown) => D | undefined,
    enough: (read: D[], batch: D[]) => boolean,
  ): Promise<D[]> {
    const deployments: D[] = [];
    let after: string | null = null;
    for (let page = 1; page <= MAX_DEPLOYMENT_PAGES; page++) {
      const body = asObject(
        await json("POST", "/graphql", {
          query: DEPLOYMENTS_QUERY,
          variables: { owner, name, environment, after },
        }),
        "graphql",
      );
      if (body.errors !== undefined) {
        throw new Error(`GitHub GraphQL: ${JSON.stringify(body.errors).slice(0, 300)}`);
      }
      const connection = asObject(
        asObject(asObject(body.data, "data").repository, "repository").deployments,
        "deployments",
      );
      const batch = asArray(connection.nodes, "deployments.nodes").flatMap(
        (node) => parse(node) ?? [],
      );
      deployments.push(...batch);
      const pageInfo = asObject(connection.pageInfo, "pageInfo");
      if (pageInfo.hasNextPage !== true) return deployments;
      if (enough(deployments, batch)) return deployments;
      after = asString(pageInfo.endCursor, "pageInfo.endCursor");
    }
    console.warn(
      `Read the newest ${MAX_DEPLOYMENT_PAGES * 100} ${environment} Deployments and stopped there: older ones aren't planned for`,
    );
    return deployments;
  }

  return {
    repo,

    /** The commit `main` is at now. */
    async mainCommit(): Promise<string> {
      const ref = asObject(await json("GET", `/repos/${repo}/git/ref/heads/main`), "ref");
      const sha = asString(asObject(ref.object, "ref.object").sha, "ref.object.sha");
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`GitHub: main's commit ${sha} isn't a SHA`);
      return sha;
    },

    /**
     * A file's text at a commit, through the Contents API, or undefined when
     * the commit has no such file. Read by commit, never by branch, so one
     * loop sees one version of every file.
     */
    async fileAt(path: string, sha: string): Promise<string | undefined> {
      try {
        const res = await call(
          "GET",
          `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`,
          undefined,
          "application/vnd.github.raw+json",
        );
        return await res.text();
      } catch (error) {
        if (error instanceof GitHubError && error.status === 404) return undefined;
        throw error;
      }
    },

    /** Every open pull request, targets or not: the planner picks the targets. */
    async openPullRequests(): Promise<PullRequest[]> {
      const pulls: PullRequest[] = [];
      let url: string | undefined = `/repos/${repo}/pulls?state=open&per_page=100`;
      while (url !== undefined) {
        const res = await call("GET", url);
        const page = asArray(parseJson(await res.text(), "pulls"), "pulls");
        pulls.push(...page.map(parsePullRequest));
        url = nextPage(res.headers.get("link"));
      }
      return pulls;
    },

    /**
     * The PR Previews' Deployments, of `environment`, with their latest
     * statuses, newest first: as far back as the planner needs for these PRs
     * and Docker projects (see {@link readEnoughDeployments}), or all of
     * them, up to the page cap, when `full`.
     * GraphQL gets them with their statuses 100 at a time; REST would need one
     * call per Deployment.
     */
    previewDeployments(
      environment: string,
      pullRequests: PullRequest[],
      projects: DockerProject[],
      { full }: { full: boolean },
    ): Promise<Deployment[]> {
      return deploymentsOf(
        environment,
        (node) => parseDeployment(node),
        (read, batch) => !full && readEnoughDeployments(repo, pullRequests, projects, read, batch),
      );
    },

    /**
     * The Slug Previews' Deployments, of `environment`, with their latest
     * statuses, newest first, every one of them with its payload, good or
     * not: as far back as the slug planner needs for these Docker projects
     * (see {@link readEnoughSlugDeployments}), or all of them when `full`.
     */
    slugPreviewDeployments(
      environment: string,
      names: Names,
      projects: SlugProject[],
      { full }: { full: boolean },
    ): Promise<SlugDeployment[]> {
      return deploymentsOf(
        environment,
        (node) => parseSlugDeployment(node, environment),
        (read, batch) => !full && readEnoughSlugDeployments(names, projects, read, batch),
      );
    },

    /**
     * The long-lived installations' Deployments, of each of `environments`,
     * with their latest statuses, newest first in each, every one with its
     * payload, good or not: as far back as the long-lived planner needs (see
     * {@link readEnoughLongLived}), or all of them when `full`.
     */
    async longLivedDeployments(
      environments: string[],
      services: string[],
      { full }: { full: boolean },
    ): Promise<LongLivedDeployment[]> {
      const read = await Promise.all(
        environments.map(async (environment) =>
          (
            await deploymentsOf(
              environment,
              (node) => parseSlugDeployment(node, environment),
              (deployments, batch) => !full && readEnoughLongLived(services, deployments, batch),
            )
          ).map((deployment): LongLivedDeployment => ({ ...deployment, environment })),
        ),
      );
      return read.flat();
    },

    /** A Deployment's latest status, or undefined when it has none. */
    async latestStatus(deploymentId: number): Promise<DeploymentStatus | undefined> {
      const statuses = asArray(
        await json("GET", `/repos/${repo}/deployments/${deploymentId}/statuses?per_page=1`),
        "statuses",
      );
      if (statuses[0] === undefined) return undefined;
      const state = asString(asObject(statuses[0], "status").state, "status.state");
      return STATUSES[state.toUpperCase()] ?? "error";
    },

    /** A Deployment of `sha` for PR `pr`, in `environment`; its ID. */
    async createDeployment(environment: string, pr: number, sha: string): Promise<number> {
      const created = asObject(
        await json("POST", `/repos/${repo}/deployments`, {
          ref: sha,
          environment,
          payload: { pr },
          description: `Preview of PR #${pr}`,
          required_contexts: [],
          auto_merge: false,
          transient_environment: true,
        }),
        "deployment",
      );
      return asNumber(created.id, "deployment.id");
    },

    async setStatus(
      deploymentId: number,
      state: "queued" | "in_progress" | "success" | "failure" | "inactive",
      description: string,
      environmentUrl?: string,
    ): Promise<void> {
      await call("POST", `/repos/${repo}/deployments/${deploymentId}/statuses`, {
        state,
        // GitHub's limit.
        description: description.slice(0, 140),
        ...(environmentUrl === undefined ? {} : { environment_url: environmentUrl }),
        // Otherwise a success marks every other PR's Preview inactive, since
        // they share the environment. The agent marks a PR's older ones itself.
        auto_inactive: false,
      });
    },
  };
}

const DEPLOYMENTS_QUERY = `
query ($owner: String!, $name: String!, $environment: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    deployments(environments: [$environment], first: 100, after: $after, orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes { databaseId commitOid createdAt payload latestStatus { state description } }
    }
  }
}`;

function parsePullRequest(value: unknown): PullRequest {
  const pull = asObject(value, "pull");
  const head = asObject(pull.head, "pull.head");
  const repo = head.repo === null ? undefined : asObject(head.repo, "pull.head.repo");
  return {
    number: asNumber(pull.number, "pull.number"),
    headSha: asString(head.sha, "pull.head.sha"),
    headRepo: repo === undefined ? undefined : asString(repo.full_name, "pull.head.repo.full_name"),
    author: asString(asObject(pull.user, "pull.user").login, "pull.user.login"),
  };
}

const STATUSES: Record<string, DeploymentStatus> = {
  PENDING: "pending",
  WAITING: "pending",
  QUEUED: "queued",
  IN_PROGRESS: "in_progress",
  SUCCESS: "success",
  FAILURE: "failure",
  ERROR: "error",
  INACTIVE: "inactive",
};

/** A Deployment with a `payload.pr`, or undefined for any other: those aren't the agent's. */
function parseDeployment(value: unknown): Deployment | undefined {
  const node = asObject(value, "deployment");
  const pr = prOfPayload(node.payload);
  if (pr === undefined) return undefined;
  return { pr, ...deploymentFields(node) };
}

/**
 * Every Slug Preview's Deployment, its payload decoded and left for the slug
 * planner to check, and the same for a long-lived installation's and the
 * long-lived planner. Anyone with write access can create one, so a node
 * that doesn't parse never fails the whole read: one with an ID comes back
 * with no payload, which the planner marks invalid, and one without is
 * skipped.
 */
export function parseSlugDeployment(
  value: unknown,
  environment: string,
): SlugDeployment | undefined {
  try {
    const node = asObject(value, "deployment");
    return { payload: decodePayload(node.payload), ...deploymentFields(node) };
  } catch (error) {
    const id = isRecord(value) ? value.databaseId : undefined;
    if (typeof id !== "number" || !Number.isInteger(id)) {
      console.warn(`Skipped a ${environment} Deployment that doesn't parse: ${String(error)}`);
      return undefined;
    }
    const latest = isRecord(value) && isRecord(value.latestStatus) ? value.latestStatus : undefined;
    const state = typeof latest?.state === "string" ? latest.state : undefined;
    return {
      id,
      sha: isRecord(value) && typeof value.commitOid === "string" ? value.commitOid : "",
      createdAt: new Date(0),
      status: state === undefined ? undefined : (STATUSES[state] ?? "error"),
      description: undefined,
      payload: undefined,
    };
  }
}

function deploymentFields(node: Record<string, unknown>) {
  const latest =
    node.latestStatus === null ? undefined : asObject(node.latestStatus, "latestStatus");
  const state = latest === undefined ? undefined : asString(latest.state, "latestStatus.state");
  return {
    id: asNumber(node.databaseId, "deployment.databaseId"),
    sha: asString(node.commitOid, "deployment.commitOid"),
    createdAt: new Date(asString(node.createdAt, "deployment.createdAt")),
    // An unknown state is left alone, like a failure.
    status: state === undefined ? undefined : (STATUSES[state] ?? "error"),
    // Says why an inactive one went inactive (see the planners).
    description:
      latest === undefined
        ? undefined
        : asOptionalString(latest.description, "latestStatus.description"),
  };
}

/**
 * A Deployment's payload, decoded. GraphQL gives it JSON-encoded twice (a
 * JSON string holding the JSON object), so it is decoded until it is no
 * longer a string, a few times at most; undefined when it isn't JSON, or
 * still a string after that.
 */
export function decodePayload(payload: unknown): unknown {
  let parsed: unknown = payload;
  for (let decoded = 0; typeof parsed === "string" && decoded < 3; decoded++) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return undefined;
    }
  }
  return typeof parsed === "string" ? undefined : parsed;
}

/** The `pr` of a Deployment's payload, a positive integer, or undefined. */
export function prOfPayload(payload: unknown): number | undefined {
  const parsed = decodePayload(payload);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const pr = (parsed as { pr?: unknown }).pr;
  return typeof pr === "number" && Number.isInteger(pr) && pr > 0 ? pr : undefined;
}

/** The `rel="next"` URL of a Link header. */
function nextPage(link: string | null): string | undefined {
  for (const part of link?.split(",") ?? []) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}
