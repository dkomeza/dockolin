import { armor, Decrypter, Encrypter, identityToRecipient } from "age-encryption";
import { SECRET_NAME } from "./app-config";
import type { ReadSecret } from "./app";
import { isRecord } from "./parse";

// An app's seed secrets, such as its Preview User's Password, are GitHub
// Actions secrets of its repo (BAN-122). The GitHub App can't read their
// values, so the app's secrets workflow (.github/workflows/secrets.yml)
// relays them: it encrypts each one that the deploy config names with age, to
// the server's key, into the secrets lock on the app's `main`. The agent
// reads the lock at the commit it read the config at, and decrypts a value in
// memory only when a command needs it. Nothing of it is ever written to disk.
//
// Each plaintext binds the value to the repo's numeric ID and the secret's
// name, so a ciphertext copied into another repo's lock, or under another
// name, is refused. The workflow's encrypt step runs this same file, so what
// it seals is what the agent opens.

/** Where an app keeps its secrets lock on `main`, beside its deploy config. */
export const SECRETS_LOCK_PATH = ".dockolin/secrets.lock.yaml";

/** The lock's format, and its plaintexts'. */
const VERSION = 1;

/** An age X25519 recipient, the server's public key: `age1…`. */
export const RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;
/** An age X25519 identity, the server's private key: `AGE-SECRET-KEY-1…`. */
export const IDENTITY = /^AGE-SECRET-KEY-1[02-9AC-HJ-NP-Z]{58}$/;

const ARMOR_BEGIN = "-----BEGIN AGE ENCRYPTED FILE-----";

/** What's wrong with an app's secrets lock, or one of its secrets; names only, never a value. */
export class SecretsLockError extends Error {
  override name = "SecretsLockError";
}

/**
 * The lock: the repo whose secrets it holds, by its numeric ID, the
 * recipient it was encrypted to, and each secret's armored ciphertext by
 * name. Each plaintext binds its repo too: the ID out here only lets the
 * workflow and the agent see a lock of another repo without decrypting it.
 */
export type SecretsLock = { repoId: number; recipient: string; secrets: Record<string, string> };

/** What a ciphertext's plaintext binds the value to. */
export type Binding = { repoId: number; name: string };

/** The lock as `main` has it: missing, refused (why), or read. */
export type LockOnMain =
  | { kind: "missing" }
  | { kind: "refused"; why: string }
  | { kind: "lock"; lock: SecretsLock };

/** The lock, from its YAML text, or a {@link SecretsLockError} saying what is wrong. */
export function parseSecretsLock(text: string): SecretsLock {
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (error) {
    throw new SecretsLockError(`it isn't YAML: ${errorText(error)}`);
  }
  if (!isRecord(parsed)) throw new SecretsLockError("expected a mapping");
  const unknown = Object.keys(parsed).filter(
    (key) => !["version", "repoId", "recipient", "secrets"].includes(key),
  );
  if (unknown.length > 0) throw new SecretsLockError(`unknown keys ${unknown.join(", ")}`);
  if (parsed.version !== VERSION) {
    throw new SecretsLockError(
      `version ${JSON.stringify(parsed.version)} isn't ${VERSION}, the one this agent reads`,
    );
  }
  const { repoId, recipient } = parsed;
  if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0) {
    throw new SecretsLockError("repoId: expected the repo's numeric ID");
  }
  if (typeof recipient !== "string" || !RECIPIENT.test(recipient)) {
    throw new SecretsLockError("recipient: expected an age recipient, age1…");
  }
  const secrets = parsed.secrets ?? {};
  if (!isRecord(secrets)) throw new SecretsLockError("secrets: expected a mapping");
  const found: Record<string, string> = {};
  for (const [name, armored] of Object.entries(secrets)) {
    if (!SECRET_NAME.test(name)) {
      throw new SecretsLockError(`secrets: ${JSON.stringify(name)} isn't a secret's name`);
    }
    if (typeof armored !== "string" || !armored.trimStart().startsWith(ARMOR_BEGIN)) {
      throw new SecretsLockError(`secrets.${name}: expected an armored age ciphertext`);
    }
    found[name] = armored;
  }
  return { repoId, recipient, secrets: found };
}

