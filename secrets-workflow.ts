import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AppConfigError,
  DEPLOY_CONFIG_PATH,
  parseDeployConfig,
  secretNames,
} from "./agent/app-config";
import { isRecord } from "./agent/parse";
import {
  formatSecretsLock,
  parseSecretsLock,
  RECIPIENT,
  sealSecret,
  SECRETS_LOCK_PATH,
  type SecretsLock,
  SecretsLockError,
} from "./agent/secrets-lock";

// The encrypt step of the secrets workflow (.github/workflows/secrets.yml,
// BAN-122), run from dockolin's own checkout at the workflow's commit, in the
// app's repo, on GitHub's runner. It reads the GitHub Actions secrets the
// app's deploy config names from the job's secrets, encrypts each one with
// age to the server's recipient, bound to the repo's ID and its name, and
// writes the app's secrets lock. It never prints a value: each is masked
// first.
//
// Usage: bun secrets-workflow.ts <the app's checkout>, with
//   MODE          rotate (encrypt every secret again) or update (encrypt only
//                 new names, keep the rest and drop the ones no longer named)
//   RECIPIENT     the server's age recipient, age1…
//   REPO_ID       the app repo's numeric ID
//   SECRETS_JSON  toJSON(secrets): the secrets the caller passed with
//                 `secrets: inherit`
//   BASE_LOCK     the path of a copy of the lock on the open secrets pull
//                 request's branch, when there is one: the run starts from it
//                 rather than from main's, so a rotation that isn't merged
//                 yet is kept. Empty or unset for main's.
// It writes to $GITHUB_OUTPUT: changed (true when it wrote a new lock), and
// encrypted, kept and dropped, the names of each, space-separated, as the
// pull request's diff against main shows them.

type Env = Record<string, string | undefined>;

/**
 * What a run's lock is against main's, by name: encrypted, a ciphertext main
 * hasn't (a new one, or one encrypted again); kept, one main has; dropped,
 * one main has that the lock no longer does.
 */
export type LockResult = {
  changed: boolean;
  encrypted: string[];
  kept: string[];
  dropped: string[];
};

/** A run that can't go on; its message is for `::error::`, and never holds a value. */
export class WorkflowError extends Error {
  override name = "WorkflowError";
}

/** A workflow command's data, escaped as the runner unescapes it. */
const escapeData = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** The `::add-mask::` commands that hide `value`, and each of its lines, from the log. */
export const maskCommands = (value: string): string[] =>
  [value, ...value.split(/\r?\n/)]
    .filter((part, index, all) => part.trim() !== "" && all.indexOf(part) === index)
    .map((part) => `::add-mask::${escapeData(part)}`);

function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") throw new WorkflowError(`${name} isn't set`);
  return value;
}

