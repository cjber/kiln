import { setTimeout as sleep } from "node:timers/promises";
import { type Cron, lastDue, nextDue } from "./cron";
import { scheduleSender } from "./messages";
import { notify } from "./notifications";
import { findProject, findStarted, runningSessions, sendToProject } from "./projects";
import type { AgentChoice } from "./routing";
import { localComputerName } from "./session-list";
import { processStartTicks, type Session } from "./sessions";
import { loadSettings, type Settings } from "./settings";
import { spawnAgent } from "./spawn";
import { stateDatabase } from "./state-db";

/** What a due schedule starts: a session of its own, work for a project's coordinator, or a program. */
export type ScheduledWork =
  | {
      kind: "agent";
      agent: AgentChoice;
      dir: string;
      prompt: string;
      title: string;
      model?: string;
      effort?: string;
      account?: string;
      interactive?: boolean;
    }
  | { kind: "project"; project: string; prompt: string }
  | { kind: "command"; command: string[]; dir: string };

export type Schedule = {
  name: string;
  /** The cron expression as written, in this computer's local time. */
  at: string;
  cron: Cron;
  /** The one computer that runs it, when several share a settings file. */
  computer?: string;
  paused: boolean;
  /** Run first; exit status 3 means there is nothing to do, and anything else lets the run go ahead. */
  check?: string[];
  work: ScheduledWork;
};

/** `starting` and `running` are open; every other state is final. */
type RunState = "starting" | "running" | "done" | "skipped" | "failed" | "interrupted";

export type Run = {
  schedule: string;
  due: number;
  startedAt: number;
  endedAt?: number;
  state: RunState;
  session?: string;
  /** Why it was skipped or failed, or what a program printed last. */
  detail?: string;
};

type Row = {
  schedule: string;
  due: number;
  startedAt: number;
  endedAt: number | null;
  state: RunState;
  session: string | null;
  detail: string | null;
  pid: number;
  pidStart: number | null;
};

const database = () =>
  stateDatabase(
    "schedules.sqlite",
    "CREATE TABLE IF NOT EXISTS held (schedule TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS runs (schedule TEXT NOT NULL, due REAL NOT NULL, startedAt REAL NOT NULL, endedAt REAL, state TEXT NOT NULL, session TEXT, detail TEXT, pid INTEGER NOT NULL, pidStart INTEGER, PRIMARY KEY (schedule, due)); CREATE TABLE IF NOT EXISTS seen (schedule TEXT PRIMARY KEY, at TEXT NOT NULL, since REAL NOT NULL); CREATE TABLE IF NOT EXISTS ticks (id INTEGER PRIMARY KEY CHECK (id = 1), at REAL NOT NULL);",
  );

const keptRuns = 50;

const rows = (name: string): Row[] =>
  database().query<Row, [string]>("SELECT * FROM runs WHERE schedule = ? ORDER BY startedAt DESC, due DESC").all(name);

const alive = (row: Row) => row.pidStart !== null && processStartTicks(row.pid) === row.pidStart;

/** A run whose kiln or program died before it could say how it ended was interrupted. */
function shown(row: Row): Run {
  const lost = (row.state === "starting" || (row.state === "running" && row.session === null)) && !alive(row);
  return {
    schedule: row.schedule,
    due: row.due,
    startedAt: row.startedAt,
    state: lost ? "interrupted" : row.state,
    ...(row.endedAt === null ? {} : { endedAt: row.endedAt }),
    ...(row.session === null ? {} : { session: row.session }),
    ...(row.detail === null ? {} : { detail: row.detail }),
  };
}

export const runsOf = (name: string): Run[] => rows(name).map(shown);

const lastTick = (): number | undefined =>
  database().query<{ at: number }, []>("SELECT at FROM ticks").get()?.at ?? undefined;

/** `kiln serve` looks every 20 seconds, so silence for this long means it is not running. */
const quietMs = 2 * 60_000;

/** Whether a `kiln serve` is looking for due schedules, so a list can say when nothing would start. */
export const schedulerRunning = (now = Date.now()): boolean => now - (lastTick() ?? 0) < quietMs;

/** Paused in the settings file, or with `kiln schedule pause`, which leaves the file alone. */
export const isPaused = (schedule: Schedule): boolean =>
  schedule.paused || database().query("SELECT 1 FROM held WHERE schedule = ?").get(schedule.name) !== null;

