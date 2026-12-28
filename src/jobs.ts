import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { processStartTicks } from "./sessions";
import { kilnState, stateDatabase } from "./state-db";

export type Request = { device: number; memory: number; disk: number; cores: number; exclusive: boolean };
type Job = Request & {
  id: number;
  pid: number;
  ticks: number | null;
  child: number | null;
  childTicks: number | null;
  reason: string | null;
  queued: number;
  started: number | null;
};
const file = "jobs.sqlite";
export const jobs = () =>
  stateDatabase(
    file,
    `
CREATE TABLE IF NOT EXISTS jobs (
 id INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER, ticks INTEGER, child INTEGER, childTicks INTEGER,
 reason TEXT, device INTEGER, queued INTEGER, started INTEGER, memory INTEGER, disk INTEGER, cores INTEGER, exclusive INTEGER,
 ended INTEGER, code INTEGER, peak INTEGER, cpu INTEGER
);`,
  );

function alive(pid: number | null, ticks: number | null) {
  if (pid === null) return false;
  if (ticks !== null) return processStartTicks(pid) === ticks;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function active(db: Database, reap = false) {
  return db
    .query<Job, []>("SELECT * FROM jobs WHERE ended IS NULL ORDER BY id")
    .all()
    .filter((job) => {
      if (alive(job.pid, job.ticks) || alive(job.child, job.childTicks)) return true;
      if (reap) {
        if (job.started === null) db.run("DELETE FROM jobs WHERE id=?", [job.id]);
        else db.run("UPDATE jobs SET ended=? WHERE id=?", [Date.now(), job.id]);
      }
      return false;
    })
    .map((job) => ({ ...job, exclusive: Boolean(job.exclusive) }));
}

// Remote checkout probes must stay read-only even on machines that have never run a job.
export function unreserved(bytes: number) {
  const path = join(kilnState(), file);
  if (!existsSync(path)) return bytes;
  const db = new Database(path, { readonly: true });
  try {
    for (const job of active(db)) {
      if (job.exclusive) return 0;
      if (job.started !== null) bytes -= job.memory * 1024 * 1024;
    }
    return Math.max(0, bytes);
  } finally {
    db.close();
  }
}

export function remaining(
  host: { device: number; memory: number; disk: number; cores: number; battery?: number },
  running: Request[],
) {
  const free = { ...host };
  // Reserve the entire estimate even while a job is still warming up. This deliberately errs on the safe side.
  for (const job of running) {
    free.memory -= job.memory;
    if (job.device === host.device) free.disk -= job.disk;
    free.cores -= job.cores;
  }
  return free;
}

export function blocked(host: Parameters<typeof remaining>[0], running: Request[], request: Request) {
  if (running.some((job) => job.exclusive) || (request.exclusive && running.length)) return "exclusive run";
  const free = remaining(host, running);
  if (free.memory < request.memory + 512) return "memory";
  if (free.disk < request.disk + 1024) return "disk";
  if (free.cores < request.cores) return "CPU slots";
  if (free.battery !== undefined && free.battery < 20) return "low battery";
}
