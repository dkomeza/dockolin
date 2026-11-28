import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// Takes, restores and prunes a long-lived installation's Snapshots
// (ADR-0017), with the `sqlite` strategy of its app's deploy config, and
// clears its database for a Reset. The agent runs it in a
// one-off container of its own image, with only the installation's data
// volume mounted at /data, no network, a read-only root and the volume
// owner's uid, so it works the same whatever the app image, the one that just
// failed included:
//
//   bun agent/snapshot.ts --database <file> take <deploymentId>
//   bun agent/snapshot.ts --database <file> restore <deploymentId>
//   bun agent/snapshot.ts --database <file> prune
//   bun agent/snapshot.ts --database <file> clear <deploymentId>
//   bun agent/snapshot.ts --database <file> seeded
//
// Only the database file, at the volume's root, is copied or cleared:
// uploads and key files stay in place in the volume.

const SNAPSHOTS = "snapshots";

/** How many Snapshots each installation keeps, newest first. */
export const KEEP_SNAPSHOTS = 5;

const snapshotFile = (dataDir: string, deploymentId: number) =>
  join(dataDir, SNAPSHOTS, `${deploymentId}.db`);

/**
 * The Reset mark: while a Reset's database is cleared and not yet seeded, it
 * holds the ID of the Snapshot taken before the Reset. It lives in the volume,
 * not in GitHub, so whichever Deployment comes next, a retry or a newer push,
 * finishes the Reset from that Snapshot.
 */
const resetMark = (dataDir: string) => join(dataDir, SNAPSHOTS, "reset");

/** The Snapshot the Reset under way started from, or undefined when none is. */
function resetFrom(dataDir: string): number | undefined {
  const mark = resetMark(dataDir);
  if (!existsSync(mark)) return undefined;
  const text = readFileSync(mark, "utf8").trim();
  if (!/^[1-9][0-9]*$/.test(text)) throw new Error(`${mark} holds no Deployment ID`);
  return Number(text);
}

/** Writes a file beside under another name and renames it into place. */
function writeWhole(target: string, write: (partial: string) => void) {
  const partial = `${target}.partial`;
  rmSync(partial, { force: true });
  write(partial);
  renameSync(partial, target);
}

/**
 * `VACUUM INTO /data/snapshots/<deploymentId>.db`, with the api stopped.
 * Skipped when that file exists, so a retried deploy keeps the Snapshot it
 * took before its first try changed anything. It is written beside under
 * another name and renamed into place, so a take cut short never passes for
 * a whole one.
 *
 * While a Reset is under way (see {@link resetMark}), the database is cleared
 * or half set up, so the Snapshot is a copy of the one taken before the
 * Reset, and `resetting` says the deploy must finish the Reset.
 */
export function take(
  dataDir: string,
  deploymentId: number,
  database: string,
): "taken" | "kept" | "resetting" {
  const target = snapshotFile(dataDir, deploymentId);
  const from = resetFrom(dataDir);
  if (from !== undefined) {
    if (!existsSync(target)) {
      const source = snapshotFile(dataDir, from);
      if (!existsSync(source)) throw new Error(`${source} doesn't exist`);
      writeWhole(target, (partial) => copyFileSync(source, partial));
    }
    return "resetting";
  }
  if (existsSync(target)) return "kept";
  const source = join(dataDir, database);
  if (!existsSync(source)) throw new Error(`${source} doesn't exist`);
  mkdirSync(join(dataDir, SNAPSHOTS), { recursive: true });
  writeWhole(target, (partial) => {
    const db = new Database(source);
    try {
      db.run("VACUUM INTO ?", [partial]);
    } finally {
      db.close();
    }
  });
  return "taken";
}

/**
 * Puts the Snapshot back as the database, removing the WAL and shared-memory
 * files, which belong to the database it replaces, and any Reset mark: the
 * database is whole again.
 */
export function restore(dataDir: string, deploymentId: number, database: string): void {
  const source = snapshotFile(dataDir, deploymentId);
  if (!existsSync(source)) throw new Error(`${source} doesn't exist`);
  const file = join(dataDir, database);
  const partial = `${file}.restoring`;
  copyFileSync(source, partial);
  for (const suffix of ["-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
  renameSync(partial, file);
  rmSync(resetMark(dataDir), { force: true });
}

/** Removes all but the newest `keep` Snapshots, by Deployment, and any partial take. */
export function prune(dataDir: string, keep = KEEP_SNAPSHOTS): number[] {
  const dir = join(dataDir, SNAPSHOTS);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir);
  for (const name of names) {
    if (name.endsWith(".partial")) rmSync(join(dir, name), { force: true });
  }
  const ids = names
    .flatMap((name) => {
      const match = /^([1-9][0-9]*)\.db$/.exec(name);
      return match?.[1] === undefined ? [] : [Number(match[1])];
    })
    .toSorted((a, b) => b - a);
  const removed = ids.slice(keep);
  for (const id of removed) rmSync(snapshotFile(dataDir, id), { force: true });
  return removed;
}

/**
 * Deletes the database and its WAL and shared-memory files, with the app
 * stopped, so the next seed starts on an empty database: a Reset.
 * Uploads, the key files and `snapshots/` stay. First it marks the Reset
 * under way, from the Snapshot `deploymentId` took, unless one already is:
 * a Reset cut short keeps the Snapshot it started from, and clears again.
 */
export function clear(dataDir: string, deploymentId: number, database: string): void {
  if (resetFrom(dataDir) === undefined) {
    const snapshot = snapshotFile(dataDir, deploymentId);
    if (!existsSync(snapshot)) throw new Error(`${snapshot} doesn't exist: take it first`);
    writeWhole(resetMark(dataDir), (partial) => writeFileSync(partial, `${deploymentId}\n`));
  }
  const file = join(dataDir, database);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
}

/** Ends a Reset once its database is set up and seeded: the next take is of it again. */
export function seeded(dataDir: string): void {
  rmSync(resetMark(dataDir), { force: true });
}

function deploymentIdOf(arg: string | undefined): number {
  if (arg === undefined || !/^[1-9][0-9]*$/.test(arg)) {
    throw new Error(`expected a Deployment ID, got ${JSON.stringify(arg)}`);
  }
  return Number(arg);
}

/** A database file at the volume's root, as the deploy config names it. */
function databaseOf(flag: string | undefined, name: string | undefined): string {
  if (flag !== "--database" || name === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(`expected --database <file>, got ${JSON.stringify([flag, name])}`);
  }
  return name;
}

/** The command line: one of the five, against `dataDir`. Its one line of output says what it did. */
export function main(args: string[], dataDir = "/data"): string {
  const [flag, name, command, arg] = args;
  const database = databaseOf(flag, name);
  switch (command) {
    case "take":
      return `${take(dataDir, deploymentIdOf(arg), database)} ${SNAPSHOTS}/${arg}.db`;
    case "restore":
      restore(dataDir, deploymentIdOf(arg), database);
      return `restored ${SNAPSHOTS}/${arg}.db`;
    case "prune": {
      const removed = prune(dataDir);
      return removed.length === 0 ? "pruned none" : `pruned ${removed.join(", ")}`;
    }
    case "clear":
      clear(dataDir, deploymentIdOf(arg), database);
      return `cleared ${database}`;
    case "seeded":
      seeded(dataDir);
      return "reset done";
    default:
      throw new Error(
        `unknown command ${JSON.stringify(command)}: take, restore, prune, clear or seeded`,
      );
  }
}

if (import.meta.main) {
  try {
    console.log(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
