import { describe, expect, test } from "bun:test";
import {
  assignableRange,
  type DockerNetwork,
  newtAddress,
  overlaps,
  parseNetworks,
  pickBlock,
  RESERVED_RANGE,
  room,
  subnetsFor,
  tooSmall,
} from "./subnets";

// The agent picks each app's two subnets itself (BAN-120), from a range kept
// for apps' networks, and reads them back from Docker once the networks
// exist: the networks are the record, and nothing else is.

/** A Docker network on the server. */
const network = (name: string, ...subnets: string[]): DockerNetwork => ({ name, subnets });

/** What a server has before any app's networks: Docker's own, and the agent's. */
const SERVER = [
  network("bridge", "172.17.0.0/16"),
  network("host"),
  network("none"),
  network("dockolin_default", "172.18.0.0/16", "fd00:1::/64"),
];

describe("an app's Newt and Docker's range", () => {
  test("put the Newt at .2, below the upper half Docker hands out, whatever the prefix", () => {
    expect(newtAddress("172.31.255.0/24")).toBe("172.31.255.2");
    expect(assignableRange("172.31.255.0/24")).toBe("172.31.255.128/25");
    expect(newtAddress("172.31.255.192/26")).toBe("172.31.255.194");
    expect(assignableRange("172.31.255.192/26")).toBe("172.31.255.224/27");
    expect(newtAddress("172.31.255.176/28")).toBe("172.31.255.178");
    expect(assignableRange("172.31.255.176/28")).toBe("172.31.255.184/29");
    expect(newtAddress("10.0.0.0/16")).toBe("10.0.0.2");
    expect(assignableRange("10.0.0.0/16")).toBe("10.0.128.0/17");
  });

  test("leave room for half the block, less the gateway and broadcast Docker takes from it", () => {
    expect(room("172.31.255.0/24")).toBe(126);
    expect(room("172.31.255.192/26")).toBe(30);
    expect(room("172.31.255.176/28")).toBe(6);
  });

  test("refuse a subnet that isn't an IPv4 block with room for a Newt below the upper half", () => {
    for (const subnet of [
      "172.31.255.5/24",
      "172.31.255.0/30",
      "fd00::/64",
      "nonsense",
      "1.2.3/24",
    ]) {
      expect(() => newtAddress(subnet)).toThrow(subnet);
    }
  });
});

describe("two subnets", () => {
  test("overlap when either holds any address of the other", () => {
    expect(overlaps("172.31.0.0/16", "172.31.255.192/26")).toBe(true);
    expect(overlaps("172.31.255.192/26", "172.31.0.0/16")).toBe(true);
    expect(overlaps("172.31.255.192/26", "172.31.255.192/26")).toBe(true);
    expect(overlaps("172.31.255.192/26", "172.31.255.128/26")).toBe(false);
    expect(overlaps("172.31.255.176/28", "172.31.255.192/26")).toBe(false);
    expect(overlaps("172.31.255.0/24", "172.31.255.176/28")).toBe(true);
    expect(overlaps("10.0.0.0/8", "172.31.0.0/16")).toBe(false);
  });

  test("never overlap an IPv6 one", () => {
    expect(overlaps("fd00::/64", "172.31.0.0/16")).toBe(false);
  });
});

describe("picking a block", () => {
  test("takes it from the top of the reserved range", () => {
    expect(RESERVED_RANGE).toBe("172.31.0.0/16");
    expect(pickBlock(26, [])).toBe("172.31.255.192/26");
    expect(pickBlock(28, [])).toBe("172.31.255.240/28");
  });

  test("skips every block that overlaps a subnet already taken", () => {
    expect(pickBlock(26, ["172.31.255.192/26"])).toBe("172.31.255.128/26");
    expect(pickBlock(28, ["172.31.255.192/26"])).toBe("172.31.255.176/28");
    expect(pickBlock(26, ["172.31.255.0/24", "172.31.254.200/30"])).toBe("172.31.254.128/26");
  });

  test("finds nothing when the range is full", () => {
    expect(pickBlock(26, ["172.31.0.0/16"])).toBeUndefined();
    expect(pickBlock(28, ["172.16.0.0/12"])).toBeUndefined();
  });
});

