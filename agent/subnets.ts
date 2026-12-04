import { newtsNames } from "./naming";
import { asArray, asObject, asString, isRecord } from "./parse";

// Each app's two subnets (BAN-120): the agent picks them, and nothing else
// records them. `<app>-newts` creates the app's two networks, and from then
// on Docker holds their subnets: the agent reads each network's back and
// renders it unchanged, so an app keeps its subnets across restarts and
// re-renders. Only a missing network gets a new block.
//
// New blocks come from a range kept for apps' networks, from the top down,
// skipping any block that overlaps a subnet of any Docker network on the
// server. Host routes aren't checked. Each app gets a /26 for its Previews
// network and a /28 for its long-lived network. On either, its Newt is at
// `.2`, and Docker hands out only the upper half, so after a reboot no
// container that starts before the Newt can take its address.

/** The range apps' networks are taken from. Keep it out of every other network on the server. */
export const RESERVED_RANGE = "172.31.0.0/16";

/** The size of each of an app's networks: 64 addresses for its Previews', 16 for its installations'. */
export const PREFIXES = { previews: 26, longLived: 28 } as const;

export type NetworkKind = keyof typeof PREFIXES;

/** An app's two subnets, one per network: `<app>-previews` and `<app>-long-lived`. */
export type Subnets = Record<NetworkKind, string>;

/** A Docker network on the server, with every subnet it has, IPv6 ones included. */
export type DockerNetwork = { name: string; subnets: string[] };

/** An IPv4 block: its first address, as a number, and its prefix length. */
type Block = { base: number; prefix: number };

const IPV4_CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

const sizeOf = (prefix: number) => 2 ** (32 - prefix);

/** The block `subnet` is, or undefined when it isn't an IPv4 block, such as an IPv6 one. */
function parse(subnet: string): Block | undefined {
  const match = IPV4_CIDR.exec(subnet);
  if (match === null) return undefined;
  const octets = match.slice(1, 5).map(Number);
  const prefix = Number(match[5]);
  if (octets.some((octet) => octet > 255) || prefix > 32) return undefined;
  const base = octets.reduce((sum, octet) => sum * 256 + octet, 0);
  // Its first address, so a block given by any of its addresses can't be.
  if (base % sizeOf(prefix) !== 0) return undefined;
  return { base, prefix };
}

