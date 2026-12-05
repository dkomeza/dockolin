import { describe, expect, test } from "bun:test";
import {
  formatSecretsLock,
  type LockOnMain,
  lockSecrets,
  openSecret,
  parseSecretsLock,
  sealSecret,
  SecretsLockError,
} from "./secrets-lock";
import {
  OTHER_IDENTITY,
  OTHER_RECIPIENT,
  TEST_IDENTITY,
  TEST_RECIPIENT,
  TEST_REPO_ID,
  VECTOR,
} from "./test-secrets";

const binding = { repoId: TEST_REPO_ID, name: VECTOR.name };

/** The error a promise rejects with, as its message. */
const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SecretsLockError) return error.message;
    throw error;
  }
  return "resolved";
};

/** Why parseSecretsLock refuses `text`, or "accepted". */
const refusal = (text: string) => {
  try {
    parseSecretsLock(text);
  } catch (error) {
    if (error instanceof SecretsLockError) return error.message;
    throw error;
  }
  return "accepted";
};

/** The test app's secrets, read from `lock` with the test server's identity. */
const read = (lock: LockOnMain) =>
  lockSecrets({ repoId: TEST_REPO_ID, lock, identity: () => TEST_IDENTITY });

/** A lock of the test vector, encrypted to `recipient`. */
const locked = (recipient = TEST_RECIPIENT): LockOnMain => ({
  kind: "lock",
  lock: { repoId: TEST_REPO_ID, recipient, secrets: { [VECTOR.name]: VECTOR.armored } },
});

describe("a sealed secret", () => {
  test("opens the fixed test vector, which every version must still read", async () => {
    expect(await openSecret(TEST_IDENTITY, VECTOR.armored, binding)).toBe(VECTOR.value);
  });

  test("opens what it seals, a multi-line value included", async () => {
    const value = "line one\nline two: $HOME 'quoted' \"too\"\n";
    const armored = await sealSecret(TEST_RECIPIENT, binding, value);

    expect(armored).toStartWith("-----BEGIN AGE ENCRYPTED FILE-----\n");
    expect(armored).not.toContain("line one");
    expect(await openSecret(TEST_IDENTITY, armored, binding)).toBe(value);
  });

  test("refuses one bound to another repo or another name", async () => {
    expect(
      await rejection(openSecret(TEST_IDENTITY, VECTOR.armored, { ...binding, repoId: 7 })),
    ).toBe(
      `${VECTOR.name} in .dockolin/secrets.lock.yaml was encrypted as repo ${TEST_REPO_ID}'s ${VECTOR.name}, not repo 7's ${VECTOR.name}: run the secrets workflow`,
    );
    expect(
      await rejection(openSecret(TEST_IDENTITY, VECTOR.armored, { ...binding, name: "OTHER" })),
    ).toContain(`was encrypted as repo ${TEST_REPO_ID}'s ${VECTOR.name}, not repo`);
  });

  test("refuses one it can't decrypt, without saying any value", async () => {
    const message = await rejection(openSecret(OTHER_IDENTITY, VECTOR.armored, binding));
    expect(message).toStartWith(`couldn't decrypt ${VECTOR.name} in .dockolin/secrets.lock.yaml`);
    expect(message).not.toContain(VECTOR.value);
  });

  test("refuses a recipient that isn't age's", async () => {
    expect(await rejection(sealSecret("age1nope", binding, "x"))).toContain(
      "isn't an age recipient",
    );
  });
});

