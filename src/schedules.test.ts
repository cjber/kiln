import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleSender } from "./messages";
import type { Sent } from "./projects";
import {
  dueRun,
  isPaused,
  nextRun,
  patiently,
  pauseSchedule,
  type Run,
  resumeSchedule,
  runSchedule,
  runsOf,
  type Schedule,
  schedulerRunning,
  startScheduler,
} from "./schedules";
import type { Session } from "./sessions";
import { defaults, parseSettings } from "./settings";

const root = mkdtempSync(join(tmpdir(), "kiln-schedules-"));
let count = 0;
const parse = (body: string): Schedule => {
  const [schedule] = parseSettings(`[[schedules]]\nname = "s${++count}"\nat = "0 * * * *"\n${body}`).schedules;
  if (!schedule) throw new Error("no schedule");
  return schedule;
};
const agent = (body = "") => parse(`dir = "${root}"\nprompt = "sweep"\n${body}`);
const command = (script: string) => parse(`dir = "${root}"\ncommand = ["sh", "-c", "${script}"]`);
const session = (id: string, activity: Session["activity"]): Session => ({
  id,
  agent: "claude",
  cwd: root,
  startedAt: 1,
  activity,
  place: { kind: "kiln", name: id },
});
const hour = 3_600_000;

test("a run starts one session, and the same due time never runs twice", async () => {
  const schedule = agent('agent = "claude"\nmodel = "sonnet"');
  const started: unknown[] = [];
  const spawn = async (request: unknown) => {
    started.push(request);
    return "claude:one";
  };
  const options = { due: 5, spawn, sessions: async () => [] };
  const both = await Promise.all([1, 2].map(() => runSchedule(schedule, defaults, options)));
  expect(both.filter(Boolean)).toHaveLength(1);
  expect(started).toEqual([
    expect.objectContaining({ agent: "claude", model: "sonnet", prompt: "sweep", title: `schedule ${schedule.name}` }),
  ]);
  expect(runsOf(schedule.name)).toEqual([expect.objectContaining({ state: "running", session: "claude:one" })]);
});

test("a run is skipped while the last one's session is busy, and forced past it", async () => {
  const schedule = agent();
  const spawn = async () => "claude:busy";
  await runSchedule(schedule, defaults, { due: 1, spawn, sessions: async () => [] });
  for (const activity of ["working", "waiting", undefined] as const) {
    const run = await runSchedule(schedule, defaults, {
      due: 2 + Math.random(),
      spawn,
      sessions: async () => [session("busy", activity)],
    });
    expect(run).toMatchObject({ state: "skipped", detail: "claude:busy from the last run is still going" });
  }
  const forced = await runSchedule(schedule, defaults, { due: 8, force: true, spawn: async () => "claude:forced" });
  expect(forced?.state).toBe("running");
  // Idle or gone, both are over.
  const next = await runSchedule(schedule, defaults, {
    due: 9,
    spawn,
    sessions: async () => [session("busy", "idle")],
  });
  expect(next?.state).toBe("running");
});

test("a listing that fails for a moment is asked for again, and one that keeps failing is an error", async () => {
  let asked = 0;
  const ask = async () => {
    if (++asked < 3) throw new Error("timed out");
    return "listed";
  };
  expect(await patiently(ask, 5, 0)).toBe("listed");
  asked = -10;
  await expect(patiently(ask, 3, 0)).rejects.toThrow("timed out");
});

test("only exit status 3 from the check skips a run", async () => {
  const run = async (script: string) =>
    runSchedule(agent(`check = ["sh", "-c", "${script}"]`), defaults, { spawn: async () => "claude:x" });
  expect(await run("echo all quiet; exit 3")).toMatchObject({ state: "skipped", detail: "all quiet" });
  expect((await run("exit 0"))?.state).toBe("running");
  expect((await run("echo broken >&2; exit 1"))?.state).toBe("running");
  const missing = agent('check = ["/no/such/check"]');
  expect((await runSchedule(missing, defaults, { spawn: async () => "claude:x" }))?.state).toBe("running");
});

test("a command's exit status and last output are its result, and it does not overlap itself", async () => {
  expect(await runSchedule(command("echo started"), defaults)).toMatchObject({ state: "done", detail: "started" });
  const failed = await runSchedule(command("echo no account >&2; exit 4"), defaults);
  expect(failed).toMatchObject({ state: "failed", detail: "exit status 4\nno account" });
  const slow = command("sleep 0.4");
  const first = runSchedule(slow, defaults, { due: 1 });
  await Bun.sleep(100);
  expect(await runSchedule(slow, defaults, { due: 2 })).toMatchObject({ state: "skipped" });
  expect((await first)?.state).toBe("done");
});

