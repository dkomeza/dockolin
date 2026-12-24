import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "./agent/parse";
import { type Answer, readWorkflow, workflowHarness, writes } from "./workflow-harness";

// The shared images workflow (BAN-110), read from .github/workflows the way
// GitHub reads it. Each step's script runs here under bash against a fake
// `gh` and a fake `docker` that answer from fixtures and record every call.
// The rest is checked on the parsed workflow: its inputs, what each job runs
// on, its permissions and what the builds push. banki's caller, the worked
// example in docs/examples/banki/, is checked against it too.

const { workflow, job, step, runStep } = workflowHarness("images.yml");

const SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const digest = (char: string) => `sha256:${char.repeat(64)}`;
const API_AMD64 = digest("1");
const API_ARM64 = digest("2");
const WEB_AMD64 = digest("3");
const WEB_ARM64 = digest("4");
const API_INDEX = digest("5");
const WEB_INDEX = digest("6");

const image = (service: string) => `ghcr.io/dkomeza/banki-${service}`;
const inspect = (ref: string) => `docker buildx imagetools inspect ${ref}`;
const inspectJson = (ref: string) => `${inspect(ref)} --format {{json .Manifest}}`;
/** A multi-arch index as `imagetools inspect --format '{{json .Manifest}}'` prints it. */
const index = (indexDigest: string, platforms: [string, string][]) => ({
  mediaType: "application/vnd.oci.image.index.v1+json",
  digest: indexDigest,
  size: 500,
  manifests: platforms.map(([platformDigest, arch]) => ({
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    digest: platformDigest,
    size: 400,
    platform: { architecture: arch, os: "linux" },
  })),
});

const BANKI_SERVICES = {
  api: { image: image("api"), dockerfile: "apps/api/Dockerfile", "commit-arg": "COMMIT" },
  web: { image: image("web"), dockerfile: "apps/web/Dockerfile" },
};
/** plan's `services` output for banki. */
const PLANNED = [
  {
    service: "api",
    image: image("api"),
    package: "banki-api",
    dockerfile: "apps/api/Dockerfile",
    context: ".",
    commit_arg: "COMMIT",
  },
  {
    service: "web",
    image: image("web"),
    package: "banki-web",
    dockerfile: "apps/web/Dockerfile",
    context: ".",
    commit_arg: "",
  },
];

/** The outputs a step wrote to $GITHUB_OUTPUT, by name. */
const outputs = (output: string) =>
  Object.fromEntries(
    output
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );

const SAME_REPO_PR = {
  EVENT: "pull_request",
  ACTION: "synchronize",
  REF: "refs/pull/5/merge",
  HEAD_REPO: "dkomeza/banki",
  PR_USER: "dkomeza",
  ACTOR: "dkomeza",
};
const plan = (env: Record<string, string> = {}) =>
  runStep("plan", "plan", {
    SERVICES: JSON.stringify(BANKI_SERVICES),
    PLATFORMS: "linux/amd64",
    BUILD_RUNNER: "ubuntu-latest",
    ...SAME_REPO_PR,
    ...env,
  });
const modeOf = async (env: Record<string, string>) => {
  const result = await plan(env);
  expect(result.exitCode).toBe(0);
  return outputs(result.output).mode;
};

describe("what a run does", () => {
  test("a push to a same-repo pull request builds it", async () => {
    for (const ACTION of ["opened", "synchronize", "reopened"]) {
      expect(await modeOf({ ACTION })).toBe("pr");
    }
  });

  test("closing a same-repo pull request cleans up", async () => {
    expect(await modeOf({ ACTION: "closed" })).toBe("cleanup");
  });

  test("a fork's or Dependabot's pull request builds and deletes nothing", async () => {
    for (const ACTION of ["opened", "synchronize", "closed"]) {
      expect(await modeOf({ ACTION, HEAD_REPO: "someone/banki" })).toBe("none");
      expect(await modeOf({ ACTION, HEAD_REPO: "" })).toBe("none");
      expect(await modeOf({ ACTION, PR_USER: "dependabot[bot]" })).toBe("none");
      expect(await modeOf({ ACTION, ACTOR: "dependabot[bot]" })).toBe("none");
    }
  });

  test("any other pull request event does nothing", async () => {
    for (const ACTION of ["labeled", "edited", "ready_for_review"]) {
      expect(await modeOf({ ACTION })).toBe("none");
    }
  });

  test("only a push to main builds main", async () => {
    expect(await modeOf({ EVENT: "push", ACTION: "", REF: "refs/heads/main" })).toBe("main");
    for (const REF of ["refs/heads/dev", "refs/heads/main-2", "refs/tags/v1.0.0"]) {
      expect(await modeOf({ EVENT: "push", ACTION: "", REF })).toBe("none");
    }
  });

  test("the schedule and a dispatch sweep", async () => {
    for (const EVENT of ["schedule", "workflow_dispatch"]) {
      expect(await modeOf({ EVENT, ACTION: "" })).toBe("sweep");
    }
  });

  test("pull_request_target, or any other event, does nothing", async () => {
    for (const EVENT of ["pull_request_target", "release", "workflow_run"]) {
      expect(await modeOf({ EVENT, ACTION: "opened" })).toBe("none");
    }
  });
});

