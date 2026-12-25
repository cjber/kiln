import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestApp } from "tui";
import type { Project, Sent } from "./projects";
import { sendToProject } from "./projects";
import { createProjectsView } from "./projects-view";
import { isPaused, runSchedule } from "./schedules";
import type { Session } from "./sessions";
import { addToSettings, loadSettings, type Settings } from "./settings";
import type { SpawnRequest } from "./spawn";

const configHome = process.env.XDG_CONFIG_HOME;
let root = "";
let count = 0;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kiln-projects-view-"));
  process.env.XDG_CONFIG_HOME = root;
});
afterEach(() => {
  if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = configHome;
  rmSync(root, { recursive: true, force: true });
});

const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id,
  agent: "claude",
  cwd: root,
  startedAt: 1,
  activity: "working",
  place: { kind: "kiln", name: id },
  ...extra,
});

function open(sessions: Session[], extra: Partial<Parameters<typeof createProjectsView>[0]> = {}) {
  let settings: Settings = loadSettings();
  let notice = "";
  const calls: string[] = [];
  const view = createProjectsView({
    getSessions: () => sessions,
    getSettings: () => settings,
    reloadSettings: async () => {
      settings = loadSettings();
    },
    editSettings: async () => void calls.push("settings"),
    open: async (item) => void calls.push(`open ${item.id}`),
    close: async (item) => void calls.push(`close ${item.id}`),
    message: (to, body) => {
      calls.push(`message ${to.id}: ${body}`);
      return "asked";
    },
    refreshSessions: async () => {},
    onNotice: (value) => {
      notice = value;
    },
    onBack: () => void calls.push("back"),
    redraw: () => setup.frame.redraw(),
    ...extra,
  });
  const setup = createTestApp({
    view: (frame) => view.view(frame, notice, ""),
    keys: (key) => {
      notice = "";
      return view.keys(key);
    },
    columns: 100,
    rows: 24,
  });
  const press = async (...keys: string[]) => {
    for (const key of keys) setup.press(key);
    await Bun.sleep(5);
  };
  const type = (value: string) => press(...[...value].map((char) => (char === " " ? "space" : char)));
  return { press, type, calls, screen: () => setup.screen().join("\n") };
}

/** A project with a running coordinator, in the settings file. */
async function project(): Promise<string> {
  const name = `view${++count}`;
  addToSettings("projects", { name, dir: root, goal: "Keep it green" });
  const found = loadSettings().projects.find((item) => item.name === name) as Project;
  await sendToProject(found, "go", undefined, { sessions: async () => [], spawn: async () => `claude:lead${count}` });
  return name;
}

test("a project shows its coordinator and threads, and each can be opened, messaged and closed", async () => {
  const name = await project();
  const lead = session(`lead${count}`, { startedAt: 1 });
  const child = session("child", {
    title: "Fix login",
    activity: "waiting",
    spawnParent: `claude:lead${count}`,
    startedAt: 2,
  });
  const app = open([lead, child]);
  expect(app.screen()).toMatch(new RegExp(`› ${name} +working +1/4 busy +Keep it green`));
  expect(app.screen()).toMatch(/↳ Fix login +● needs input/);
  expect(app.screen()).toContain("1 need input");
  await app.press("enter", "j", "enter", "a");
  await app.type("try again");
  await app.press("enter", "x", "n", "x", "y", "k", "x", "y", "q");
  expect(app.calls).toEqual([
    `open lead${count}`,
    "open child",
    "message child: try again",
    "close child",
    `close lead${count}`,
    "back",
  ]);
});

test("work, threads and notes go to the selected project", async () => {
  const name = await project();
  const sent: string[] = [];
  const spawned: SpawnRequest[] = [];
  const app = open([], {
    send: async (to, text): Promise<Sent> => {
      sent.push(`${to.name}: ${text}`);
      return { coordinator: "claude:new", started: true, delivered: true };
    },
    spawn: async (_project, request) => {
      spawned.push(request);
      return "codex:t";
    },
  });
  await app.press("enter");
  expect(app.screen()).toContain("press a to give it work");
  await app.press("a");
  await app.type("Ship it");
  await app.press("enter");
  expect(sent).toEqual([`${name}: Ship it`]);
  expect(app.screen()).toContain("started claude:new with it");
  await app.press("t");
  await app.type("Docs");
  await app.press("enter", "enter");
  await app.type("Write them");
  await app.press("enter");
  expect(spawned).toEqual([{ agent: "auto", dir: root, title: "Docs", prompt: "Write them" }]);
  await app.press("m");
  await app.type("Never force");
  await app.press("enter");
  expect(readFileSync(loadSettings().projects[0]?.memory ?? "", "utf8")).toContain("Never force");
});

test("a new project and its schedule are written to the settings file, and a bad value is refused in place", async () => {
  const app = open([]);
  expect(app.screen()).toContain("none · n adds one");
  await app.press("n");
  await app.type("bad name");
  await app.press("enter");
  expect(app.screen()).toContain("only");
  await app.press(..."bad name".split("").map(() => "backspace"));
  await app.type("mods");
  await app.press("enter", "enter");
  await app.type('Keep "every" mod green');
  await app.press("enter");
  expect(loadSettings().projects).toEqual([expect.objectContaining({ name: "mods", goal: 'Keep "every" mod green' })]);
  expect(app.screen()).toContain("› mods");

  await app.press("N");
  expect(app.screen()).toContain("new schedule for mods");
  await app.type("weekly");
  await app.press("enter");
  await app.type("99 * * * *");
  await app.press("enter");
  expect(app.screen()).toContain("cron minute");
  await app.press(...Array(10).fill("backspace"));
  await app.type("0 9 * * 1");
  await app.press("enter");
  await app.type("Check stores");
  await app.press("enter");
  expect(loadSettings().schedules[0]).toMatchObject({
    name: "weekly",
    at: "0 9 * * 1",
    work: { kind: "project", project: "mods", prompt: "Check stores" },
  });
  expect(app.screen()).toContain("› weekly");
  expect(readFileSync(join(root, "kiln", "config.toml"), "utf8")).toStartWith("#");
});

test("a schedule can be run, paused and resumed, and shows its runs", async () => {
  const name = `timer${++count}`;
  addToSettings("schedules", { name, at: "0 3 * * *", dir: root, prompt: "sweep" });
  const spawn = async () => {
    throw new Error("no account has allowance");
  };
  const app = open([], {
    run: async (schedule) => void (await runSchedule(schedule, loadSettings(), { spawn, sessions: async () => [] })),
  });
  expect(app.screen()).toContain("kiln serve is not running");
  expect(app.screen()).toMatch(new RegExp(`› ${name} +next .* 03:00|› ${name} +next 03:00`));
  await app.press("r");
  expect(app.screen()).toContain(`run ${name} now?`);
  await app.press("y");
  expect(app.screen()).toContain("failed: no account has allowance");
  await app.press("p");
  const [schedule] = loadSettings().schedules;
  expect(schedule && isPaused(schedule)).toBe(true);
  expect(app.screen()).toMatch(new RegExp(`› ${name} +paused`));
  await app.press("p", "space");
  expect(schedule && isPaused(schedule)).toBe(false);
  expect(app.screen().split("no account has allowance").length).toBe(3);
});
