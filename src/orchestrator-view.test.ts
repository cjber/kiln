import { expect, test } from "bun:test";
import { createTestApp } from "tui";
import { createApp } from "./app";
import type { PullRequest } from "./dashboard";
import type { OrchestratorController, OrchestratorSnapshot } from "./orchestrator";
import type { OrchestratorBlocker } from "./orchestrator-status";
import { createOrchestratorView } from "./orchestrator-view";
import { type Session, sessionIdentity } from "./sessions";
import { defaults } from "./settings";

const makeSession = (id: string, overrides: Partial<Session> = {}): Session => ({
  agent: "agy",
  id,
  title: `Task ${id}`,
  cwd: "/home/test/fastbrowse",
  startedAt: 100,
  lastActiveAt: 1_800_000_000_000 - 120_000,
  activity: "working",
  place: { kind: "kiln", name: `pane-${id}` },
  ...overrides,
});

const makePr = (number: number, overrides: Partial<PullRequest> = {}): PullRequest => ({
  number,
  url: `https://github.com/agent-labs-dev/fastbrowse/pull/${number}`,
  state: "OPEN",
  draft: false,
  additions: 10,
  deletions: 2,
  queued: false,
  checks: { passed: 16, failed: 0, running: 0 },
  repository: "fastbrowse",
  ...overrides,
});

function fakeOrchestrator(initial: Partial<OrchestratorSnapshot> = {}): {
  controller: OrchestratorController;
  sent: { text: string; blockers: readonly OrchestratorBlocker[] }[];
} {
  const sent: { text: string; blockers: readonly OrchestratorBlocker[] }[] = [];
  const snap: OrchestratorSnapshot = {
    state: "ready",
    agent: "agy",
    identity: "agy:orch",
    pane: "agy-orch",
    messages: [{ id: "m1", kind: "agent", text: "3 things need you across your sessions." }],
    busy: false,
    queued: 0,
    ...initial,
  };
  return {
    sent,
    controller: {
      ensure: async () => {},
      sync: () => {},
      send: async (text, blockers) => {
        sent.push({ text, blockers });
        snap.messages = [...snap.messages, { id: `u${sent.length}`, kind: "you", text }];
      },
      snapshot: () => snap,
    },
  };
}

test("renders vertical-by-default layout at 117x54, navigates panels with h/l, and attaches from status", () => {
  const blocker = makeSession("b1", { activity: "idle", title: "Fastbrowse integration" });
  const worker = makeSession("w1", { agent: "codex", title: "NVIDIA NOCA rerun" });
  const pulls = new Map<string, PullRequest[]>([[sessionIdentity(blocker), [makePr(1834)]]]);
  const attached: Session[] = [];
  const { controller, sent } = fakeOrchestrator();

  let now = 1_800_000_000_000;
  const view = createOrchestratorView({
    orchestrator: controller,
    getSessions: () => [blocker, worker],
    getPulls: () => pulls,
    getQuota: () => [],
    getNow: () => now,
    getProblem: () => "",
    onBack: () => {},
    onQuit: () => {},
    onAttach: (session) => attached.push(session),
    onAttachPane: () => {},
    onRefresh: () => {},
    redraw: () => {},
  });

  const app = createTestApp({ view: view.view, keys: view.keys, columns: 117, rows: 54 });
  const screen = app.screen().join("\n");
  expect(screen).toContain("1 need you");
  expect(screen).toContain("needs you · 1");
  expect(screen).toContain("Fastbrowse integration");
  expect(screen).toContain("PR #1834 green");
  expect(screen).toContain("orchestrator · auto (Agy)");
  expect(screen).toContain("status · [orchestrator]");

  app.press("a");
  for (let n = 1; n <= 3; n++) {
    app.press(" ");
    expect(app.screen().join("\n")).toContain(`› a${" ".repeat(n)}▌`);
  }
  now += 500;
  app.frame.redraw();
  expect(app.screen().join("\n")).not.toContain("▌");
  now += 500;
  app.frame.redraw();
  expect(app.screen().join("\n")).toContain("› a   ▌");
  app.press("ctrl+u");
  const snap = controller.snapshot();
  snap.busy = true;
  snap.queued = 1;
  app.frame.redraw();
  expect(app.screen().join("\n")).toContain("working… · 1 queued");
  snap.busy = false;
  snap.queued = 0;
  // Opens directly in orchestrator typing mode: typing + enter sends immediately with blocker context.
  for (const ch of "1 approved") app.press(ch);
  app.press("enter");
  expect(sent).toHaveLength(1);
  expect(sent[0]?.text).toBe("1 approved");
  expect(sent[0]?.blockers[0]?.number).toBe(1);
  expect(sent[0]?.blockers[0]?.identity).toBe(sessionIdentity(blocker));

  // Escape exits typing -> h moves to status panel -> enter attaches highlighted session.
  app.press("escape");
  app.press("h");
  expect(app.screen().join("\n")).toContain("[status] · orchestrator");
  expect(app.screen().join("\n")).not.toContain("▌");
  app.press("enter");
  expect(attached).toEqual([blocker]);

  // l moves back to orchestrator panel; Escape -> v toggles side-by-side layout cleanly.
  app.press("l");
  expect(app.screen().join("\n")).toContain("status · [orchestrator]");
  app.press("escape");
  app.press("v");
  expect(app.screen().join("\n")).toContain("│");
});

