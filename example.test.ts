import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { DEPLOY_CONFIG_PATH, parseDeployConfig } from "./agent/app-config";
import { type ComposeTarget, prepare, previewInjection, previewVariables } from "./agent/docker";
import { appLoader } from "./agent/load";
import {
  type LongLivedTarget,
  longLivedInjection,
  longLivedVariables,
} from "./agent/long-lived-docker";
import { isRecord } from "./agent/parse";
import { SECRETS_LOCK_PATH } from "./agent/secrets-lock";
import { render, writeRendered } from "./agent/template";
import { EXAMPLE_COMMIT, exampleApp, exampleFile } from "./agent/test-app";
import { run } from "./agent/run";

// banki's deploy config and templates, the worked example in
// docs/examples/banki/, rendered the way the agent renders them for a deploy.
// The result must be what banki's own agent ran before the move, with its
// hardening, limits, networks and labels, so its running Previews, Edge and
// Production carry on when the shared agent takes them over. Skipped
// without a docker CLI; nothing is started.

const hasDocker = Bun.which("docker") !== null;

// A runner's first `docker compose` can take seconds to start, past bun's 5s default.
setDefaultTimeout(30_000);

const APP = exampleApp();
const SHA = "a".repeat(40);
const AT = new Date("2026-10-20T12:00:00.000Z");
const DIGESTS = { api: `sha256:${"1".repeat(64)}`, web: `sha256:${"2".repeat(64)}` };

type Service = Record<string, unknown> & {
  environment?: Record<string, string>;
  networks?: Record<string, unknown>;
  labels?: Record<string, string>;
  volumes?: { type: string; source: string; target: string }[];
};
type Rendered = {
  services: Record<string, Service>;
  networks: Record<string, Record<string, unknown>>;
  volumes?: Record<string, { name?: string; external?: boolean; labels?: Record<string, string> }>;
};

function isRendered(value: unknown): value is Rendered {
  return isRecord(value) && isRecord(value.services) && isRecord(value.networks);
}

const asRendered = (value: unknown): Rendered => {
  if (!isRendered(value)) throw new Error("unexpected render");
  return value;
};

const renderPreview = (key: number | string) => {
  const target: ComposeTarget = { app: APP, key, sha: SHA, deployedAt: AT, digests: DIGESTS };
  const template = APP.previewTemplate;
  if (template === undefined) throw new Error("no Preview template");
  return render(
    template,
    APP.names.projectName(key),
    previewVariables(target),
    previewInjection(target),
  );
};

const preview = async (key: number | string) => asRendered(await renderPreview(key));

const longLived = async (environment: string) => {
  const target: LongLivedTarget = {
    app: APP,
    environment,
    sha: SHA,
    deployedAt: AT,
    digests: DIGESTS,
  };
  const template = APP.longLivedTemplate;
  if (template === undefined) throw new Error("no long-lived template");
  return asRendered(
    await render(
      template,
      APP.names.longLivedProject(environment),
      longLivedVariables(target),
      longLivedInjection(target),
    ),
  );
};

/** A rendered mem_limit, as the agent sets it (`<n>m`) or in bytes, in MiB. */
const megabytes = (limit: unknown) =>
  typeof limit === "string" && limit.endsWith("m")
    ? Number(limit.slice(0, -1))
    : Number(limit) / 2 ** 20;

const HARDENING = {
  read_only: true,
  cap_drop: ["ALL"],
  security_opt: ["no-new-privileges:true"],
  restart: "unless-stopped",
};

describe.skipIf(!hasDocker)("banki's deploy config", () => {
  test("loads from main as the agent loads it, both templates rendered and checked", async () => {
    const app = await appLoader().load(
      APP,
      { commit: EXAMPLE_COMMIT, config: parseDeployConfig(exampleFile(DEPLOY_CONFIG_PATH)) },
      {
        mainCommit: () => Promise.resolve(EXAMPLE_COMMIT),
        // The example has no secrets lock: banki's secrets workflow writes its own.
        fileAt: (path) =>
          Promise.resolve(path === SECRETS_LOCK_PATH ? undefined : exampleFile(path)),
      },
    );

    expect(app?.config.domain).toBe("banki.dkomeza.com");
    expect(app?.secretsLock).toEqual({ kind: "missing" });
    expect(app?.previewTemplate?.services).toEqual(["api", "web"]);
    expect(app?.longLivedTemplate?.services).toEqual(["api", "web"]);
    expect(exampleFile(DEPLOY_CONFIG_PATH)).toContain("domain: banki.dkomeza.com");
  });
});

