import { constants } from "node:os";
import { parseArgs } from "node:util";
import { capacity } from "./capacity";
import { active, blocked, jobs, type Request, remaining } from "./jobs";
import { runRoomCli } from "./room";
import { processStartTicks } from "./sessions";

function integer(value: string | undefined, fallback: number, min = 1) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!value.trim() || !Number.isSafeInteger(n) || n < min) throw new Error(`expected an integer >= ${min}`);
  return n;
}

function board(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: "boolean" },
      last: { type: "boolean" },
      dir: { type: "string" },
      branch: { type: "string" },
    },
  });
  if (values.dir !== undefined || values.branch !== undefined) return runRoomCli(args);
  const db = jobs();
  if (values.last) {
    const rows = db
      .query<{ id: number; code: number | null; elapsed: number | null; peak: number | null; cpu: number | null }, []>(
        "SELECT id, code, ended-started AS elapsed, peak, cpu FROM jobs WHERE ended IS NOT NULL ORDER BY ended DESC,id DESC LIMIT 20",
      )
      .all();
    if (values.json) console.log(JSON.stringify(rows));
    else
      for (const r of rows)
        console.log(
          `#${r.id} ${r.code === null ? "interrupted" : `exit ${r.code}`} · ${r.elapsed ?? 0} ms · ${r.peak ?? "?"} MiB peak · ${r.cpu ?? "?"} ms CPU`,
        );
    return 0;
  }
  const list = active(db);
  const host = capacity();
  const running = list.filter((j) => j.started !== null);
  const free = remaining(host, running);
  const queue = list.map((j) => ({
    id: j.id,
    pid: j.child ?? j.pid,
    state: j.started === null ? "waiting" : "running",
    queued: j.queued,
    started: j.started,
    memory: j.memory,
    disk: j.disk,
    cores: j.cores,
    exclusive: j.exclusive,
    reason: j.reason ?? undefined,
  }));
  if (values.json) console.log(JSON.stringify({ host, free, queue }));
  else {
    console.log(
      `${Math.floor(free.memory)} MiB memory · ${Math.floor(free.disk)} MiB disk · ${free.cores} CPU slots · load ${host.busy.toFixed(1)}${host.battery === undefined ? "" : ` · battery ${host.battery}%`}`,
    );
    for (const j of queue)
      console.log(
        `#${j.id} ${j.state} pid ${j.pid} · ${j.memory} MiB · ${j.cores} cores${j.exclusive ? " · exclusive" : ""}${j.reason ? ` · ${j.reason}` : ""}`,
      );
  }
  return 0;
}