test("freezes numbered blocker mapping while drafting so background updates do not shift references", () => {
  const first = makeSession("first", { activity: "waiting", title: "First ask" });
  const second = makeSession("second", { activity: "waiting", title: "Second ask" });
  let liveSessions: Session[] = [first, second];
  const { controller, sent } = fakeOrchestrator();

  const view = createOrchestratorView({
    orchestrator: controller,
    getSessions: () => liveSessions,
    getPulls: () => new Map(),
    getQuota: () => [],
    getNow: () => 1_800_000_000_000,
    getProblem: () => "",
    onBack: () => {},
    onQuit: () => {},
    onAttach: () => {},
    onAttachPane: () => {},
    onRefresh: () => {},
    redraw: () => {},
  });

  const app = createTestApp({ view: view.view, keys: view.keys, columns: 117, rows: 36 });
  app.press("1");
  // While drafting, first resolves and disappears from liveSessions.
  liveSessions = [second, makeSession("third", { activity: "waiting" })];
  app.frame.redraw();
  expect(app.screen().join("\n")).toContain("2 need you");
  for (const ch of " ok") app.press(ch);
  app.press("enter");

  expect(sent).toHaveLength(1);
  expect(sent[0]?.blockers.map((b) => b.identity)).toEqual([sessionIdentity(first), sessionIdentity(second)]);
});

test("short terminal keeps input box visible and Ctrl+C triggers onQuit", () => {
  const s1 = makeSession("s1", { activity: "waiting", title: "Wait" });
  const { controller } = fakeOrchestrator();
  let quits = 0;
  let backs = 0;

  const view = createOrchestratorView({
    orchestrator: controller,
    getSessions: () => [s1],
    getPulls: () => new Map(),
    getQuota: () => [],
    getNow: () => 1_800_000_000_000,
    getProblem: () => "",
    onBack: () => {
      backs++;
    },
    onQuit: () => {
      quits++;
    },
    onAttach: () => {},
    onAttachPane: () => {},
    onRefresh: () => {},
    redraw: () => {},
  });

  const app = createTestApp({ view: view.view, keys: view.keys, columns: 80, rows: 14 });
  for (const ch of "hi") app.press(ch);
  expect(app.screen().join("\n")).toContain("› hi▌");
  app.press("ctrl+c");
  expect(quits).toBe(1);
  expect(backs).toBe(0);
});

test("renders errors below existing chat history without wiping prior messages", () => {
  const { controller } = fakeOrchestrator({
    state: "error",
    error: "Agy is waiting at its workspace trust prompt; press a to attach",
    messages: [{ id: "m1", kind: "agent", text: "Earlier reply stays visible." }],
  });

  const view = createOrchestratorView({
    orchestrator: controller,
    getSessions: () => [],
    getPulls: () => new Map(),
    getQuota: () => [],
    getNow: () => 1_800_000_000_000,
    getProblem: () => "",
    onBack: () => {},
    onQuit: () => {},
    onAttach: () => {},
    onAttachPane: () => {},
    onRefresh: () => {},
    redraw: () => {},
  });

  const app = createTestApp({ view: view.view, keys: view.keys, columns: 100, rows: 24 });
  const screen = app.screen().join("\n");
  expect(screen).toContain("Earlier reply stays visible.");
  expect(screen).toContain("error: Agy is waiting at its workspace trust prompt");
});

