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
// (ADR-0017, BAN-112), and clears its database for a Reset, with the
// strategy its app's deploy config picks. The agent runs it in a one-off
// container of its own image, with only the installation's data volume
// mounted at /data, no network, a read-only root and the volume owner's uid,
// so it works the same whatever the app image, the one that just failed
// included:
//
//   bun agent/snapshot.ts --database <file> take|restore|clear <deploymentId>
//   bun agent/snapshot.ts --database <file> prune|seeded
//   bun agent/snapshot.ts --postgres take|commit|restore|restored|clear <deploymentId>
//   bun agent/snapshot.ts --postgres prune|seeded
//
// With `sqlite` (`--database`), it does all of it: the database is a file at
// the volume's root, and only that file is copied or cleared, so uploads and
// key files stay in place. With `postgres`, it keeps only the files and the
// marks: the agent runs `pg_dump`, `pg_restore`, `dropdb` and `createdb` in
// the app's own Postgres service (long-lived-docker.ts), which writes and
// reads the dumps in the same `snapshots/` directory of the volume. Either
// way, the Snapshots, the Reset mark and the restore mark are kept the same.

const SNAPSHOTS = "snapshots";

/** How many Snapshots each installation keeps, newest first, whatever the strategy. */
export const KEEP_SNAPSHOTS = 5;

/**
 * The exit code of a take while a restore is unfinished (see
 * {@link restoreMark}): the data may be half put back, so the deploy must
 * leave the installation stopped rather than roll back onto it.
 */
export const RESTORE_UNFINISHED_EXIT = 3;

/** The strategy, as the command line names it: SQLite's file, or Postgres. */
export type Strategy = { strategy: "sqlite"; database: string } | { strategy: "postgres" };

/** A Snapshot file's extension: a SQLite database, or a `pg_dump` custom-format archive. */
const extensionOf = (strategy: Strategy) => (strategy.strategy === "sqlite" ? "db" : "dump");

/** A Snapshot's path, relative to the volume's root. */
export const snapshotPath = (strategy: Strategy, deploymentId: number) =>
  join(SNAPSHOTS, `${deploymentId}.${extensionOf(strategy)}`);

const snapshotFile = (dataDir: string, strategy: Strategy, deploymentId: number) =>
  join(dataDir, snapshotPath(strategy, deploymentId));

/**
 * The Reset mark: while a Reset's database is cleared and its firstBoot not yet run, it
 * holds the ID of the Snapshot taken before the Reset. It lives in the volume,
 * not in GitHub, so whichever Deployment comes next, a retry or a newer push,
 * finishes the Reset from that Snapshot.
 */
const resetMark = (dataDir: string) => join(dataDir, SNAPSHOTS, "reset");

/**
 * The restore mark: while a restore runs, it holds the ID of the Snapshot
 * being put back. A restore that fails, or that a restart cuts short, leaves
 * it, and every take after refuses (exiting {@link RESTORE_UNFINISHED_EXIT}),
 * so no deploy runs on data that may be half put back, and no prune removes a
 * Snapshot, until the Maintainer has looked and removed the mark.
 */
const restoreMark = (dataDir: string) => join(dataDir, SNAPSHOTS, "restoring");

/** A take refused while a restore is unfinished. */
export class RestoreUnfinished extends Error {
  override name = "RestoreUnfinished";
}