/** Writes the app's secrets lock in `appDir`, as `env` says. */
export async function writeLock(
  appDir: string,
  env: Env,
  print: (line: string) => void,
): Promise<LockResult> {
  const mode = required(env, "MODE");
  if (mode !== "rotate" && mode !== "update") {
    throw new WorkflowError(`MODE is ${JSON.stringify(mode)}, not rotate or update`);
  }
  const recipient = required(env, "RECIPIENT").trim();
  if (!RECIPIENT.test(recipient)) {
    throw new WorkflowError(
      `the recipient ${JSON.stringify(recipient)} isn't an age recipient, age1…: pass the one the server's bootstrap printed`,
    );
  }
  const repoId = Number(required(env, "REPO_ID"));
  if (!Number.isSafeInteger(repoId) || repoId <= 0) {
    throw new WorkflowError(`REPO_ID ${JSON.stringify(env.REPO_ID)} isn't a repo's ID`);
  }
  let given: unknown;
  try {
    given = JSON.parse(required(env, "SECRETS_JSON"));
  } catch {
    // Never the text itself: it holds every secret.
    throw new WorkflowError("SECRETS_JSON isn't JSON");
  }
  if (!isRecord(given)) throw new WorkflowError("SECRETS_JSON isn't a JSON object");
  const branchLock = env.BASE_LOCK ?? "";
  if (branchLock !== "" && !existsSync(branchLock)) {
    throw new WorkflowError(
      `BASE_LOCK is ${JSON.stringify(branchLock)}, which doesn't exist: the open pull request's lock wasn't written`,
    );
  }

  const configPath = join(appDir, DEPLOY_CONFIG_PATH);
  if (!existsSync(configPath)) throw new WorkflowError(`main has no ${DEPLOY_CONFIG_PATH}`);
  let names: string[];
  try {
    names = secretNames(parseDeployConfig(readFileSync(configPath, "utf8")));
  } catch (error) {
    if (!(error instanceof AppConfigError)) throw error;
    throw new WorkflowError(`${DEPLOY_CONFIG_PATH} is refused: ${error.message}`);
  }

  // Masked before anything else is printed.
  const values = new Map<string, string>();
  for (const name of names) {
    const value = given[name];
    if (typeof value === "string" && value !== "") {
      for (const line of maskCommands(value)) print(line);
      values.set(name, value);
    }
  }
  const missing = names.filter((name) => !values.has(name));
  if (missing.length > 0) {
    throw new WorkflowError(
      `${DEPLOY_CONFIG_PATH} names ${missing.join(", ")}, which ${missing.length === 1 ? "isn't a secret" : "aren't secrets"} of this repo: add ${missing.length === 1 ? "it" : "them"} under Settings, Secrets and variables, Actions, and call the secrets workflow with secrets: inherit`,
    );
  }

  // The lock this run starts from: the open pull request's, or else main's.
  const lockPath = join(appDir, SECRETS_LOCK_PATH);
  const onMain = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : undefined;
  const [where, basePath] =
    branchLock === ""
      ? (["main", lockPath] as const)
      : (["the open pull request's branch", branchLock] as const);
  const before = existsSync(basePath) ? readFileSync(basePath, "utf8") : undefined;
  print(`Starting from the lock on ${where}`);
  let base: SecretsLock | undefined;
  if (before !== undefined) {
    try {
      base = parseSecretsLock(before);
    } catch (error) {
      if (!(error instanceof SecretsLockError)) throw error;
      print(
        `::warning::${SECRETS_LOCK_PATH} on ${where} is refused (${error.message}), so every secret is encrypted again`,
      );
    }
  }
  const unchanged: LockResult = { changed: false, encrypted: [], kept: [], dropped: [] };
  if (before === undefined && names.length === 0) {
    print(`${DEPLOY_CONFIG_PATH} names no secret, and ${where} has no ${SECRETS_LOCK_PATH}`);
    return unchanged;
  }
  const otherRepo = base !== undefined && base.repoId !== repoId;
  const otherRecipient = base !== undefined && base.recipient !== recipient;
  if (mode === "update" && otherRepo) {
    print(`The lock on ${where} is another repo's, so every secret is encrypted again`);
  } else if (mode === "update" && otherRecipient) {
    print(`The lock on ${where} is for another recipient, so every secret is encrypted again`);
  }
  const again = mode === "rotate" || base === undefined || otherRepo || otherRecipient;

  const lock: SecretsLock = { repoId, recipient, secrets: {} };
  for (const name of names) {
    lock.secrets[name] =
      (again ? undefined : base?.secrets[name]) ??
      (await sealSecret(recipient, { repoId, name }, values.get(name) ?? ""));
  }
  const result = againstMain(lock, onMain);

  const text = formatSecretsLock(lock);
  if (text === before) {
    print(`${SECRETS_LOCK_PATH} on ${where} wouldn't change`);
    return unchanged;
  }
  writeFileSync(lockPath, text);
  result.changed = true;
  for (const [what, list] of [
    ["Encrypted", result.encrypted],
    ["Kept", result.kept],
    ["Dropped", result.dropped],
  ] as const) {
    if (list.length > 0) print(`${what}: ${list.join(", ")}`);
  }
  return result;
}

/** `lock`'s names against main's lock, `onMain`: see {@link LockResult}. */
function againstMain(lock: SecretsLock, onMain: string | undefined): LockResult {
  let main: Record<string, string> = {};
  try {
    main = onMain === undefined ? {} : parseSecretsLock(onMain).secrets;
  } catch (error) {
    // A lock main has that is refused counts as none: every name is new.
    if (!(error instanceof SecretsLockError)) throw error;
  }
  const names = Object.keys(lock.secrets).toSorted();
  return {
    changed: false,
    encrypted: names.filter((name) => lock.secrets[name] !== main[name]),
    kept: names.filter((name) => lock.secrets[name] === main[name]),
    dropped: Object.keys(main)
      .filter((name) => lock.secrets[name] === undefined)
      .toSorted(),
  };
}

if (import.meta.main) {
  const appDir = process.argv[2];
  try {
    if (appDir === undefined) throw new WorkflowError("usage: bun secrets-workflow.ts <app dir>");
    const result = await writeLock(appDir, process.env, (line) => console.log(line));
    const output = process.env.GITHUB_OUTPUT;
    if (output !== undefined && output !== "") {
      appendFileSync(
        output,
        [
          `changed=${result.changed}`,
          `encrypted=${result.encrypted.join(" ")}`,
          `kept=${result.kept.join(" ")}`,
          `dropped=${result.dropped.join(" ")}`,
          "",
        ].join("\n"),
      );
    }
  } catch (error) {
    // A WorkflowError never holds a value; anything else is printed by its name only.
    console.log(
      `::error::${error instanceof WorkflowError || error instanceof SecretsLockError ? error.message : `the secrets workflow failed: ${error instanceof Error ? error.name : "unknown error"}`}`,
    );
    process.exit(1);
  }
}
