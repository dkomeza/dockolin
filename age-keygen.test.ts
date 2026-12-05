import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { identityToRecipient } from "age-encryption";
import { bech32Decode, bech32Encode, generate, recipient } from "./age-keygen";
import { IDENTITY, lockSecrets, RECIPIENT, sealSecret } from "./agent/secrets-lock";
import { TEST_IDENTITY, TEST_RECIPIENT } from "./agent/test-secrets";

// bootstrap's key maker, with no package of its own, against age-encryption,
// which the agent decrypts with and the secrets workflow encrypts with.

const SCRIPT = join(import.meta.dir, "age-keygen.ts");

async function run(mode: string, stdin = "") {
  const proc = Bun.spawn(["bun", SCRIPT, mode], {
    stdin: new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("the key maker", () => {
  test("makes an identity whose recipient is the one age gives it", async () => {
    for (let round = 0; round < 5; round++) {
      const made = generate();

      expect(made.identity).toMatch(IDENTITY);
      expect(made.recipient).toMatch(RECIPIENT);
      expect(await identityToRecipient(made.identity)).toBe(made.recipient);
      expect(recipient(made.identity)).toBe(made.recipient);
    }
  });

  test("makes a key the agent decrypts with, from what the workflow encrypts to it", async () => {
    const made = generate();
    const binding = { repoId: 1, name: "A_SECRET" };
    const armored = await sealSecret(made.recipient, binding, "value");
    const read = lockSecrets({
      repoId: 1,
      lock: {
        kind: "lock",
        lock: { repoId: 1, recipient: made.recipient, secrets: { A_SECRET: armored } },
      },
      identity: () => made.identity,
    });

    expect(await read("A_SECRET")).toBe("value");
  });

  test("gives the test server's recipient", () => {
    expect(recipient(TEST_IDENTITY)).toBe(TEST_RECIPIENT);
  });

  test("refuses anything but an X25519 identity", () => {
    expect(() => recipient(TEST_RECIPIENT)).toThrow("not an age identity");
    expect(() => recipient(`${TEST_IDENTITY.slice(0, -1)}Q`)).toThrow("bad checksum");
  });

  test("encodes Bech32 as BIP 173's test vector has it", () => {
    expect(bech32Encode("a", new Uint8Array())).toBe("a12uel5l");
    expect(bech32Decode("a", "A12UEL5L")).toEqual(new Uint8Array());
  });

  test("prints a new identity and its recipient, or the recipient of one on stdin", async () => {
    const made = await run("generate");
    const [identity = "", printed = ""] = made.stdout.trim().split("\n");

    expect(made.exitCode).toBe(0);
    expect(identity).toMatch(IDENTITY);
    expect(await identityToRecipient(identity)).toBe(printed);
    expect((await run("recipient", `${identity}\n`)).stdout).toBe(`${printed}\n`);
  });

  test("fails on a bad identity without printing it", async () => {
    const broken = `${TEST_IDENTITY.slice(0, -1)}Q`;
    const result = await run("recipient", broken);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("age-keygen: bad checksum\n");
  });
});