const refused = async (env: Record<string, string>, error: string) => {
  const result = await plan(env);
  expect(result.exitCode).toBe(1);
  expect(result.out).toContain(`::error::${error}`);
  expect(result.output).toBe("");
};
const services = (value: unknown) => ({ SERVICES: JSON.stringify(value) });

describe("the plan", () => {
  test("gives each service's image, package, Dockerfile, context and commit arg", async () => {
    const result = await plan();

    expect(result.exitCode).toBe(0);
    const out = outputs(result.output);
    expect(JSON.parse(out.services ?? "")).toEqual(PLANNED);
    expect(out.packages).toBe("banki-api banki-web");
  });

  test("builds a pull request for linux/amd64, from its package's cache", async () => {
    const result = await plan({ PLATFORMS: "linux/amd64,linux/arm64" });

    expect(JSON.parse(outputs(result.output).pr_matrix ?? "")).toEqual({
      include: PLANNED.map((service) => ({ ...service, cache: service.package })),
    });
  });

  test("builds main for each platform on its own runner, arm64 from a cache of its own", async () => {
    const result = await plan({ PLATFORMS: "linux/arm64, linux/amd64" });

    const out = outputs(result.output);
    expect(JSON.parse(out.platforms ?? "")).toEqual(["linux/amd64", "linux/arm64"]);
    expect(JSON.parse(out.main_matrix ?? "")).toEqual({
      include: PLANNED.flatMap((service) => [
        {
          ...service,
          arch: "amd64",
          platform: "linux/amd64",
          runner: "ubuntu-latest",
          cache: service.package,
        },
        {
          ...service,
          arch: "arm64",
          platform: "linux/arm64",
          runner: "ubuntu-24.04-arm",
          cache: `${service.package}-arm64`,
        },
      ]),
    });
  });

  test("builds main's linux/amd64 images on the build runner, and arm64 on GitHub's", async () => {
    const result = await plan({ PLATFORMS: "linux/amd64,linux/arm64", BUILD_RUNNER: "pop-large" });

    const matrix: unknown = JSON.parse(outputs(result.output).main_matrix ?? "");
    const runners =
      isRecord(matrix) && Array.isArray(matrix.include)
        ? matrix.include.map((entry: unknown) => isRecord(entry) && [entry.arch, entry.runner])
        : [];
    expect(runners).toEqual([
      ["amd64", "pop-large"],
      ["arm64", "ubuntu-24.04-arm"],
      ["amd64", "pop-large"],
      ["arm64", "ubuntu-24.04-arm"],
    ]);
  });

  test("builds main for linux/amd64 only by default", async () => {
    const result = await plan();

    const out = outputs(result.output);
    expect(JSON.parse(out.platforms ?? "")).toEqual(["linux/amd64"]);
    const matrix: unknown = JSON.parse(out.main_matrix ?? "");
    expect(isRecord(matrix) && Array.isArray(matrix.include) && matrix.include.length).toBe(2);
  });

  test("takes a context of the service's own", async () => {
    const result = await plan({
      SERVICES: JSON.stringify({
        app: { image: "ghcr.io/dkomeza/pop", dockerfile: "Dockerfile", context: "frontend" },
      }),
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(outputs(result.output).services ?? "")).toEqual([
      {
        service: "app",
        image: "ghcr.io/dkomeza/pop",
        package: "pop",
        dockerfile: "Dockerfile",
        context: "frontend",
        commit_arg: "",
      },
    ]);
  });

  const web = BANKI_SERVICES.web;

  test("refuses services that aren't a JSON object, or name none", async () => {
    await refused({ SERVICES: "api, web" }, "services isn't a JSON object");
    await refused(services([web]), "services isn't a JSON object");
    await refused(services({}), "services names no service");
  });

  test("refuses a service name the deploy config wouldn't take", async () => {
    await refused(services({ Web: web }), "services.Web: is not a service name");
    await refused(services({ "1web": web }), "services.1web: is not a service name");
    await refused(services({ web: "apps/web/Dockerfile" }), "services.web: is not an object");
  });

  test("refuses an unknown key, so a typo fails loudly", async () => {
    await refused(
      services({ web: { ...web, dockerFile: "x" } }),
      "services.web: dockerFile is unknown",
    );
  });

  test("refuses an image outside the repo owner's GHCR, or with a tag", async () => {
    for (const bad of [
      "ghcr.io/someone/banki-web",
      "docker.io/dkomeza/banki-web",
      "ghcr.io/DKomeza/banki-web",
      "ghcr.io/dkomeza/banki-web:main",
      "ghcr.io/dkomeza/banki/web",
      "ghcr.io/dkomeza/",
      "",
    ]) {
      await refused(
        services({ web: { ...web, image: bad } }),
        "services.web: image must be ghcr.io/dkomeza/<name>, with no tag",
      );
    }
  });

  test("refuses a service without a Dockerfile, or with an empty context", async () => {
    await refused(
      services({ web: { image: web.image } }),
      "services.web: dockerfile must be a path",
    );
    await refused(
      services({ web: { ...web, context: "" } }),
      "services.web: context must be a path",
    );
  });

  test("refuses a commit arg that isn't a build arg name", async () => {
    for (const bad of ["COMMIT=x", "", "1COMMIT", 7]) {
      await refused(
        services({ web: { ...web, "commit-arg": bad } }),
        "services.web: commit-arg must be a build arg name",
      );
    }
  });

  test("refuses two services that build one image", async () => {
    await refused(
      services({ web: web, site: web }),
      `services: more than one service builds ${image("web")}`,
    );
  });

  test("refuses any platforms but linux/amd64, or both", async () => {
    for (const PLATFORMS of ["linux/arm64", "linux/amd64,linux/arm/v7", "amd64", ""]) {
      await refused({ PLATFORMS }, "platforms must be linux/amd64, or linux/amd64,linux/arm64");
    }
  });

  test("checks the inputs even on a run that does nothing", async () => {
    await refused({ ...services({}), HEAD_REPO: "someone/banki" }, "services names no service");
  });
});

const pushOf = (jobName: string) =>
  (job(jobName).steps ?? []).find((each) => each.uses?.startsWith("docker/build-push-action@"));
const buildxOf = (jobName: string) =>
  (job(jobName).steps ?? []).find((each) => each.uses?.startsWith("docker/setup-buildx-action@"));
// The GitHub Actions cache only on a GitHub-hosted runner: it restores far
// too slowly to a self-hosted one.
const GHA_CACHE = {
  "cache-from":
    "${{ runner.environment == 'github-hosted' && format('type=gha,scope={0}', matrix.cache) || '' }}",
  "cache-to":
    "${{ runner.environment == 'github-hosted' && format('type=gha,mode=max,scope={0}', matrix.cache) || '' }}",
};

describe("a pull request's images", () => {
  test("are tagged pr-<N> and pr-<N>-<sha> only, for linux/amd64", () => {
    expect(pushOf("pr")?.with).toMatchObject({
      context: "${{ matrix.context }}",
      file: "${{ matrix.dockerfile }}",
      platforms: "linux/amd64",
      push: true,
      tags:
        "${{ matrix.image }}:pr-${{ github.event.pull_request.number }}\n" +
        "${{ matrix.image }}:pr-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}\n",
      provenance: false,
      sbom: false,
    });
  });

  // Otherwise a PR from main pushes main's own digest, and closing it deletes main's image.
  test("carry the PR's number, so no other build has their digest", () => {
    expect(pushOf("pr")?.with?.labels).toContain(
      "dockolin.pull-request=${{ github.event.pull_request.number }}\n",
    );
    expect(pushOf("main")?.with?.labels).not.toContain("dockolin.pull-request");
  });

  test("are built from the head commit, which the commit arg gets", () => {
    const checkout = (job("pr").steps ?? []).find((each) =>
      each.uses?.startsWith("actions/checkout@"),
    );

    expect(checkout?.with).toEqual({
      ref: "${{ github.event.pull_request.head.sha }}",
      "persist-credentials": false,
    });
    expect(pushOf("pr")?.with?.["build-args"]).toBe(
      "${{ matrix.commit_arg && format('{0}={1}', matrix.commit_arg, github.event.pull_request.head.sha) || '' }}",
    );
  });

  test("are built from the service's own cache, on a GitHub-hosted runner", () => {
    expect(pushOf("pr")?.with).toMatchObject(GHA_CACHE);
  });

  test("skip a build whose commit is already pushed", async () => {
    const env = { IMAGE: image("api"), PR: "5", SHA };
    const pushed = await runStep("pr", "pushed", env, {
      [inspect(`${image("api")}:pr-5-${SHA}`)]: { stdout: "" },
    });
    const fresh = await runStep("pr", "pushed", env);

    expect(pushed.output).toBe("exists=true\n");
    expect(fresh.output).toBe("");
    expect(pushOf("pr")?.if).toBe("steps.pushed.outputs.exists != 'true'");
  });
});

const OPEN_PRS = "GET repos/dkomeza/banki/pulls?state=open&per_page=100";
const versionsOf = (pkg: string) =>
  `GET users/dkomeza/packages/container/${pkg}/versions?per_page=100`;
const deleteOf = (pkg: string, id: number) =>
  `DELETE users/dkomeza/packages/container/${pkg}/versions/${id}`;
const PACKAGES = { PACKAGES: "banki-api banki-web" };

const prVersion = (id: number, tags: string[]) => ({ id, metadata: { container: { tags } } });
const cleanup = (fixtures: Record<string, Answer>) =>
  runStep("cleanup", "cleanup", PACKAGES, { [OPEN_PRS]: [{ number: 7 }], ...fixtures });

describe("cleanup", () => {
  test("deletes closed PRs' versions, and never a main build or a Release", async () => {
    const result = await cleanup({
      [versionsOf("banki-api")]: [
        prVersion(1, ["pr-5", `pr-5-${SHA}`]),
        prVersion(2, [`pr-6-${SHA}`, `sha-${SHA}`]),
        prVersion(3, ["pr-7", `pr-7-${SHA}`]),
        prVersion(4, ["main", `sha-${SHA}`]),
        prVersion(5, [`sha-${SHA}`]),
        prVersion(6, ["v0.1.0", `sha-${SHA}`]),
        prVersion(7, [`slug-blue-${SHA}`]),
        prVersion(8, []),
        prVersion(9, ["pr-12", "pr-1"]),
      ],
      [versionsOf("banki-web")]: [prVersion(11, [`pr-70-${SHA}`]), prVersion(12, ["pr-7"])],
    });

    expect(result.exitCode).toBe(0);
    expect(writes(result.calls).map((call) => `${call.method} ${call.path}`)).toEqual([
      deleteOf("banki-api", 1),
      deleteOf("banki-api", 2),
      deleteOf("banki-api", 9),
      deleteOf("banki-web", 11),
    ]);
  });

  test("tolerates GHCR keeping a version, and a version already deleted", async () => {
    const result = await cleanup({
      [versionsOf("banki-api")]: [
        prVersion(1, [`pr-5-${SHA}`]),
        prVersion(2, [`pr-6-${SHA}`]),
        prVersion(3, [`pr-8-${SHA}`]),
      ],
      [deleteOf("banki-api", 1)]: {
        stderr: "gh: You cannot delete the last tagged version of a package. (HTTP 400)\n",
        exit: 1,
      },
      [deleteOf("banki-api", 2)]: {
        stderr:
          "gh: Publicly visible package versions with more than 5000 downloads cannot be deleted. Contact GitHub support for further assistance. (HTTP 400)\n",
        exit: 1,
      },
      [deleteOf("banki-api", 3)]: { stderr: "gh: Not Found (HTTP 404)\n", exit: 1 },
    });

    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("kept version 1");
    expect(result.out).toContain("kept version 2");
    expect(result.out).toContain("version 3 is already deleted");
  });

  test("fails on any other error deleting a version", async () => {
    for (const stderr of [
      "gh: Server Error (HTTP 500)\n",
      "gh: Package version is invalid. (HTTP 400)\n",
    ]) {
      const result = await cleanup({
        [versionsOf("banki-api")]: [prVersion(1, [`pr-5-${SHA}`])],
        [deleteOf("banki-api", 1)]: { stderr, exit: 1 },
      });

      expect(result.exitCode).toBe(1);
    }
  });

  test("skips a package that doesn't exist yet", async () => {
    const result = await cleanup({});

    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("banki-api: no package, nothing to delete");
    expect(result.out).toContain("banki-web: no package, nothing to delete");
  });
});

describe("a main build", () => {
  test("pushes each platform image by digest, untagged and plain, from its own cache", () => {
    expect(pushOf("main")?.if).toBe("steps.pushed.outputs.exists != 'true'");
    expect(pushOf("main")?.with).toMatchObject({
      context: "${{ matrix.context }}",
      file: "${{ matrix.dockerfile }}",
      platforms: "${{ matrix.platform }}",
      outputs:
        "type=image,name=${{ matrix.image }},push-by-digest=true,name-canonical=true,push=true",
      provenance: false,
      sbom: false,
      "build-args":
        "${{ matrix.commit_arg && format('{0}={1}', matrix.commit_arg, github.sha) || '' }}",
      ...GHA_CACHE,
    });
    expect(pushOf("main")?.with?.tags).toBeUndefined();
  });

  test("runs on its platform's own runner", () => {
    expect(job("main")["runs-on"]).toBe("${{ matrix.runner }}");
    expect(job("main").strategy?.matrix).toBe("${{ fromJSON(needs.plan.outputs.main_matrix) }}");
  });

  test("skips a build whose commit is already pushed", async () => {
    const env = { IMAGE: image("api"), SHA };
    const pushed = await runStep("main", "pushed", env, {
      [inspect(`${image("api")}:sha-${SHA}`)]: { stdout: "" },
    });
    const fresh = await runStep("main", "pushed", env);

    expect(pushed.output).toBe("exists=true\n");
    expect(fresh.output).toBe("");
  });

  test("writes its digest, or an empty one when it skipped the build", async () => {
    const env = { SERVICE: "api", ARCH: "arm64", DIGESTS: "digests" };
    const built = await runStep("main", "digest", { ...env, DIGEST: API_ARM64 });
    const skipped = await runStep("main", "digest", { ...env, DIGEST: "" });

    expect(built.exitCode).toBe(0);
    expect(skipped.exitCode).toBe(0);
    const upload = (job("main").steps ?? []).find((each) =>
      each.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(upload?.with?.path).toBe(
      "${{ runner.temp }}/digests/${{ matrix.service }}-${{ matrix.arch }}",
    );
    expect(upload?.with?.name).toBe("dockolin-digest-${{ matrix.service }}-${{ matrix.arch }}");
  });
});

const creates = (docker: string[][]) => docker.filter((args) => args.includes("create"));

describe("merging the platform images", () => {
  const BOTH = JSON.stringify(["linux/amd64", "linux/arm64"]);
  const built = {
    "digests/api-amd64": API_AMD64,
    "digests/api-arm64": API_ARM64,
    "digests/web-amd64": WEB_AMD64,
    "digests/web-arm64": WEB_ARM64,
  };
  const manifests = {
    [inspectJson(`${image("api")}:sha-${SHA}`)]: index(API_INDEX, [
      [API_AMD64, "amd64"],
      [API_ARM64, "arm64"],
    ]),
    [inspectJson(`${image("web")}:sha-${SHA}`)]: index(WEB_INDEX, [
      [WEB_ARM64, "arm64"],
      [WEB_AMD64, "amd64"],
    ]),
  };
  const merge = (
    fixtures: Record<string, Answer>,
    files: Record<string, string> = built,
    platforms = BOTH,
  ) =>
    runStep(
      "merge",
      "merge",
      { SHA, SERVICES: JSON.stringify(PLANNED), PLATFORMS: platforms, DIGESTS: "digests" },
      fixtures,
      files,
    );

  test("joins each service's platforms into one manifest tagged sha-<sha>", async () => {
    const result = await merge(manifests);

    expect(result.exitCode).toBe(0);
    expect(creates(result.docker)).toEqual([
      [
        "buildx",
        "imagetools",
        "create",
        "--tag",
        `${image("api")}:sha-${SHA}`,
        `${image("api")}@${API_AMD64}`,
        `${image("api")}@${API_ARM64}`,
      ],
      [
        "buildx",
        "imagetools",
        "create",
        "--tag",
        `${image("web")}:sha-${SHA}`,
        `${image("web")}@${WEB_AMD64}`,
        `${image("web")}@${WEB_ARM64}`,
      ],
    ]);
  });

  test("gives each service's index digest", async () => {
    const result = await merge(manifests);

    expect(result.output).toBe(`digests={"api":"${API_INDEX}","web":"${WEB_INDEX}"}\n`);
  });

  test("makes a manifest of one platform when main builds linux/amd64 only", async () => {
    const result = await merge(
      {
        [inspectJson(`${image("api")}:sha-${SHA}`)]: index(API_INDEX, [[API_AMD64, "amd64"]]),
        [inspectJson(`${image("web")}:sha-${SHA}`)]: index(WEB_INDEX, [[WEB_AMD64, "amd64"]]),
      },
      { "digests/api-amd64": API_AMD64, "digests/web-amd64": WEB_AMD64 },
      JSON.stringify(["linux/amd64"]),
    );

    expect(result.exitCode).toBe(0);
    expect(creates(result.docker)).toEqual([
      [
        "buildx",
        "imagetools",
        "create",
        "--tag",
        `${image("api")}:sha-${SHA}`,
        `${image("api")}@${API_AMD64}`,
      ],
      [
        "buildx",
        "imagetools",
        "create",
        "--tag",
        `${image("web")}:sha-${SHA}`,
        `${image("web")}@${WEB_AMD64}`,
      ],
    ]);
    expect(result.output).toBe(`digests={"api":"${API_INDEX}","web":"${WEB_INDEX}"}\n`);
  });

  test("keeps a manifest a run before pushed, and still gives its digest", async () => {
    const result = await merge(
      {
        ...manifests,
        [inspect(`${image("api")}:sha-${SHA}`)]: { stdout: "" },
        [inspect(`${image("web")}:sha-${SHA}`)]: { stdout: "" },
      },
      {
        "digests/api-amd64": "",
        "digests/api-arm64": "",
        "digests/web-amd64": "",
        "digests/web-arm64": "",
      },
    );

    expect(result.exitCode).toBe(0);
    expect(creates(result.docker)).toEqual([]);
    expect(result.output).toBe(`digests={"api":"${API_INDEX}","web":"${WEB_INDEX}"}\n`);
  });

  test("fails when a platform image is missing, creating nothing for it", async () => {
    const result = await merge(manifests, { ...built, "digests/web-arm64": "" });

    expect(result.exitCode).toBe(1);
    expect(result.out).toContain(`no linux/arm64 image of web was built for ${SHA}`);
    expect(
      creates(result.docker).filter((args) => args.includes(`${image("web")}:sha-${SHA}`)),
    ).toEqual([]);
    expect(result.output).toBe("");
  });

  test("fails when the manifest doesn't hold exactly the platforms", async () => {
    const one = await merge({
      ...manifests,
      [inspectJson(`${image("api")}:sha-${SHA}`)]: index(API_INDEX, [[API_AMD64, "amd64"]]),
    });
    const extra = await merge(manifests, built, JSON.stringify(["linux/amd64"]));

    expect(one.exitCode).toBe(1);
    expect(one.out).toContain('holds ["linux/amd64"], not ["linux/amd64","linux/arm64"]');
    expect(one.output).toBe("");
    expect(extra.exitCode).toBe(1);
    expect(extra.out).toContain('not ["linux/amd64"]');
  });

  test("runs after every platform build, and only then", () => {
    expect(job("merge").needs).toEqual(["plan", "main"]);
    expect(job("merge").if).toBeUndefined();
    expect(workflow.on.workflow_call).toMatchObject({
      outputs: { digests: { value: "${{ jobs.merge.outputs.digests }}" } },
    });
  });
});

const sweptVersion = (id: number, name: string, tags: string[], createdAt: string) => ({
  id,
  name,
  created_at: createdAt,
  metadata: { container: { tags } },
});
const nameOf = (id: number) => `sha256:${String(id).padStart(64, "0")}`;
/** A main build: its index and its two platform manifests, created on `day`. */
const mainBuild = (
  id: number,
  day: number,
  tags: string[] = [`sha-${String(id).repeat(40).slice(0, 40)}`],
) => {
  const createdAt = `2026-10-${String(day).padStart(2, "0")}T10:00:00Z`;
  return [
    sweptVersion(id, nameOf(id), tags, createdAt),
    sweptVersion(id + 1000, nameOf(id + 1000), [], createdAt),
    sweptVersion(id + 2000, nameOf(id + 2000), [], createdAt),
  ];
};
const buildIndex = (pkg: string, id: number) => ({
  [inspect(`--raw ghcr.io/dkomeza/${pkg}@${nameOf(id)}`)]: index(nameOf(id), [
    [nameOf(id + 1000), "amd64"],
    [nameOf(id + 2000), "arm64"],
  ]),
});
const deletesOfBuild = (pkg: string, id: number) => [
  deleteOf(pkg, id + 1000),
  deleteOf(pkg, id + 2000),
  deleteOf(pkg, id),
];
const sweep = (fixtures: Record<string, Answer>) => runStep("sweep", "sweep", PACKAGES, fixtures);

describe("the sweep", () => {
  // Builds 1 to 12 on days 1 to 12.
  const builds = Array.from({ length: 12 }, (_, i) => mainBuild(i + 1, i + 1)).flat();
  const others = [
    sweptVersion(500, nameOf(500), ["v0.0.1"], "2026-09-01T10:00:00Z"),
    sweptVersion(
      501,
      nameOf(501),
      ["v0.1.0", "latest", `sha-${OTHER_SHA}`],
      "2026-09-01T10:00:00Z",
    ),
    sweptVersion(502, nameOf(502), ["pr-5", `pr-5-${SHA}`], "2026-09-01T10:00:00Z"),
    sweptVersion(503, nameOf(503), [`pr-6-${SHA}`, `sha-${SHA}`], "2026-09-01T10:00:00Z"),
    sweptVersion(504, nameOf(504), [`slug-blue-${SHA}`], "2026-09-01T10:00:00Z"),
    sweptVersion(505, nameOf(505), [], "2026-09-01T10:00:00Z"),
    // banki's last build tagged main, from before the shared workflow.
    sweptVersion(506, nameOf(506), ["main", `sha-${SHA}`], "2026-09-01T10:00:00Z"),
  ];

  test("keeps the ten newest main builds, and deletes the rest with their platform manifests", async () => {
    const result = await sweep({
      [versionsOf("banki-api")]: [...others, ...builds],
      ...buildIndex("banki-api", 1),
      ...buildIndex("banki-api", 2),
    });

    expect(result.exitCode).toBe(0);
    expect(writes(result.calls).map((call) => `${call.method} ${call.path}`)).toEqual([
      ...deletesOfBuild("banki-api", 2),
      ...deletesOfBuild("banki-api", 1),
    ]);
  });

  test("sweeps every package", async () => {
    const result = await sweep({
      [versionsOf("banki-api")]: builds.slice(6),
      [versionsOf("banki-web")]: builds,
      ...buildIndex("banki-web", 1),
      ...buildIndex("banki-web", 2),
    });

    expect(result.exitCode).toBe(0);
    expect(writes(result.calls).map((call) => `${call.method} ${call.path}`)).toEqual([
      ...deletesOfBuild("banki-web", 2),
      ...deletesOfBuild("banki-web", 1),
    ]);
  });

  test("never touches a version with any other tag, such as v… or main, or an untagged one", async () => {
    const result = await sweep({
      [versionsOf("banki-web")]: [...others, ...builds],
      ...buildIndex("banki-web", 1),
      ...buildIndex("banki-web", 2),
    });

    const deleted = writes(result.calls).map((call) => call.path);
    for (const id of [500, 501, 502, 503, 504, 505, 506]) {
      expect(deleted).not.toContain(`users/dkomeza/packages/container/banki-web/versions/${id}`);
    }
  });

  test("deletes nothing while there are ten main builds or fewer", async () => {
    const result = await sweep({
      [versionsOf("banki-api")]: [...others, ...builds.slice(6)],
    });

    expect(result.exitCode).toBe(0);
    expect(writes(result.calls)).toEqual([]);
    expect(result.docker).toEqual([]);
  });

  test("deletes the index even when a platform manifest isn't listed", async () => {
    const result = await sweep({
      [versionsOf("banki-api")]: builds.filter((listed) => listed.id !== 1001),
      ...buildIndex("banki-api", 1),
      ...buildIndex("banki-api", 2),
    });

    expect(result.exitCode).toBe(0);
    expect(writes(result.calls).map((call) => `${call.method} ${call.path}`)).toEqual([
      ...deletesOfBuild("banki-api", 2),
      deleteOf("banki-api", 2001),
      deleteOf("banki-api", 1),
    ]);
  });

  test("tolerates GHCR keeping a version, and a version already deleted", async () => {
    const result = await sweep({
      [versionsOf("banki-api")]: builds,
      ...buildIndex("banki-api", 1),
      ...buildIndex("banki-api", 2),
      [deleteOf("banki-api", 2)]: {
        stderr: "gh: You cannot delete the last tagged version of a package. (HTTP 400)\n",
        exit: 1,
      },
      [deleteOf("banki-api", 1001)]: {
        stderr:
          "gh: Publicly visible package versions with more than 5000 downloads cannot be deleted. Contact GitHub support for further assistance. (HTTP 400)\n",
        exit: 1,
      },
      [deleteOf("banki-api", 1)]: { stderr: "gh: Not Found (HTTP 404)\n", exit: 1 },
    });

    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("kept version 2");
    expect(result.out).toContain("kept version 1001");
    expect(result.out).toContain("version 1 is already deleted");
  });

  test("fails on any other error deleting a version", async () => {
    for (const stderr of [
      "gh: Server Error (HTTP 500)\n",
      "gh: Package version is invalid. (HTTP 400)\n",
    ]) {
      const result = await sweep({
        [versionsOf("banki-api")]: builds,
        ...buildIndex("banki-api", 1),
        ...buildIndex("banki-api", 2),
        [deleteOf("banki-api", 1002)]: { stderr, exit: 1 },
      });

      expect(result.exitCode).toBe(1);
    }
  });

  test("fails when a build's index can't be read, before deleting any of it", async () => {
    const result = await sweep({
      [versionsOf("banki-api")]: builds,
      ...buildIndex("banki-api", 1),
    });

    expect(result.exitCode).not.toBe(0);
    expect(writes(result.calls)).toEqual([]);
  });

  test("skips a package that doesn't exist yet", async () => {
    const result = await sweep({});

    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("banki-api: no package, nothing to delete");
    expect(result.out).toContain("banki-web: no package, nothing to delete");
  });
});

describe("the workflow", () => {
  test("is only ever called by an app's workflow", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_call"]);
    expect(workflow.on.workflow_call).toMatchObject({
      inputs: {
        services: { type: "string", required: true },
        platforms: { type: "string", default: "linux/amd64" },
      },
    });
  });

  test("runs each job only for its mode, after the plan", () => {
    expect(job("plan").needs).toBeUndefined();
    expect(job("plan").if).toBeUndefined();
    for (const [name, mode] of [
      ["pr", "pr"],
      ["cleanup", "cleanup"],
      ["main", "main"],
      ["sweep", "sweep"],
    ] as const) {
      expect(job(name).needs).toBe("plan");
      expect(job(name).if).toBe(`needs.plan.outputs.mode == '${mode}'`);
    }
  });

  test("gives each job only the permissions it needs", () => {
    expect(workflow.permissions).toBeUndefined();
    expect(job("plan").permissions).toEqual({});
    expect(job("pr").permissions).toEqual({ contents: "read", packages: "write" });
    expect(job("cleanup").permissions).toEqual({ packages: "write", "pull-requests": "read" });
    expect(job("main").permissions).toEqual({ contents: "read", packages: "write" });
    expect(job("merge").permissions).toEqual({ packages: "write" });
    expect(job("sweep").permissions).toEqual({ packages: "write" });
  });

  test("runs on the caller's runners, GitHub-hosted unless it names its own", () => {
    const inputs = isRecord(workflow.on.workflow_call) ? workflow.on.workflow_call.inputs : {};
    expect(inputs).toMatchObject({
      runner: { type: "string", default: "ubuntu-latest" },
      "build-runner": { type: "string", default: "ubuntu-latest" },
    });
    for (const [name, each] of Object.entries(workflow.jobs)) {
      const runsOn = each["runs-on"];
      if (name === "main") expect(runsOn).toBe("${{ matrix.runner }}");
      else if (name === "pr") expect(runsOn).toBe("${{ inputs.build-runner }}");
      else expect(runsOn).toBe("${{ inputs.runner }}");
    }
    expect(step("plan", "plan").env).toMatchObject({
      BUILD_RUNNER: "${{ inputs.build-runner }}",
    });
  });

  test("builds in a builder that stays between runs on a self-hosted runner", () => {
    for (const name of ["pr", "main"]) {
      expect(buildxOf(name)?.with).toEqual({
        name: "${{ runner.environment != 'github-hosted' && 'dockolin' || '' }}",
        cleanup: "${{ runner.environment == 'github-hosted' }}",
      });
    }
    for (const name of ["merge", "sweep"]) {
      expect(buildxOf(name)?.with).toEqual({
        driver: "${{ runner.environment == 'github-hosted' && 'docker-container' || 'docker' }}",
      });
    }
  });

  test("refuses an empty build runner", async () => {
    const result = await plan({ BUILD_RUNNER: "" });

    expect(result.exitCode).toBe(1);
    expect(result.out).toContain("build-runner must name a runner");
  });

  test("never puts an expression into a script", () => {
    for (const each of Object.values(workflow.jobs)) {
      for (const candidate of each.steps ?? []) expect(candidate.run ?? "").not.toContain("${{");
    }
  });

  test("pins every action by its full SHA", () => {
    for (const each of Object.values(workflow.jobs)) {
      for (const candidate of each.steps ?? []) {
        if (candidate.uses !== undefined)
          expect(candidate.uses).toMatch(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
      }
    }
  });

  test("reads the plan's checked outputs only through the environment", () => {
    expect(step("merge", "merge").run).toContain("$SERVICES");
    expect(job("merge").env).toMatchObject({
      SERVICES: "${{ needs.plan.outputs.services }}",
      PLATFORMS: "${{ needs.plan.outputs.platforms }}",
    });
    expect(job("cleanup").env).toMatchObject({ PACKAGES: "${{ needs.plan.outputs.packages }}" });
    expect(job("sweep").env).toMatchObject({ PACKAGES: "${{ needs.plan.outputs.packages }}" });
  });
});

describe("banki's caller", () => {
  const example = join(import.meta.dir, "docs", "examples", "banki");
  const caller = readWorkflow(join(example, ".github", "workflows", "images.yml"));
  const images = caller.jobs.images;
  const config: unknown = Bun.YAML.parse(
    readFileSync(join(example, ".dockolin", "deploy.yaml"), "utf8"),
  );

  test("calls the shared workflow, pinned to a Release", () => {
    expect(images?.uses).toStartWith("dkomeza/dockolin/.github/workflows/images.yml@");
    expect(images?.uses).not.toMatch(/@(main|master)$/);
    const source = readFileSync(join(example, ".github", "workflows", "images.yml"), "utf8");
    expect(source).toMatch(/uses: dkomeza\/dockolin\/.+@.+ # v/);
  });

  test("passes only inputs the shared workflow takes", () => {
    const call = workflow.on.workflow_call;
    const inputs = isRecord(call) && isRecord(call.inputs) ? Object.keys(call.inputs) : [];
    expect(inputs.length).toBeGreaterThan(0);
    for (const key of Object.keys(images?.with ?? {})) expect(inputs).toContain(key);
  });

  test("builds the services and images of its deploy config", () => {
    const called: unknown = JSON.parse(String(images?.with?.services));
    const configured = isRecord(config) && isRecord(config.services) ? config.services : undefined;

    expect(isRecord(called) && Object.keys(called)).toEqual(Object.keys(configured ?? {}));
    for (const [name, spec] of Object.entries(configured ?? {})) {
      const built = isRecord(called) ? called[name] : undefined;
      expect(isRecord(built) && isRecord(spec) && built.image === spec.image).toBe(true);
    }
  });

  test("passes the plan, and builds main for both platforms", async () => {
    const result = await runStep("plan", "plan", {
      SERVICES: String(images?.with?.services),
      PLATFORMS: String(images?.with?.platforms),
      BUILD_RUNNER: "ubuntu-latest",
      EVENT: "push",
      REF: "refs/heads/main",
    });

    expect(result.exitCode).toBe(0);
    const out = outputs(result.output);
    expect(out.mode).toBe("main");
    expect(JSON.parse(out.services ?? "")).toEqual(PLANNED);
    expect(JSON.parse(out.platforms ?? "")).toEqual(["linux/amd64", "linux/arm64"]);
  });

  test("grants every permission the shared workflow's jobs ask for", () => {
    const granted = images?.permissions ?? {};
    for (const each of Object.values(workflow.jobs)) {
      for (const [scope, access] of Object.entries(each.permissions ?? {})) {
        expect(granted[scope] === access || granted[scope] === "write").toBe(true);
      }
    }
    expect(caller.permissions).toEqual({});
  });

  test("runs on the events the shared workflow acts on", () => {
    expect(caller.on.pull_request).toEqual({
      types: ["opened", "synchronize", "reopened", "closed"],
    });
    expect(caller.on.push).toEqual({ branches: ["main"] });
    expect(caller.on.schedule).toEqual([{ cron: expect.any(String) }]);
    expect("workflow_dispatch" in caller.on).toBe(true);
    expect("pull_request_target" in caller.on).toBe(false);
  });

  test("cancels a pull request's superseded build, and never a main build", () => {
    expect(caller.concurrency?.group).toContain(
      "format('images-pr-{0}', github.event.pull_request.number)",
    );
    expect(caller.concurrency?.group).toContain("format('images-main-{0}', github.sha)");
    expect(caller.concurrency?.["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
  });
});