test("Shift+O opens orchestrator from main app list and q returns to the list; standalone q quits", async () => {
  const s1 = makeSession("s1", { title: "Session one" });
  let quitCalls = 0;
  const { controller } = fakeOrchestrator();

  const app = createApp({
    initialSettings: defaults,
    onQuit: () => {
      quitCalls++;
    },
    loadSessions: async () => [s1],
    loadQuota: async () => [],
    orchestrator: controller,
  });

  const setup = createTestApp({ view: app.view, keys: app.keys, columns: 117, rows: 30 });
  app.start(() => setup.frame.redraw());
  await Bun.sleep(20);
  expect(setup.screen().join("\n")).toContain("Session one");

  setup.press("O");
  expect(setup.screen().join("\n")).toContain("orchestrator · auto");
  setup.press("escape"); // exit typing
  setup.press("q"); // back to list
  expect(quitCalls).toBe(0);
  expect(setup.screen().join("\n")).toContain("Session one");
  app.stop();

  // Standalone mode (`kiln orchestrator`) quits on q.
  let standaloneQuit = 0;
  const standalone = createApp({
    initialSettings: defaults,
    initialView: "orchestrator",
    onQuit: () => {
      standaloneQuit++;
    },
    loadSessions: async () => [s1],
    loadQuota: async () => [],
    orchestrator: controller,
  });
  const sSetup = createTestApp({ view: standalone.view, keys: standalone.keys, columns: 117, rows: 30 });
  standalone.start(() => sSetup.frame.redraw());
  await Bun.sleep(20);
  expect(sSetup.screen().join("\n")).toContain("orchestrator · auto");
  sSetup.press("escape");
  sSetup.press("q");
  expect(standaloneQuit).toBe(1);
  standalone.stop();
});

function closeFixture(
  sessions: Session[],
  pulls = new Map<string, PullRequest[]>(),
  loadBeforeClose?: () => Promise<Session[]>,
) {
  const closed: Session[] = [];
  const { controller, sent } = fakeOrchestrator();
  const view = createOrchestratorView({
    orchestrator: controller,
    getSessions: () => sessions,
    getPulls: () => pulls,
    getQuota: () => [],
    getNow: () => 1_800_000_000_000,
    getProblem: () => "",
    onBack: () => {},
    onQuit: () => {},
    onAttach: () => {},
    onAttachPane: () => {},
    loadBeforeClose,
    onClose: (session) => {
      closed.push(session);
    },
    onRefresh: () => {},
    redraw: () => app.frame.redraw(),
  });
  const app = createTestApp({ ...view, columns: 117, rows: 36 });
  return { app, closed, sent };
}

test("x types in chat and closes only the waiting child after confirmation in status", () => {
  const parent = makeSession("parent");
  const child = makeSession("child", { activity: "waiting", spawnParent: sessionIdentity(parent) });
  const { app, closed, sent } = closeFixture([parent, child]);
  app.press("x");
  app.press("enter");
  expect(sent[0]?.text).toBe("x");
  app.press("tab");
  app.press("x");
  app.press("n");
  app.press("y");
  expect(closed).toHaveLength(0);
  app.press("x");
  expect(closed).toHaveLength(0);
  app.press("y");
  expect(closed).toEqual([child]);
});

test("a failing PR cannot authorize closing a working session, even if it was waiting at x", () => {
  const session = makeSession("build", { activity: "waiting" });
  const sessions = [session];
  const failing = makePr(42, { checks: { passed: 0, failed: 1, running: 0 } });
  const { app, closed } = closeFixture(sessions, new Map([[sessionIdentity(session), [failing]]]));
  app.press("tab");
  app.press("x");
  sessions[0] = { ...session, activity: "working" };
  app.frame.redraw();
  app.press("y");
  expect(app.screen().join("\n")).toContain("PR #42 failing");
  app.press("x");
  app.press("y");
  expect(closed).toHaveLength(0);
});

test("confirmation cannot close the replacement row after the selected session disappears", () => {
  const sessions = [makeSession("old", { activity: "waiting" })];
  const { app, closed } = closeFixture(sessions);
  app.press("tab");
  app.press("x");
  sessions[0] = makeSession("new", { activity: "waiting" });
  app.frame.redraw();
  app.press("y");
  expect(closed).toHaveLength(0);
});

test("confirmation requires a fresh read and cannot repeat while it is pending", async () => {
  let reads = 0;
  const { app, closed } = closeFixture([makeSession("child", { activity: "waiting" })], undefined, async () => {
    reads++;
    throw new Error("Discovery unavailable");
  });
  for (const key of ["tab", "x", "y", "x", "y"]) app.press(key);
  await Bun.sleep(0);
  expect(reads).toBe(1);
  expect(closed).toHaveLength(0);
  expect(app.screen().join("\n")).toContain("Discovery unavailable");
});

test("confirmation does not follow a conversation into another pane or turn", () => {
  const row = makeSession("same", { activity: "waiting", pid: 123 });
  const thread = makeSession("same", {
    agent: "codex",
    activity: "waiting",
    place: { kind: "thread", id: "same", attach: [] },
  });
  for (const [before, after] of [
    [row, { ...row, pid: 456 }],
    [row, { ...row, place: { kind: "kiln", name: "replacement" } }],
    [thread, { ...thread, lastActiveAt: 1_800_000_000_000 }],
  ] as const) {
    const sessions: Session[] = [before];
    const { app, closed } = closeFixture(sessions);
    app.press("tab");
    app.press("x");
    expect(app.screen().join("\n")).toContain("y to confirm");
    sessions[0] = after;
    app.press("y");
    expect(closed).toHaveLength(0);
  }
});