async function execute(id: number, cmd: string[]) {
  const db = jobs();
  const child = Bun.spawn(cmd, {
    // Own a process group so a terminal interrupt reaches each worker once, via kiln.
    detached: true,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, KILN_JOB_ID: `${process.pid}:${id}` },
  });
  const forward = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      if (child.exitCode === null) child.kill(signal);
    }
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, forward);
  try {
    try {
      db.run("UPDATE jobs SET child=?,childTicks=? WHERE id=?", [child.pid, processStartTicks(child.pid) ?? null, id]);
    } catch {
      console.error("kiln: could not record child PID, keeping the reservation until exit");
    }
    const status = await child.exited;
    const signal = child.signalCode;
    const code = signal ? 128 + (typeof signal === "number" ? signal : constants.signals[signal]) : status;
    const usage = child.resourceUsage();
    const peak = usage ? Math.ceil(usage.maxRSS / 1048576) : null;
    const cpu = usage ? Math.round(Number(usage.cpuTime.total) / 1000) : null;
    const now = Date.now();
    try {
      const result = db
        .query<{ elapsed: number }, [number, number, number | null, number | null, number]>(
          "UPDATE jobs SET ended=?,code=?,peak=?,cpu=? WHERE id=? RETURNING ended-started AS elapsed",
        )
        .get(now, code, peak, cpu, id);
      console.error(
        `kiln: #${id} exit ${code} · ${result?.elapsed} ms · ${peak ?? "?"} MiB peak · ${cpu ?? "?"} ms CPU`,
      );
    } catch {
      console.error(`kiln: #${id} exit ${code}, could not save resource usage`);
    }
    return code;
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

export async function runJobsCli(command: string, args: string[]) {
  if (command === "room") return board(args);
  const split = args.indexOf("--");
  if (split < 0 || !args[split + 1]) throw new Error("use kiln run [options] -- PROGRAM [ARG...]");
  const { values } = parseArgs({
    args: args.slice(0, split),
    options: {
      memory: { type: "string" },
      disk: { type: "string" },
      cores: { type: "string" },
      exclusive: { type: "boolean" },
      plan: { type: "boolean" },
      json: { type: "boolean" },
      "max-wait": { type: "string" },
    },
  });
  if (values.json && !values.plan) throw new Error("--json requires --plan");
  const host = capacity();
  const request: Request = {
    device: host.device,
    memory: integer(values.memory, 1536),
    disk: integer(values.disk, 512),
    cores: integer(values.cores, Math.min(4, host.cores)),
    exclusive: values.exclusive ?? false,
  };
  if (request.cores > host.cores) throw new Error(`only ${host.cores} CPU slots`);
  const timeout = integer(values["max-wait"], 600, 0) * 1000;
  const db = jobs();
  if (process.env.KILN_JOB_ID && active(db).some((j) => `${j.pid}:${j.id}` === process.env.KILN_JOB_ID))
    throw new Error("already inside kiln run");
  const start = performance.now();
  // The queue owns the wait budget. Keep SQLite's normal timeout for child
  // bookkeeping and restore it before yielding the shared connection.
  const busyTimeout = Number(db.query("PRAGMA busy_timeout").values()[0][0]);
  function withLockBudget<T>(left: number, operation: () => T) {
    if (left >= busyTimeout) return operation();
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.ceil(left))}`);
    try {
      return operation();
    } finally {
      db.exec(`PRAGMA busy_timeout=${busyTimeout}`);
    }
  }
  let id: number | undefined;
  let previous: string | undefined;
  let expired = false;
  try {
    const remainingWait = () => timeout - (performance.now() - start);
    const attempt = db.transaction(() => {
      if (!values.plan && timeout > 0 && remainingWait() <= 0) return null;
      const list = active(db, !values.plan);
      const reason = list.some((j) => j.started === null && (id === undefined || j.id < id))
        ? "queue"
        : blocked(
            capacity(),
            list.filter((j) => j.started !== null),
            request,
          );
      if (values.plan) return reason;
      if (id === undefined) {
        db.run(
          "DELETE FROM jobs WHERE ended IS NOT NULL AND id NOT IN (SELECT id FROM jobs WHERE ended IS NOT NULL ORDER BY ended DESC LIMIT 100)",
        );
        id = Number(
          db.run("INSERT INTO jobs(pid,ticks,queued,memory,disk,cores,exclusive,device) VALUES(?,?,?,?,?,?,?,?)", [
            process.pid,
            processStartTicks(process.pid) ?? null,
            Date.now(),
            request.memory,
            request.disk,
            request.cores,
            Number(request.exclusive),
            request.device,
          ]).lastInsertRowid,
        );
      }
      if (!reason) db.run("UPDATE jobs SET started=?,reason=NULL WHERE id=?", [Date.now(), id]);
      else if (reason !== previous) db.run("UPDATE jobs SET reason=? WHERE id=?", [reason, id]);
      return reason;
    });
    do {
      let reason: ReturnType<typeof attempt>;
      const queuedId = id;
      try {
        // Zero means one normal attempt, without joining a polling loop.
        reason = values.plan
          ? attempt.deferred()
          : withLockBudget(timeout === 0 ? busyTimeout : remainingWait(), () => attempt.immediate());
      } catch (error) {
        if (values.plan || !(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")) throw error;
        // A rolled-back insert must not replace our last committed queue position.
        id = queuedId;
        continue;
      }
      if (reason === null) break;
      if (values.plan) {
        console.log(
          values.json ? JSON.stringify({ request, reason, ready: !reason }) : reason ? `wait: ${reason}` : "ready",
        );
        return 0;
      }
      if (id === undefined) throw new Error("missing job");
      if (!reason) return await execute(id, args.slice(split + 1));
      if (reason !== previous) console.error(`kiln: #${id} waiting for ${reason}`);
      previous = reason;
      const left = remainingWait();
      if (left > 0) await Bun.sleep(Math.min(left, 500));
    } while (remainingWait() > 0);
    expired = true;
    console.error("kiln: wait expired");
    return 75;
  } finally {
    if (id !== undefined) {
      try {
        const reservation = id;
        withLockBudget(expired ? 0 : busyTimeout, () =>
          db.run("DELETE FROM jobs WHERE id=? AND pid=? AND ended IS NULL", [reservation, process.pid]),
        );
      } catch {
        console.error("kiln: reservation will expire on process exit");
      }
    }
  }
}