describe("the lock file", () => {
  const lock = {
    repoId: TEST_REPO_ID,
    recipient: TEST_RECIPIENT,
    secrets: { [VECTOR.name]: VECTOR.armored, A_FIRST: VECTOR.armored },
  };

  test("reads back what it writes, sorted by name", () => {
    const text = formatSecretsLock(lock);

    expect(text).toStartWith("# dockolin's secrets lock");
    expect(text).toContain(
      `version: 1\nrepoId: ${TEST_REPO_ID}\nrecipient: ${TEST_RECIPIENT}\nsecrets:\n  A_FIRST: |\n`,
    );
    expect(text.indexOf("A_FIRST")).toBeLessThan(text.indexOf(VECTOR.name));
    expect(parseSecretsLock(text)).toEqual(lock);
    expect(formatSecretsLock(parseSecretsLock(text))).toBe(text);
  });

  test("writes an empty one", () => {
    const text = formatSecretsLock({
      repoId: TEST_REPO_ID,
      recipient: TEST_RECIPIENT,
      secrets: {},
    });
    expect(text).toEndWith("secrets: {}\n");
    expect(parseSecretsLock(text)).toEqual({
      repoId: TEST_REPO_ID,
      recipient: TEST_RECIPIENT,
      secrets: {},
    });
  });

  test("refuses anything else", () => {
    const head = `version: 1\nrepoId: ${TEST_REPO_ID}\nrecipient: ${TEST_RECIPIENT}\n`;
    expect(refusal("version: [")).toContain("isn't YAML");
    expect(refusal("- a")).toBe("expected a mapping");
    expect(refusal(`${head}extra: 1\n`)).toBe("unknown keys extra");
    expect(refusal(`version: 2\nrecipient: ${TEST_RECIPIENT}\n`)).toBe(
      "version 2 isn't 1, the one this agent reads",
    );
    expect(refusal(`version: 1\nrepoId: ${TEST_REPO_ID}\nrecipient: age1x\n`)).toBe(
      "recipient: expected an age recipient, age1…",
    );
    for (const repoId of ["", "repoId: x\n", "repoId: 0\n", "repoId: 1.5\n"]) {
      expect(refusal(`version: 1\n${repoId}recipient: ${TEST_RECIPIENT}\n`)).toBe(
        "repoId: expected the repo's numeric ID",
      );
    }
    expect(refusal(`${head}secrets: []\n`)).toBe("secrets: expected a mapping");
    expect(refusal(`${head}secrets:\n  preview-email: x\n`)).toBe(
      "secrets: \"preview-email\" isn't a secret's name",
    );
    expect(refusal(`${head}secrets:\n  A: plain\n`)).toBe(
      "secrets.A: expected an armored age ciphertext",
    );
  });
});

describe("an app's secrets, read from its lock", () => {
  test("decrypts the one a command names", async () => {
    expect(await read(locked())(VECTOR.name)).toBe(VECTOR.value);
  });

  test("says to run the secrets workflow when the lock, or its entry, is missing", async () => {
    expect(await rejection(read({ kind: "missing" })(VECTOR.name))).toBe(
      `${VECTOR.name} isn't in .dockolin/secrets.lock.yaml: run the secrets workflow`,
    );
    expect(await rejection(read(locked())("BANKI_EDGE_EMAIL"))).toBe(
      "BANKI_EDGE_EMAIL isn't in .dockolin/secrets.lock.yaml: run the secrets workflow",
    );
  });

  test("says why a lock is refused", async () => {
    expect(await rejection(read({ kind: "refused", why: "expected a mapping" })(VECTOR.name))).toBe(
      ".dockolin/secrets.lock.yaml is refused: expected a mapping: run the secrets workflow",
    );
  });

  test("says when the lock is encrypted to another key, and gives this server's", async () => {
    expect(await rejection(read(locked(OTHER_RECIPIENT))(VECTOR.name))).toBe(
      `.dockolin/secrets.lock.yaml is encrypted to another key: run the secrets workflow with this server's recipient, ${TEST_RECIPIENT}`,
    );
  });

  test("refuses a lock of another repo, by the repo ID it says", async () => {
    const other = lockSecrets({ repoId: 42, lock: locked(), identity: () => TEST_IDENTITY });
    expect(await rejection(other(VECTOR.name))).toBe(
      `.dockolin/secrets.lock.yaml is repo ${TEST_REPO_ID}'s, not this repo's (42): run the secrets workflow`,
    );
  });

  test("refuses a ciphertext bound to another repo, even in a lock that says it is this repo's", async () => {
    const copied: LockOnMain = {
      kind: "lock",
      lock: { repoId: 42, recipient: TEST_RECIPIENT, secrets: { [VECTOR.name]: VECTOR.armored } },
    };
    const other = lockSecrets({ repoId: 42, lock: copied, identity: () => TEST_IDENTITY });
    expect(await rejection(other(VECTOR.name))).toContain("not repo 42's");
  });
});
