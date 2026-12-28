import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const kilnState = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln");

/** Where a project keeps its notes unless its settings name a file. */
export const projectMemory = (name: string) => join(kilnState(), "projects", `${name}.md`);

const databases = new Map<string, Database>();

/** A private state database that several kiln processes write, created with `schema` on first use. */
export function stateDatabase(file: string, schema: string): Database {
  const path = join(kilnState(), file);
  let db = databases.get(path);
  if (!db) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    db = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; ${schema}`);
    databases.set(path, db);
  }
  return db;
}