describe.skipIf(!hasDocker)("banki's Preview template, for a PR Preview", () => {
  test("pulls the images by digest, and builds and publishes nothing", async () => {
    const { services } = await preview(5);

    expect(Object.keys(services).toSorted()).toEqual(["api", "web"]);
    expect(services.api?.image).toBe(`ghcr.io/dkomeza/banki-api@${DIGESTS.api}`);
    expect(services.web?.image).toBe(`ghcr.io/dkomeza/banki-web@${DIGESTS.web}`);
    for (const service of Object.values(services)) {
      expect(service).not.toHaveProperty("build");
      expect(service).not.toHaveProperty("ports");
    }
  });

  test("hardens both services and gives them the PR pool's limits", async () => {
    const { services } = await preview(5);

    expect(services.api).toMatchObject({ ...HARDENING, tmpfs: ["/tmp"], cpus: 1, pids_limit: 128 });
    expect(megabytes(services.api?.mem_limit)).toBe(256);
    expect(services.web).toMatchObject({
      ...HARDENING,
      tmpfs: ["/tmp", "/config:uid=1000,gid=1000", "/data:uid=1000,gid=1000"],
      cpus: 0.5,
      pids_limit: 64,
    });
    expect(megabytes(services.web?.mem_limit)).toBe(128);
  });

  test("sets the Preview's origin on both, trusts only Newt, and nothing else", async () => {
    const { services } = await preview(5);

    expect(services.api?.environment).toEqual({ ORIGIN: "https://pr-5.banki.dkomeza.com" });
    expect(services.web?.environment).toEqual({
      BANKI_ORIGIN: "https://pr-5.banki.dkomeza.com",
      BANKI_TRUSTED_PROXIES: "172.31.255.194",
    });
  });

  test("keeps api on the internal default network, and only web on banki-previews", async () => {
    const { services, networks } = await preview(5);

    expect(Object.keys(services.api?.networks ?? {})).toEqual(["default"]);
    expect(Object.keys(services.web?.networks ?? {}).toSorted()).toEqual([
      "banki-previews",
      "default",
    ]);
    expect(networks.default?.internal).toBe(true);
    expect(networks["banki-previews"]).toMatchObject({ name: "banki-previews", external: true });
  });

  test("labels the containers, the network and the volume as banki's own agent did", async () => {
    const { services, networks, volumes } = await preview(5);
    const labels = {
      "banki.preview.pr": "5",
      "banki.preview.sha": SHA,
      "banki.preview.deployed-at": AT.toISOString(),
      "banki.preview.api-digest": DIGESTS.api,
      "banki.preview.web-digest": DIGESTS.web,
    };

    expect(services.api?.labels).toEqual(labels);
    expect(services.web?.labels).toEqual(labels);
    expect(networks.default?.labels).toEqual(labels);
    expect(volumes?.["banki-data"]?.labels).toEqual(labels);
    expect(volumes?.["banki-data"]?.name).toBe("banki-pr-5_banki-data");
  });

  test("renders to a file Compose reads back the same, which every later command runs with", async () => {
    const rendered = asRendered(await renderPreview(5));
    const file = writeRendered("banki-pr-5", await renderPreview(5));
    const result = await run(
      [
        "docker",
        "compose",
        "--project-name",
        "banki-pr-5",
        "--file",
        file,
        "config",
        "--format",
        "json",
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.exitCode).toBe(0);
    const again = asRendered(JSON.parse(result.stdout));
    expect(again.services.api?.image).toBe(rendered.services.api?.image);
    expect(again.services.web?.labels).toEqual(rendered.services.web?.labels);
    expect(megabytes(again.services.api?.mem_limit)).toBe(256);
  });
});

describe.skipIf(!hasDocker)("a Preview's deploy", () => {
  test("renders the previous project and the new one to files of their own", async () => {
    const target: ComposeTarget = { app: APP, key: 5, sha: SHA, deployedAt: AT, digests: DIGESTS };
    const old = { api: `sha256:${"3".repeat(64)}`, web: `sha256:${"4".repeat(64)}` };
    const next = await prepare(target);
    const previous = await prepare({ ...target, sha: "c".repeat(40), digests: old });

    expect(next.project).toBe(previous.project);
    expect(next.file).not.toBe(previous.file);
    expect(await Bun.file(next.file).text()).toContain(DIGESTS.api);
    expect(await Bun.file(previous.file).text()).toContain(old.api);
  });
});

describe.skipIf(!hasDocker)("banki's Preview template, for a Slug Preview", () => {
  test("sets the Slug Preview's origin on both", async () => {
    const { services } = await preview("blue");

    expect(services.api?.environment).toEqual({ ORIGIN: "https://blue.banki.dkomeza.com" });
    expect(services.web?.environment).toEqual({
      BANKI_ORIGIN: "https://blue.banki.dkomeza.com",
      BANKI_TRUSTED_PROXIES: "172.31.255.194",
    });
  });

  test("limits api to 128m and half a CPU, and web to 48m and a quarter, with the same hardening", async () => {
    const { services, networks } = await preview("blue");

    expect(services.api).toMatchObject({ ...HARDENING, cpus: 0.5, pids_limit: 128 });
    expect(megabytes(services.api?.mem_limit)).toBe(128);
    expect(services.web).toMatchObject({ ...HARDENING, cpus: 0.25, pids_limit: 64 });
    expect(megabytes(services.web?.mem_limit)).toBe(48);
    expect(networks.default?.internal).toBe(true);
  });

  test("labels every object with the Slug instead of a PR", async () => {
    const { services, networks, volumes } = await preview("blue");

    for (const labels of [
      services.api?.labels,
      services.web?.labels,
      networks.default?.labels,
      volumes?.["banki-data"]?.labels,
    ]) {
      expect(labels).toMatchObject({ "banki.preview.slug": "blue" });
      expect(labels).not.toHaveProperty("banki.preview.pr");
    }
  });
});

describe.skipIf(!hasDocker)("banki's long-lived template", () => {
  test("pulls the images by digest, and builds and publishes nothing", async () => {
    const { services } = await longLived("edge");

    expect(Object.keys(services).toSorted()).toEqual(["api", "web"]);
    expect(services.api?.image).toBe(`ghcr.io/dkomeza/banki-api@${DIGESTS.api}`);
    expect(services.web?.image).toBe(`ghcr.io/dkomeza/banki-web@${DIGESTS.web}`);
    for (const service of Object.values(services)) {
      expect(service).not.toHaveProperty("build");
      expect(service).not.toHaveProperty("ports");
    }
  });

  test("hardens both services, with the same limits for Edge and Production", async () => {
    for (const environment of ["edge", "production"]) {
      const { services } = await longLived(environment);

      expect(services.api).toMatchObject({
        ...HARDENING,
        tmpfs: ["/tmp"],
        cpus: 1,
        pids_limit: 128,
      });
      expect(megabytes(services.api?.mem_limit)).toBe(512);
      expect(services.web).toMatchObject({ ...HARDENING, cpus: 0.5, pids_limit: 64 });
      expect(megabytes(services.web?.mem_limit)).toBe(128);
    }
  });

  test("sets each installation's origin, a Release on Production only, and trusts only the Long-lived Newt", async () => {
    const edge = await longLived("edge");
    const production = await longLived("production");

    expect(edge.services.api?.environment).toEqual({
      ORIGIN: "https://edge.banki.dkomeza.com",
      RELEASE: "false",
    });
    expect(edge.services.web?.environment).toEqual({
      BANKI_ORIGIN: "https://edge.banki.dkomeza.com",
      BANKI_TRUSTED_PROXIES: "172.31.255.178",
    });
    expect(production.services.api?.environment).toEqual({
      ORIGIN: "https://banki.dkomeza.com",
      RELEASE: "true",
    });
  });

  test("reaches the internet, with only web on banki-long-lived and never banki-previews", async () => {
    const { services, networks } = await longLived("edge");

    expect(Object.keys(services.api?.networks ?? {})).toEqual(["default"]);
    expect(Object.keys(services.web?.networks ?? {}).toSorted()).toEqual([
      "banki-long-lived",
      "default",
    ]);
    expect(networks.default?.internal).toBeFalsy();
    expect(networks).not.toHaveProperty("banki-previews");
  });

  test("keeps the data in the installation's external volume, the one banki's own agent made", async () => {
    for (const environment of ["edge", "production"]) {
      const { services, volumes } = await longLived(environment);

      expect(services.api?.volumes).toEqual([
        expect.objectContaining({ type: "volume", source: "data", target: "/data" }),
      ]);
      expect(volumes?.data).toMatchObject({ name: `banki-${environment}-data`, external: true });
    }
  });

  test("labels the containers and the network as banki's own agent did", async () => {
    const { services, networks } = await longLived("edge");
    const labels = {
      "banki.long-lived.environment": "edge",
      "banki.long-lived.sha": SHA,
      "banki.long-lived.deployed-at": AT.toISOString(),
      "banki.long-lived.api-digest": DIGESTS.api,
      "banki.long-lived.web-digest": DIGESTS.web,
    };

    expect(services.api?.labels).toEqual(labels);
    expect(services.web?.labels).toEqual(labels);
    expect(networks.default?.labels).toEqual(labels);
  });
});
