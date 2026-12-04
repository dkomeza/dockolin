import { describe, expect, test } from "bun:test";
import { NEWT_IMAGE, newtEnvFile, newtsCompose } from "./newts";
import { BANKI_ENTRY } from "./test-app";

// Each app's two networks and two Newts, as the agent brings them up from
// the app's line in the server's list of apps (BAN-113), on the subnets it
// picked for the app (BAN-120). isolation.test.ts starts two apps' and
// checks that neither reaches the other's.

const POP = {
  name: "pop",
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
      { name: "banki", subnets: { previews: "172.31.255.0/24", longLived: "172.31.254.0/24" } },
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
