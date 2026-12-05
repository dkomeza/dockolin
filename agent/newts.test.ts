import { describe, expect, test } from "bun:test";
import {
  appsFromNewts,
  loopNetworks,
  NEWT_IMAGE,
  newtEnvFile,
  newtsCompose,
  type NetworksDeps,
} from "./newts";
import type { DockerNetwork } from "./subnets";
import { BANKI_ENTRY } from "./test-app";

// Each app's two networks and two Newts, as the agent brings them up for
// each app (BAN-113), on the subnets it picked for the app (BAN-120),
// labelled with the app and its repo, so the agent finds an app it no longer
// has from them (BAN-119). isolation.test.ts starts two apps' and checks that
// neither reaches the other's.

const POP = {
  name: "pop",
  repo: "dkomeza/pop",
  repoId: 202,
  subnets: { previews: "10.20.1.0/24", longLived: "10.20.2.0/24" },
};
const DIR = "/run/secrets/newts";

/** The names of the networks a Newts project makes. */
const named = (compose: ReturnType<typeof newtsCompose>) =>
  Object.values(compose.networks).flatMap((network) =>
    typeof network.name === "string" ? [network.name] : [],
  );

describe("an app's Newts", () => {
  const compose = newtsCompose(BANKI_ENTRY, DIR);

  test("make the app's Previews and long-lived networks, named after it, internal, on its subnets", () => {
    expect(compose.networks.previews).toEqual({
      name: "banki-previews",
      internal: true,
      ipam: { config: [{ subnet: "172.31.255.192/26", ip_range: "172.31.255.224/27" }] },
    });
    expect(compose.networks["long-lived"]).toEqual({
      name: "banki-long-lived",
      internal: true,
      ipam: { config: [{ subnet: "172.31.255.176/28", ip_range: "172.31.255.184/29" }] },
    });
  });

  test("put a Newt at .2 of each, outside the range Docker hands out, and on the tunnel out", () => {
    expect(compose.services.previews?.networks).toEqual({
      previews: { ipv4_address: "172.31.255.194" },
      tunnel: {},
    });
    expect(compose.services["long-lived"]?.networks).toEqual({
      "long-lived": { ipv4_address: "172.31.255.178" },
      tunnel: {},
    });
    expect(compose.networks.tunnel).toEqual({});
  });

  test("are hardened and pinned, with no socket, and their settings from their own env files", () => {
    for (const kind of ["previews", "long-lived"] as const) {
      const newt = compose.services[kind];
      expect(newt).toMatchObject({
        image: NEWT_IMAGE,
        read_only: true,
        tmpfs: ["/tmp"],
        security_opt: ["no-new-privileges:true"],
        cap_drop: ["ALL"],
        restart: "unless-stopped",
        env_file: [`/run/secrets/newts/banki-${kind}.env`],
        environment: {
          CONFIG_FILE: "/tmp/newt.json",
          DISABLE_SSH: "true",
          DISABLE_CLIENTS: "true",
        },
      });
      expect(newt).not.toHaveProperty("volumes");
      expect(newt).not.toHaveProperty("ports");
    }
    expect(NEWT_IMAGE).toMatch(/^fosrl\/newt:[0-9.]+@sha256:[0-9a-f]{64}$/);
  });

  test("are labelled with the app and its repo, which is how the agent finds an app it no longer has", () => {
    for (const kind of ["previews", "long-lived"] as const) {
      expect(compose.services[kind]?.labels).toEqual({
        "dockolin.app": "banki",
        "dockolin.repo-id": "101",
        "dockolin.repo": "dkomeza/banki",
      });
    }
  });

  test("of two apps share no network, subnet or env file", () => {
    const pop = newtsCompose(POP, DIR);

    expect(named(pop)).toEqual(["pop-previews", "pop-long-lived"]);
    expect(named(pop).filter((name) => named(compose).includes(name))).toEqual([]);
    expect(JSON.stringify(pop)).not.toContain("172.31.");
    expect(newtEnvFile(DIR, "pop", "previews")).toBe("/run/secrets/newts/pop-previews.env");
    expect(pop.services.previews?.env_file).toEqual(["/run/secrets/newts/pop-previews.env"]);
  });

  test("render a /24 an app's network already has unchanged, with the Newt at .2 and the upper half", () => {
    const old = newtsCompose(
      {
        name: "banki",
        repo: "dkomeza/banki",
        repoId: 101,
        subnets: { previews: "172.31.255.0/24", longLived: "172.31.254.0/24" },
      },
      DIR,
    );

    expect(old.networks.previews?.ipam).toEqual({
      config: [{ subnet: "172.31.255.0/24", ip_range: "172.31.255.128/25" }],
    });
    expect(old.services.previews?.networks).toMatchObject({
      previews: { ipv4_address: "172.31.255.2" },
    });
  });
});