describe("an app's subnets", () => {
  test("are a /26 and a /28 from the top of the range when it has neither network", () => {
    expect(subnetsFor("pop", SERVER, [])).toEqual({
      subnets: { previews: "172.31.255.192/26", longLived: "172.31.255.176/28" },
      picked: ["previews", "longLived"],
    });
  });

  test("never overlap any Docker network on the server, nor each other", () => {
    const server = [
      ...SERVER,
      network("homelab", "172.31.255.0/24"),
      network("other", "172.31.254.128/25"),
    ];
    const { subnets } = subnetsFor("pop", server, []);

    expect(subnets).toEqual({ previews: "172.31.254.64/26", longLived: "172.31.254.48/28" });
    for (const subnet of [subnets.previews, subnets.longLived]) {
      for (const other of server.flatMap((found) => found.subnets)) {
        expect(overlaps(subnet, other)).toBe(false);
      }
    }
    expect(overlaps(subnets.previews, subnets.longLived)).toBe(false);
  });

  test("are read back from its networks when they exist, whatever their size", () => {
    const server = [
      ...SERVER,
      network("banki-previews", "172.31.255.0/24"),
      network("banki-long-lived", "172.31.254.0/24"),
    ];

    expect(subnetsFor("banki", server, [])).toEqual({
      subnets: { previews: "172.31.255.0/24", longLived: "172.31.254.0/24" },
      picked: [],
    });
  });

  test("keep the one network that exists, and pick a block only for the other", () => {
    const previewsOnly = [...SERVER, network("pop-previews", "172.31.255.192/26")];
    expect(subnetsFor("pop", previewsOnly, [])).toEqual({
      subnets: { previews: "172.31.255.192/26", longLived: "172.31.255.176/28" },
      picked: ["longLived"],
    });

    const longLivedOnly = [...SERVER, network("pop-long-lived", "172.31.255.240/28")];
    expect(subnetsFor("pop", longLivedOnly, [])).toEqual({
      subnets: { previews: "172.31.255.128/26", longLived: "172.31.255.240/28" },
      picked: ["previews"],
    });
  });

  test("of two new apps in one loop never share a block", () => {
    const first = subnetsFor("pop", SERVER, []);
    const second = subnetsFor("shop", SERVER, [first.subnets.previews, first.subnets.longLived]);

    expect(second.subnets).toEqual({
      previews: "172.31.255.64/26",
      longLived: "172.31.255.160/28",
    });
    for (const a of Object.values(first.subnets)) {
      for (const b of Object.values(second.subnets)) expect(overlaps(a, b)).toBe(false);
    }
  });

  test("ignore another app's networks by name: only its own are its", () => {
    const server = [...SERVER, network("popx-previews", "172.31.255.192/26")];

    expect(subnetsFor("pop", server, []).picked).toEqual(["previews", "longLived"]);
  });

  test("say so when the range has no block left", () => {
    expect(() => subnetsFor("pop", [network("everything", "172.16.0.0/12")], [])).toThrow(
      "no /26 is free in 172.31.0.0/16 for pop-previews",
    );
  });

  test("name what else holds the range when it has no block left, so the cause shows", () => {
    const server = [
      ...SERVER,
      network("banki-previews", "172.31.255.0/24"),
      network("banki-long-lived", "172.31.254.0/24"),
      network("banki-pr-12_default", "172.31.0.0/16"),
      network("homelab", "172.31.128.0/20", "fd00:2::/64"),
    ];

    expect(() => subnetsFor("pop", server, [])).toThrow(
      "no /26 is free in 172.31.0.0/16 for pop-previews: banki-pr-12_default holds 172.31.0.0/16, homelab holds 172.31.128.0/20, though the range is kept for apps' networks (docs/deploy-config.md#each-apps-subnets)",
    );
  });

  test("blame no app's own network when the apps' networks fill the range", () => {
    const full = Array.from({ length: 256 }, (_, index) =>
      network(`app${index}-previews`, `172.31.${index}.0/24`),
    );

    let message = "";
    try {
      subnetsFor("pop", [...SERVER, ...full], []);
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("no /26 is free in 172.31.0.0/16 for pop-previews");
    expect(message).not.toContain("holds");
  });

  test("say so when its network has no IPv4 subnet to read back", () => {
    expect(() => subnetsFor("pop", [network("pop-previews", "fd00::/64")], [])).toThrow(
      "pop-previews has no IPv4 subnet",
    );
  });
});

describe("whether containers fit a network", () => {
  test("is fine up to its room, and says by how much they don't past it", () => {
    expect(tooSmall("pop-long-lived", "172.31.255.176/28", 6, "its installations")).toBeUndefined();
    expect(tooSmall("pop-long-lived", "172.31.255.176/28", 7, "its installations")).toBe(
      "pop-long-lived, on 172.31.255.176/28, has room for 6 containers, but its installations need 7",
    );
  });
});

describe("Docker's networks", () => {
  test("are read from `docker network inspect`, with every subnet each has", () => {
    expect(
      parseNetworks([
        { Name: "bridge", IPAM: { Config: [{ Subnet: "172.17.0.0/16", Gateway: "172.17.0.1" }] } },
        { Name: "host", IPAM: { Config: null } },
        { Name: "none", IPAM: { Config: [] } },
        { Name: "dual", IPAM: { Config: [{ Subnet: "172.18.0.0/16" }, { Subnet: "fd00::/64" }] } },
      ]),
    ).toEqual([
      network("bridge", "172.17.0.0/16"),
      network("host"),
      network("none"),
      network("dual", "172.18.0.0/16", "fd00::/64"),
    ]);
  });

  test("refuse output that isn't a list of networks", () => {
    expect(() => parseNetworks({})).toThrow();
    expect(() => parseNetworks([{ IPAM: {} }])).toThrow();
  });
});