/** The Deployment ID a mark holds, or undefined when there is no mark. */
function markOf(mark: string): number | undefined {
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

const writeMark = (mark: string, deploymentId: number) =>
  writeWhole(mark, (partial) => writeFileSync(partial, `${deploymentId}\n`));

/**
 * The Snapshot of `deploymentId`, taken with the app stopped. Skipped when
 * it exists, so a retried deploy keeps the Snapshot it took before its first
 * try changed anything. It is written beside under another name and renamed
 * into place, so a take cut short never passes for a whole one.
 *
 * With `sqlite`, it is `VACUUM INTO` the file, and `taken`. With `postgres`,
 * it is `dump`: the directory is ready, and the agent dumps the database
 * into the partial file, then {@link commit}s it.
 *
 * While a Reset is under way (see {@link resetMark}), the database is cleared
 * or half set up, so the Snapshot is a copy of the one taken before the
 * Reset, and `resetting` says the deploy must finish the Reset. While a
 * restore is unfinished (see {@link restoreMark}), it refuses.
 */
export function take(
  dataDir: string,
  deploymentId: number,
  strategy: Strategy,
): "taken" | "dump" | "kept" | "resetting" {
  const restoring = markOf(restoreMark(dataDir));
  if (restoring !== undefined) {
    throw new RestoreUnfinished(
      `the restore of ${snapshotPath(strategy, restoring)} didn't finish, so the data may be half put back: check it, then remove ${SNAPSHOTS}/restoring from the volume`,
    );
  }
  const target = snapshotFile(dataDir, strategy, deploymentId);
  const from = markOf(resetMark(dataDir));
  if (from !== undefined) {
    if (!existsSync(target)) {
      const source = snapshotFile(dataDir, strategy, from);
      if (!existsSync(source)) throw new Error(`${source} doesn't exist`);
      writeWhole(target, (partial) => copyFileSync(source, partial));
    }
    return "resetting";
  }
  if (existsSync(target)) return "kept";
  if (strategy.strategy === "postgres") {
    mkdirSync(join(dataDir, SNAPSHOTS), { recursive: true });
    rmSync(`${target}.partial`, { force: true });
    return "dump";
  }
  const source = join(dataDir, strategy.database);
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

/** A `postgres` take's end: the dump the agent wrote beside is renamed into place. */
export function commit(dataDir: string, deploymentId: number, strategy: Strategy): void {
  const target = snapshotFile(dataDir, strategy, deploymentId);
  const partial = `${target}.partial`;
  if (!existsSync(partial)) throw new Error(`${partial} doesn't exist: dump it first`);
  renameSync(partial, target);
}

/**
 * Puts the Snapshot back as the database, under the restore mark. With
 * `sqlite`, it copies the file back, removing the WAL and shared-memory
 * files, which belong to the database it replaces, and ends the restore
 * ({@link restored}). With `postgres`, the agent then restores the dump into
 * a clean database and ends the restore itself.
 */
export function restore(dataDir: string, deploymentId: number, strategy: Strategy): void {
  const source = snapshotFile(dataDir, strategy, deploymentId);
  if (!existsSync(source)) throw new Error(`${source} doesn't exist`);
  writeMark(restoreMark(dataDir), deploymentId);
  // A restore puts back data from before any Reset under way, so that Reset
  // is over: a Maintainer who finishes a failed restore by hand, and
  // removes only the restore mark, must never see the next deploy clear it.
  rmSync(resetMark(dataDir), { force: true });
  if (strategy.strategy === "postgres") return;
  const file = join(dataDir, strategy.database);
  const partial = `${file}.restoring`;
  copyFileSync(source, partial);
  for (const suffix of ["-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
  renameSync(partial, file);
  restored(dataDir);
}

/** Ends a restore: the database is whole again, so neither the restore nor a Reset is under way. */
export function restored(dataDir: string): void {
  rmSync(restoreMark(dataDir), { force: true });
  rmSync(resetMark(dataDir), { force: true });
}

/** Removes all but the newest `keep` Snapshots, by Deployment, and any partial take. */
export function prune(dataDir: string, strategy: Strategy, keep = KEEP_SNAPSHOTS): number[] {
  const dir = join(dataDir, SNAPSHOTS);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir);
  for (const name of names) {
    if (name.endsWith(".partial")) rmSync(join(dir, name), { force: true });
  }
  const extension = extensionOf(strategy);
  const ids = names
    .flatMap((name) => {
      const match = /^([1-9][0-9]*)\.([a-z]+)$/.exec(name);
      return match?.[1] === undefined || match[2] !== extension ? [] : [Number(match[1])];
    })
    .toSorted((a, b) => b - a);
  const removed = ids.slice(keep);
  for (const id of removed) rmSync(snapshotFile(dataDir, strategy, id), { force: true });
  return removed;
}

/**
 * A Reset's start, with the app stopped, so the next firstBoot starts on an empty
 * database. First it marks the Reset under way, from the Snapshot
 * `deploymentId` took, unless one already is: a Reset cut short keeps the
 * Snapshot it started from, and clears again. With `sqlite`, it deletes the
 * database and its WAL and shared-memory files; uploads, the key files and
 * `snapshots/` stay. With `postgres`, the agent then drops the database and
 * creates it empty.
 */
export function clear(dataDir: string, deploymentId: number, strategy: Strategy): void {
  if (markOf(resetMark(dataDir)) === undefined) {
    const snapshot = snapshotFile(dataDir, strategy, deploymentId);
    if (!existsSync(snapshot)) throw new Error(`${snapshot} doesn't exist: take it first`);
    writeMark(resetMark(dataDir), deploymentId);
  }
  if (strategy.strategy === "postgres") return;
  const file = join(dataDir, strategy.database);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
}

/** Ends a Reset once its beforeStart and firstBoot ran: the next take is of it again. */
export function seeded(dataDir: string): void {
  rmSync(resetMark(dataDir), { force: true });
}

function deploymentIdOf(arg: string | undefined): number {
  if (arg === undefined || !/^[1-9][0-9]*$/.test(arg)) {
    throw new Error(`expected a Deployment ID, got ${JSON.stringify(arg)}`);
  }
  return Number(arg);
}

/** The strategy, from the command line's first arguments, and the rest. */
function strategyOf(args: string[]): { strategy: Strategy; rest: string[] } {
  const [flag, name, ...rest] = args;
  if (flag === "--postgres") {
    return { strategy: { strategy: "postgres" }, rest: name === undefined ? [] : [name, ...rest] };
  }
  // A database file at the volume's root, as the deploy config names it.
  if (flag !== "--database" || name === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
    throw new Error(
      `expected --database <file> or --postgres, got ${JSON.stringify([flag, name])}`,
    );
  }
  return { strategy: { strategy: "sqlite", database: name }, rest };
}

/** The command line, against `dataDir`. Its one line of output says what it did. */
export function main(args: string[], dataDir = "/data"): string {
  const { strategy, rest } = strategyOf(args);
  const [command, arg] = rest;
  const postgres = strategy.strategy === "postgres";
  const path = () => snapshotPath(strategy, deploymentIdOf(arg));
  switch (command) {
    case "take": {
      const done = take(dataDir, deploymentIdOf(arg), strategy);
      return done === "dump" ? `dump ${path()}.partial` : `${done} ${path()}`;
    }
    case "commit":
      if (!postgres) break;
      commit(dataDir, deploymentIdOf(arg), strategy);
      return `taken ${path()}`;
    case "restore":
      restore(dataDir, deploymentIdOf(arg), strategy);
      return `${postgres ? "restoring" : "restored"} ${path()}`;
    case "restored":
      if (!postgres) break;
      restored(dataDir);
      return "restored";
    case "prune": {
      const removed = prune(dataDir, strategy);
      return removed.length === 0 ? "pruned none" : `pruned ${removed.join(", ")}`;
    }
    case "clear":
      clear(dataDir, deploymentIdOf(arg), strategy);
      return postgres ? "marked the Reset" : `cleared ${strategy.database}`;
    case "seeded":
      seeded(dataDir);
      return "reset done";
    default:
      break;
  }
  throw new Error(
    `unknown command ${JSON.stringify(command)}: ${postgres ? "take, commit, restore, restored, prune, clear or seeded" : "take, restore, prune, clear or seeded"}`,
  );
}

if (import.meta.main) {
  try {
    console.log(main(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(error instanceof RestoreUnfinished ? RESTORE_UNFINISHED_EXIT : 1);
  }
}