describe("the apps on the server", () => {
  test("are each app with a Newt, by its labels, once each", () => {
    expect(
      appsFromNewts(
        "banki\t101\tdkomeza/banki\nbanki\t101\tdkomeza/banki\npop\t202\tdkomeza/Pop\n",
      ),
    ).toEqual([
      { name: "banki", repo: "dkomeza/banki", repoId: 101 },
      { name: "pop", repo: "dkomeza/Pop", repoId: 202 },
    ]);
  });

  test("leave out a label that isn't an app's name, a repo's ID or a repo", () => {
    expect(appsFromNewts("Bad\t1\tdkomeza/x\npop\t\tdkomeza/pop\nshop\t3\tnot-a-repo\n\n")).toEqual(
      [],
    );
  });
});

/** Docker's own networks, before any app's. */
const SERVER: DockerNetwork[] = [{ name: "bridge", subnets: ["172.17.0.0/16"] }];

/** A loop's dependencies, faked: `up` fails for the apps in `failing`; every call is recorded. */
function fakes(
  options: { networks?: DockerNetwork[] | Error; failing?: string[] } = {},
): NetworksDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    listNetworks: () =>
      options.networks instanceof Error
        ? Promise.reject(options.networks)
        : Promise.resolve(options.networks ?? SERVER),
    ensureNewts: ({ name, repo, subnets }) => {
      expect(repo).toBe(`dkomeza/${name}`);
      calls.push(`up ${name} ${subnets.previews} ${subnets.longLived}`);
      return options.failing?.includes(name) === true
        ? Promise.reject(new Error(`${name}-newts up exited 1: no`))
        : Promise.resolve();
    },
    log: (line) => {
      calls.push(`log ${line}`);
    },
  };
}

/** An app, as a loop hands it over: its name and repo. */
const entry = (name: string) => ({ name, repo: `dkomeza/${name}`, repoId: 1 });

describe("a loop's networks", () => {
  test("give two new apps different blocks, and bring each up on its own", async () => {
    const deps = fakes();
    const networksOf = await loopNetworks(deps);

    expect(await networksOf(entry("pop"))).toEqual({
      subnets: { previews: "172.31.255.192/26", longLived: "172.31.255.176/28" },
    });
    expect(await networksOf(entry("shop"))).toEqual({
      subnets: { previews: "172.31.255.64/26", longLived: "172.31.255.160/28" },
    });
    expect(deps.calls.filter((call) => call.startsWith("up"))).toEqual([
      "up pop 172.31.255.192/26 172.31.255.176/28",
      "up shop 172.31.255.64/26 172.31.255.160/28",
    ]);
  });

  test("keep an app's blocks claimed when its up fails, so the next app doesn't get them", async () => {
    const deps = fakes({ failing: ["pop"] });
    const networksOf = await loopNetworks(deps);

    expect(await networksOf(entry("pop"))).toEqual({
      waits:
        "pop: couldn't bring up its networks and Newts, so its deploys wait: pop-newts up exited 1: no",
    });
    expect(await networksOf(entry("shop"))).toEqual({
      subnets: { previews: "172.31.255.64/26", longLived: "172.31.255.160/28" },
    });
  });

  test("log a network made on a new block only once up made it, and only for that network", async () => {
    const deps = fakes({
      networks: [...SERVER, { name: "pop-previews", subnets: ["172.31.255.192/26"] }],
      failing: ["shop"],
    });
    const networksOf = await loopNetworks(deps);

    await networksOf(entry("pop"));
    await networksOf(entry("shop"));

    expect(deps.calls).toEqual([
      "up pop 172.31.255.192/26 172.31.255.176/28",
      "log pop: made pop-long-lived on 172.31.255.176/28, a block of its own",
      "up shop 172.31.255.64/26 172.31.255.160/28",
    ]);
  });

  test("log nothing for an app whose networks both exist", async () => {
    const deps = fakes({
      networks: [
        ...SERVER,
        { name: "banki-previews", subnets: ["172.31.255.0/24"] },
        { name: "banki-long-lived", subnets: ["172.31.254.0/24"] },
      ],
    });

    expect(await (await loopNetworks(deps))(entry("banki"))).toEqual({
      subnets: { previews: "172.31.255.0/24", longLived: "172.31.254.0/24" },
    });
    expect(deps.calls).toEqual(["up banki 172.31.255.0/24 172.31.254.0/24"]);
  });

  test("make every app wait, bringing nothing up, when Docker's networks can't be listed", async () => {
    const deps = fakes({ networks: new Error("docker network ls exited 1: daemon down") });
    const networksOf = await loopNetworks(deps);

    for (const app of ["pop", "shop"]) {
      expect(await networksOf(entry(app))).toEqual({
        waits: `${app}: couldn't bring up its networks and Newts, so its deploys wait: couldn't list Docker's networks: docker network ls exited 1: daemon down`,
      });
    }
    expect(deps.calls).toEqual([]);
  });
});