const addressOf = (value: number) =>
  [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");

const format = ({ base, prefix }: Block) => `${addressOf(base)}/${prefix}`;

/**
 * An app's network's block: one with room for its Newt at `.2` below the
 * upper half, which is a /29 or larger. Throws on anything else.
 */
function appBlock(subnet: string): Block {
  const block = parse(subnet);
  if (block === undefined || block.prefix > 29) {
    throw new Error(
      `${subnet} isn't an IPv4 block of 8 addresses or more, with room for a Newt at .2`,
    );
  }
  return block;
}

/** The app's Newt's fixed address on a network of its: `.2` of the block. */
export const newtAddress = (subnet: string) => addressOf(appBlock(subnet).base + 2);

/** The addresses Docker hands out on a network of the app's: the upper half, so none is ever its Newt's. */
export function assignableRange(subnet: string): string {
  const { base, prefix } = appBlock(subnet);
  return format({ base: base + sizeOf(prefix) / 2, prefix: prefix + 1 });
}

/**
 * How many containers Docker can place on a network of the app's: the upper
 * half, less its first address, which Docker takes for the gateway, and its
 * last, the block's broadcast address. 30 on a /26, 6 on a /28.
 */
export const room = (subnet: string) => sizeOf(appBlock(subnet).prefix) / 2 - 2;

/** Whether two subnets share any address. An IPv6 one shares none with an IPv4 one. */
export function overlaps(a: string, b: string): boolean {
  const first = parse(a);
  const second = parse(b);
  if (first === undefined || second === undefined) return false;
  return (
    first.base < second.base + sizeOf(second.prefix) &&
    second.base < first.base + sizeOf(first.prefix)
  );
}

/**
 * The highest block of `prefix` in `range` that overlaps none of `taken`, or
 * undefined when every one does.
 */
export function pickBlock(
  prefix: number,
  taken: string[],
  range = RESERVED_RANGE,
): string | undefined {
  const within = parse(range);
  if (within === undefined) throw new Error(`${range} isn't an IPv4 block`);
  const size = sizeOf(prefix);
  for (let base = within.base + sizeOf(within.prefix) - size; base >= within.base; base -= size) {
    const block = format({ base, prefix });
    if (!taken.some((subnet) => overlaps(block, subnet))) return block;
  }
  return undefined;
}

/** An app's own network, which the range is kept for: `<app>-previews` or `<app>-long-lived`. */
const APP_NETWORK = /^[a-z][a-z0-9]{0,29}-(?:previews|long-lived)$/;

/**
 * What holds part of the range but isn't an app's network, such as a
 * Preview's default network that Docker's default address pools put there:
 * `banki-pr-12_default holds 172.31.0.0/16`.
 */
const intruders = (networks: DockerNetwork[]) =>
  networks
    .filter((network) => !APP_NETWORK.test(network.name))
    .flatMap((network) =>
      network.subnets
        .filter((subnet) => overlaps(subnet, RESERVED_RANGE))
        .map((subnet) => `${network.name} holds ${subnet}`),
    );

/**
 * The app's two subnets: each of its networks' own when the network exists,
 * and otherwise a new block, clear of every Docker network on the server, of
 * `claimed` (the blocks picked for other apps this loop) and of its other
 * network. `picked` names the networks that got a new block. Throws when the
 * range has no block left, or a network of the app's has no IPv4 subnet.
 */
export function subnetsFor(
  app: string,
  networks: DockerNetwork[],
  claimed: string[],
): { subnets: Subnets; picked: NetworkKind[] } {
  const names = newtsNames(app);
  const nameOf: Subnets = { previews: names.previewsNetwork, longLived: names.longLivedNetwork };
  const taken = [...networks.flatMap((network) => network.subnets), ...claimed];
  const subnets: Partial<Subnets> = {};
  // The existing ones first, so a new block keeps clear of them.
  for (const kind of ["previews", "longLived"] as const) {
    const existing = networks.find((network) => network.name === nameOf[kind]);
    if (existing === undefined) continue;
    const subnet = existing.subnets.find((found) => parse(found) !== undefined);
    if (subnet === undefined) throw new Error(`${nameOf[kind]} has no IPv4 subnet`);
    subnets[kind] = subnet;
  }
  const picked: NetworkKind[] = [];
  for (const kind of ["previews", "longLived"] as const) {
    if (subnets[kind] !== undefined) continue;
    const block = pickBlock(PREFIXES[kind], [...taken, ...Object.values(subnets)]);
    if (block === undefined) {
      const holders = intruders(networks);
      throw new Error(
        `no /${PREFIXES[kind]} is free in ${RESERVED_RANGE} for ${nameOf[kind]}${holders.length === 0 ? "" : `: ${holders.join(", ")}, though the range is kept for apps' networks (docs/deploy-config.md#each-apps-subnets)`}`,
      );
    }
    subnets[kind] = block;
    picked.push(kind);
  }
  const { previews = "", longLived = "" } = subnets;
  return { subnets: { previews, longLived }, picked };
}

/**
 * Why `containers` containers don't fit on `network`, on `subnet`, or
 * undefined when they do. `of` says whose containers they are.
 */
export function tooSmall(
  network: string,
  subnet: string,
  containers: number,
  of: string,
): string | undefined {
  const fits = room(subnet);
  if (containers <= fits) return undefined;
  return `${network}, on ${subnet}, has room for ${fits} containers, but ${of} need ${containers}`;
}

/** Every network, from `docker network inspect`'s JSON. */
export function parseNetworks(json: unknown): DockerNetwork[] {
  return asArray(json, "docker network inspect").map((value, index) => {
    const at = `docker network inspect[${index}]`;
    const network = asObject(value, at);
    const ipam = isRecord(network.IPAM) ? network.IPAM : {};
    const config = Array.isArray(ipam.Config) ? ipam.Config : [];
    return {
      name: asString(network.Name, `${at}.Name`),
      subnets: config.flatMap((entry) =>
        isRecord(entry) && typeof entry.Subnet === "string" ? [entry.Subnet] : [],
      ),
    };
  });
}