test("a project's schedule is work for its coordinator, from a sender nobody answers", async () => {
  const settings = parseSettings(
    `[[projects]]\nname = "mods"\ndir = "${root}"\n[[schedules]]\nname = "weekly"\nat = "0 9 * * 1"\nproject = "mods"\nprompt = "Check the stores"`,
  );
  const [schedule] = settings.schedules;
  const sent: unknown[] = [];
  const send = async (...args: unknown[]): Promise<Sent> => {
    sent.push(args);
    return { coordinator: "claude:lead", started: false, delivered: true };
  };
  const run = schedule && (await runSchedule(schedule, settings, { due: 7, send }));
  expect(run).toMatchObject({ state: "done", session: "claude:lead" });
  expect(sent).toEqual([
    [settings.projects[0], "Check the stores", scheduleSender, expect.objectContaining({ id: "schedule:weekly:7" })],
  ]);
});

test("a new, changed or paused schedule starts from now, and missed times are made up once", () => {
  const schedule = agent();
  const start = new Date("2026-12-25T10:30:00Z").getTime();
  expect(dueRun(schedule, start)).toBeUndefined();
  expect(dueRun(schedule, start + 5 * hour)).toBe(start + 4.5 * hour);
  expect(dueRun(schedule, start + 5 * hour + 1)).toBeUndefined();
  expect(dueRun({ ...schedule, paused: true }, start + 8 * hour)).toBeUndefined();
  expect(dueRun(schedule, start + 8 * hour + 1)).toBeUndefined();
  expect(dueRun({ ...schedule, at: "15 * * * *" }, start + 10 * hour)).toBeUndefined();
});

test("a schedule paused outside its settings starts nothing, and resuming it makes up nothing", () => {
  const schedule = agent();
  const start = new Date("2026-12-25T10:30:00Z").getTime();
  dueRun(schedule, start);
  pauseSchedule(schedule);
  expect([isPaused(schedule), nextRun(schedule, start)]).toEqual([true, undefined]);
  resumeSchedule(schedule, start + 3 * hour);
  expect(dueRun(schedule, start + 3 * hour + 1)).toBeUndefined();
  expect(dueRun(schedule, start + 4 * hour)).toBe(start + 3.5 * hour);
  expect(() => resumeSchedule({ ...schedule, paused: true })).toThrow("paused in config.toml");
});

test("the scheduler runs what is due here, tells of failures, and survives a broken settings file", async () => {
  const here = agent();
  const elsewhere = agent('computer = "another-computer"');
  const start = new Date("2026-12-25T10:30:00Z").getTime();
  let now = start;
  let broken = false;
  const ran: string[] = [];
  const told: string[] = [];
  const scheduler = startScheduler({
    interval: hour,
    now: () => now,
    settings: () => {
      if (broken) throw new Error("config.toml: bad");
      return { ...defaults, schedules: [here, elsewhere] };
    },
    run: async (schedule, _settings, options): Promise<Run> => {
      ran.push(schedule.name);
      return { schedule: schedule.name, due: options?.due ?? 0, startedAt: now, state: "failed", detail: "no" };
    },
    tell: (schedule) => told.push(schedule.name),
  });
  try {
    await scheduler.tick();
    expect(ran).toEqual([]);
    now += hour;
    broken = true;
    await scheduler.tick();
    broken = false;
    await scheduler.tick();
    await scheduler.tick();
    expect(ran).toEqual([here.name]);
    expect(told).toEqual([here.name]);
    expect([schedulerRunning(now), schedulerRunning(now + hour)]).toEqual([true, false]);
  } finally {
    scheduler.stop();
  }
});

test("a schedule's settings say what is wrong with them", () => {
  expect(() => agent('model = "x"')).toThrow('agent "auto" takes no model');
  expect(() => parse(`command = ["x"]\nprompt = "y"`)).toThrow("a command takes no prompt");
  expect(() => parse(`prompt = "y"`)).toThrow("schedules.dir is required");
  expect(() => parse(`project = "nope"\nprompt = "y"`)).toThrow('no project "nope"');
  expect(() => agent("every = 5")).toThrow('unknown setting "schedules.every"');
  expect(() => parseSettings(`[[schedules]]\nname = "x"\nat = "61 * * * *"\ncommand = ["x"]`)).toThrow("cron minute");
  const twice = `[[projects]]\nname = "a"\ndir = "/a"\n`;
  expect(() => parseSettings(twice + twice)).toThrow('project "a" is listed twice');
  expect(() => parseSettings(`[[projects]]\nname = "a"\ndir = "a"`)).toThrow("must be an absolute path");
});