/** The lock's YAML text, its secrets sorted by name, so an unchanged lock writes the same bytes. */
export function formatSecretsLock(lock: SecretsLock): string {
  const names = Object.keys(lock.secrets).toSorted();
  const lines = [
    "# dockolin's secrets lock: each GitHub Actions secret that .dockolin/deploy.yaml",
    "# names, encrypted with age to the server's key. Written by dockolin's secrets",
    "# workflow: run it again rather than editing this file.",
    `version: ${VERSION}`,
    `repoId: ${lock.repoId}`,
    `recipient: ${lock.recipient}`,
    names.length === 0 ? "secrets: {}" : "secrets:",
  ];
  for (const name of names) {
    lines.push(`  ${name}: |`);
    const armored = lock.secrets[name] ?? "";
    for (const line of armored.trim().split("\n")) lines.push(`    ${line.trim()}`);
  }
  return `${lines.join("\n")}\n`;
}

/** `value`, bound to `binding`, encrypted to `recipient` and armored. */
export async function sealSecret(
  recipient: string,
  binding: Binding,
  value: string,
): Promise<string> {
  if (!RECIPIENT.test(recipient)) {
    throw new SecretsLockError(`${JSON.stringify(recipient)} isn't an age recipient, age1…`);
  }
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const plaintext = JSON.stringify({
    v: VERSION,
    repoId: binding.repoId,
    name: binding.name,
    value,
  });
  return armor.encode(await encrypter.encrypt(plaintext));
}

/**
 * The value `armored` holds, decrypted with `identity`, refused unless its
 * plaintext is bound to `binding`: this repo, and this name.
 */
export async function openSecret(
  identity: string,
  armored: string,
  binding: Binding,
): Promise<string> {
  const where = `${binding.name} in ${SECRETS_LOCK_PATH}`;
  let text: string;
  try {
    const decrypter = new Decrypter();
    decrypter.addIdentity(identity);
    text = await decrypter.decrypt(armor.decode(armored), "text");
  } catch (error) {
    throw new SecretsLockError(
      `couldn't decrypt ${where}: ${errorText(error)}: run the secrets workflow`,
    );
  }
  let plain: unknown;
  try {
    plain = JSON.parse(text);
  } catch {
    plain = undefined;
  }
  if (
    !isRecord(plain) ||
    plain.v !== VERSION ||
    typeof plain.repoId !== "number" ||
    typeof plain.name !== "string" ||
    typeof plain.value !== "string"
  ) {
    throw new SecretsLockError(`${where} isn't a dockolin secret: run the secrets workflow`);
  }
  if (plain.repoId !== binding.repoId || plain.name !== binding.name) {
    throw new SecretsLockError(
      `${where} was encrypted as repo ${plain.repoId}'s ${plain.name}, not repo ${binding.repoId}'s ${binding.name}: run the secrets workflow`,
    );
  }
  return plain.value;
}

/**
 * Reads an app's secrets from its lock, as its commands need them, each
 * decrypted with the server's identity, which is read on every use like the
 * agent's other secrets. Every failure is a {@link SecretsLockError} that
 * names what is wrong and never holds a value.
 */
export function lockSecrets(options: {
  repoId: number;
  lock: LockOnMain;
  identity: () => string;
}): ReadSecret {
  const { repoId, lock } = options;
  return async (name) => {
    if (lock.kind === "refused") {
      throw new SecretsLockError(
        `${SECRETS_LOCK_PATH} is refused: ${lock.why}: run the secrets workflow`,
      );
    }
    const armored = lock.kind === "lock" ? lock.lock.secrets[name] : undefined;
    if (lock.kind === "missing" || armored === undefined) {
      throw new SecretsLockError(`${name} isn't in ${SECRETS_LOCK_PATH}: run the secrets workflow`);
    }
    if (lock.lock.repoId !== repoId) {
      throw new SecretsLockError(
        `${SECRETS_LOCK_PATH} is repo ${lock.lock.repoId}'s, not this repo's (${repoId}): run the secrets workflow`,
      );
    }
    const identity = options.identity();
    const own = await identityToRecipient(identity);
    if (lock.lock.recipient !== own) {
      throw new SecretsLockError(
        `${SECRETS_LOCK_PATH} is encrypted to another key: run the secrets workflow with this server's recipient, ${own}`,
      );
    }
    return openSecret(identity, armored, { repoId, name });
  };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