export function pauseSchedule(schedule: Schedule): void {
  database().query("INSERT OR IGNORE INTO held VALUES (?)").run(schedule.name);
}

/** Resumed schedules start from now: the times that passed while paused were not missed. */
export function resumeSchedule(schedule: Schedule, now = Date.now()): void {
  if (schedule.paused) throw new Error(`${schedule.name} is paused in config.toml; remove its paused line`);
  if (database().query("DELETE FROM held WHERE schedule = ?").run(schedule.name).changes) seen(schedule, now);
}

function seen(schedule: Schedule, now: number): void {
  database()
    .query("INSERT OR REPLACE INTO seen (schedule, at, since) VALUES (?, ?, ?)")
    .run(schedule.name, schedule.at, now);
}

export const runsHere = (schedule: Schedule, computer = localComputerName()) =>
  schedule.computer === undefined || schedule.computer === computer;

export const nextRun = (schedule: Schedule, now = Date.now()): number | undefined =>
  isPaused(schedule) || !runsHere(schedule) ? undefined : nextDue(schedule.cron, now);

/** The last lines a program printed, short enough for a list. */
const lastLines = (text: string) => text.trim().split("\n").slice(-5).join("\n").slice(-1000);

const checkMs = 5 * 60_000;

async function execute(argv: string[], dir: string | undefined, timeout?: number, started?: (pid: number) => void) {
  const child = Bun.spawn(argv, {
    ...(dir ? { cwd: dir } : {}),
    ...(timeout ? { timeout } : {}),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  started?.(child.pid);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, output: lastLines(`${stdout}\n${stderr}`) };
}

/**
 * The running sessions, asked for again when an agent does not answer: on a busy computer that passes, and a nightly run
 * given up for it would wait a day.
 */
export async function patiently<T>(ask: () => Promise<T>, tries = 5, pause = 30_000): Promise<T> {
  for (let left = tries - 1; ; left--)
    try {
      return await ask();
    } catch (error) {
      if (left <= 0) throw error;
      await sleep(pause);
    }
}

type Dependencies = {
  sessions?: () => Promise<Session[]>;
  spawn?: typeof spawnAgent;
  send?: typeof sendToProject;
};

/** Why this schedule's last run still counts as running, if it does. */
async function overlap(
  schedule: Schedule,
  due: number,
  sessions: () => Promise<Session[]>,
): Promise<string | undefined> {
  for (const row of rows(schedule.name)) {
    if (row.due === due) continue;
    if ((row.state === "starting" || (row.state === "running" && row.session === null)) && alive(row))
      return "the last run is still going";
    if (row.state !== "running" || row.session === null || schedule.work.kind !== "agent") continue;
    const last = findStarted(await sessions(), row.session, schedule.work.title, schedule.work.dir);
    // An open terminal whose turn and children have finished is done; unknown is not known to be.
    if (last && last.activity !== "idle") return `${row.session} from the last run is still going`;
    database().query("UPDATE runs SET state = 'done' WHERE schedule = ? AND due = ?").run(row.schedule, row.due);
  }
}

/**
 * Run a schedule once for the time it was due. Its row is claimed first, so two kiln processes never both run it. A run
 * is skipped while the last one is going or when its check says there is nothing to do; `force` skips neither.
 */
export async function runSchedule(
  schedule: Schedule,
  settings: Settings,
  {
    due = Date.now(),
    force = false,
    sessions = () => patiently(runningSessions),
    spawn = spawnAgent,
    send = sendToProject,
  }: Dependencies & { due?: number; force?: boolean } = {},
): Promise<Run | undefined> {
  const { name, work, check } = schedule;
  const db = database();
  const claimed = db
    .query(
      "INSERT OR IGNORE INTO runs (schedule, due, startedAt, state, pid, pidStart) VALUES (?, ?, ?, 'starting', ?, ?)",
    )
    .run(name, due, Date.now(), process.pid, processStartTicks(process.pid) ?? null);
  if (!claimed.changes) return undefined;
  db.query(
    "DELETE FROM runs WHERE schedule = ?1 AND due NOT IN (SELECT due FROM runs WHERE schedule = ?1 ORDER BY startedAt DESC LIMIT ?2)",
  ).run(name, keptRuns);
  const finish = (state: RunState, detail?: string, session?: string): Run => {
    db.query("UPDATE runs SET state = ?, detail = ?, session = ?, endedAt = ? WHERE schedule = ? AND due = ?").run(
      state,
      detail || null,
      session ?? null,
      state === "running" ? null : Date.now(),
      name,
      due,
    );
    const row = rows(name).find((item) => item.due === due);
    if (!row) throw new Error(`the record of ${name}'s run is gone`);
    return shown(row);
  };
  try {
    if (!force) {
      const going = await overlap(schedule, due, sessions);
      if (going) return finish("skipped", going);
      if (check) {
        // A check that breaks must not silence its schedule, so only its own "nothing to do" skips.
        const { code, output } = await execute(check, "dir" in work ? work.dir : undefined, checkMs).catch(
          (error: unknown) => ({ code: -1, output: String(error) }),
        );
        if (code === 3) return finish("skipped", output || "nothing to do");
        if (code !== 0) console.error(`kiln: ${name}: its check failed (${code}), so it runs anyway: ${output}`);
      }
    }
    switch (work.kind) {
      case "agent": {
        const { kind: _kind, ...request } = work;
        return finish("running", undefined, await spawn(request));
      }
      case "project": {
        const sent = await send(findProject(settings, work.project), work.prompt, scheduleSender, {
          id: `schedule:${name}:${due}`,
          sessions,
        });
        return finish("done", sent.delivered ? undefined : `queued: ${sent.reason}`, sent.coordinator);
      }
      case "command": {
        const { code, output } = await execute(work.command, work.dir, undefined, (pid) =>
          db
            .query("UPDATE runs SET state = 'running', pid = ?, pidStart = ? WHERE schedule = ? AND due = ?")
            .run(pid, processStartTicks(pid) ?? null, name, due),
        );
        return code === 0 ? finish("done", output) : finish("failed", `exit status ${code}\n${output}`.trim());
      }
    }
  } catch (error) {
    return finish("failed", error instanceof Error ? error.message : String(error));
  }
}

/**
 * The time a schedule is due for and has not run, if any. A schedule first seen, or whose time changed, starts from
 * now, so adding one never runs it at once; times missed while the computer slept are made up by one run.
 */
export function dueRun(schedule: Schedule, now: number): number | undefined {
  const db = database();
  const last = db
    .query<{ at: string; since: number }, [string]>("SELECT at, since FROM seen WHERE schedule = ?")
    .get(schedule.name);
  if (last?.at === schedule.at && !isPaused(schedule)) {
    const due = lastDue(schedule.cron, last.since, now);
    if (due === undefined) return undefined;
    db.query("UPDATE seen SET since = ? WHERE schedule = ?").run(due, schedule.name);
    return due;
  }
  // A paused schedule moves on, so resuming it makes up nothing.
  seen(schedule, now);
}

/** Look for due schedules every `interval` until stopped; `kiln serve` holds one of these. */
export function startScheduler({
  settings = loadSettings,
  run = runSchedule,
  tell = (schedule: Schedule, run: Run) => notify("kiln.schedule-failed", `${schedule.name} · Failed`, run.detail),
  interval = 20_000,
  now = Date.now,
}: {
  settings?: () => Settings;
  run?: typeof runSchedule;
  tell?: (schedule: Schedule, run: Run) => void;
  interval?: number;
  now?: () => number;
} = {}): { tick: () => Promise<void>; stop: () => void } {
  let fault = "";
  const tick = async () => {
    try {
      const current = settings();
      const at = now();
      database().query("INSERT OR REPLACE INTO ticks (id, at) VALUES (1, ?)").run(at);
      const due = current.schedules
        .filter((schedule) => runsHere(schedule))
        .flatMap((schedule) => {
          const time = dueRun(schedule, at);
          return time === undefined ? [] : [{ schedule, time }];
        });
      fault = "";
      await Promise.all(
        due.map(async ({ schedule, time }) => {
          const ended = await run(schedule, current, { due: time });
          if (!ended) return;
          console.log(`kiln: schedule ${schedule.name}: ${ended.state} ${ended.session ?? ended.detail ?? ""}`.trim());
          if (ended.state === "failed" && current.notifications) tell(schedule, ended);
        }),
      );
    } catch (error) {
      // A settings file with a fault fails every tick, so it is said once.
      const message = error instanceof Error ? error.message : String(error);
      if (message !== fault) console.error(`kiln: schedules: ${message}`);
      fault = message;
    }
  };
  // A tick does not wait for the one before: a program that runs for an hour must not hold up the others.
  const timer = setInterval(() => void tick(), interval);
  void tick();
  return { tick, stop: () => clearInterval(timer) };
}
