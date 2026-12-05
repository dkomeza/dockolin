import { createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";

// Makes the server's age key pair for bootstrap (BAN-122), with nothing but
// Bun's own node:crypto: bootstrap runs it in a digest-pinned Bun image with
// no network, so the host needs only bash, coreutils and Docker, and no
// package is installed. The key is X25519, encoded as age encodes it:
// Bech32, `AGE-SECRET-KEY-1…` for the identity and `age1…` for the
// recipient. age-keygen.test.ts checks both against age-encryption, which
// the agent decrypts with.
//
// Usage:
//   bun age-keygen.ts generate    prints a new identity, then its recipient
//   bun age-keygen.ts recipient   prints the recipient of the identity on stdin

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const IDENTITY_HRP = "age-secret-key-";
const RECIPIENT_HRP = "age";
/** PKCS #8's DER prefix of a raw X25519 private key. */
const PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");

function polymod(values: number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (const [index, generator] of GENERATOR.entries()) {
      if ((top >>> index) & 1) checksum ^= generator;
    }
  }
  return checksum;
}

/** The ASCII codes of a string. */
const codes = (text: string) => Array.from({ length: text.length }, (_, at) => text.charCodeAt(at));

const expand = (hrp: string) => [
  ...codes(hrp).map((code) => code >>> 5),
  0,
  ...codes(hrp).map((code) => code & 31),
];

/** `data` regrouped from `from`-bit words into `to`-bit words. */
function regroup(data: Iterable<number>, from: number, to: number, pad: boolean): number[] {
  let accumulator = 0;
  let bits = 0;
  const out: number[] = [];
  for (const value of data) {
    accumulator = (accumulator << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((accumulator >>> bits) & ((1 << to) - 1));
    }
  }
  if (pad && bits > 0) out.push((accumulator << (to - bits)) & ((1 << to) - 1));
  else if (!pad && (bits >= from || ((accumulator << (to - bits)) & ((1 << to) - 1)) !== 0)) {
    throw new Error("bad padding");
  }
  return out;
}

/** Bech32 (BIP 173) of `bytes` under `hrp`, lowercase, with no length limit, as age has it. */
export function bech32Encode(hrp: string, bytes: Uint8Array): string {
  const words = regroup(bytes, 8, 5, true);
  const checksum = polymod([...expand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const tail = Array.from({ length: 6 }, (_, index) => (checksum >>> (5 * (5 - index))) & 31);
  return `${hrp}1${[...words, ...tail].map((word) => CHARSET[word]).join("")}`;
}

/** The bytes of a Bech32 string under `hrp`, in either case, or an error. */
export function bech32Decode(hrp: string, text: string): Uint8Array {
  const lower = text.toLowerCase();
  if (lower !== text && text.toUpperCase() !== text) throw new Error("mixed case");
  const at = lower.lastIndexOf("1");
  if (lower.slice(0, at) !== hrp) throw new Error(`not ${hrp}`);
  const words = Array.from(lower.slice(at + 1), (char) => CHARSET.indexOf(char));
  if (words.length < 6 || words.includes(-1)) throw new Error("not Bech32");
  if (polymod([...expand(hrp), ...words]) !== 1) throw new Error("bad checksum");
  return Uint8Array.from(regroup(words.slice(0, -6), 5, 8, false));
}

/** The recipient, `age1…`, of a raw X25519 private key. */
function recipientOf(secret: Uint8Array): string {
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, secret]),
    format: "der",
    type: "pkcs8",
  });
  const x = createPublicKey(key).export({ format: "jwk" }).x;
  if (x === undefined) throw new Error("no public key");
  return bech32Encode(RECIPIENT_HRP, Buffer.from(x, "base64url"));
}

/** A new identity, `AGE-SECRET-KEY-1…`, and its recipient. */
export function generate(): { identity: string; recipient: string } {
  const d = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" }).d;
  if (d === undefined) throw new Error("no private key");
  const secret = Buffer.from(d, "base64url");
  return {
    identity: bech32Encode(IDENTITY_HRP, secret).toUpperCase(),
    recipient: recipientOf(secret),
  };
}

/** The recipient of an identity, `AGE-SECRET-KEY-1…`. */
export function recipient(identity: string): string {
  if (!identity.startsWith("AGE-SECRET-KEY-1")) throw new Error("not an age identity");
  const secret = bech32Decode(IDENTITY_HRP, identity);
  if (secret.length !== 32) throw new Error("not an X25519 identity");
  return recipientOf(secret);
}

if (import.meta.main) {
  const mode = process.argv[2];
  try {
    if (mode === "generate") {
      const made = generate();
      process.stdout.write(`${made.identity}\n${made.recipient}\n`);
    } else if (mode === "recipient") {
      const identity = (await new Response(Bun.stdin.stream()).text()).trim();
      process.stdout.write(`${recipient(identity)}\n`);
    } else {
      throw new Error("usage: bun age-keygen.ts generate|recipient");
    }
  } catch (error) {
    // Never the identity itself.
    process.stderr.write(`age-keygen: ${error instanceof Error ? error.message : "failed"}\n`);
    process.exit(1);
  }
}
