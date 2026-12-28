import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestApp } from "tui";
import { ageColor, createApp } from "./app";
import { pullRequests } from "./pull-requests";
import { localComputerName } from "./session-list";
import type { Session } from "./sessions";
import { defaults } from "./settings";
import { color } from "./tui";

function render(props: Parameters<typeof createApp>[0], size: { width: number; height: number }) {
  const app = createApp(props);
  const setup = createTestApp({ ...app, columns: size.width, rows: size.height });
  app.start(setup.frame.redraw);
  return { ...setup, stop: app.stop };
}

function screen(app: ReturnType<typeof render>): string {
  return app.screen().join("\n");
}

async function waitForFrame(app: ReturnType<typeof render>, match: (frame: string) => boolean) {
  for (let tick = 0; tick < 100; tick++) {
    if (match(screen(app))) return;
    await Bun.sleep(10);
  }
  throw new Error(`Frame did not match:\n${screen(app)}`);
}

test("the compact task list advances elapsed update time while discovery is stalled", async () => {
  const now = Date.now();
  const sessions: Session[] = [
    {
      agent: "codex",
      cwd: "/tmp/project",
      title: "Fix task discovery",
      startedAt: now,
      lastActiveAt: now - 8_000,
      activity: "working",
      place: { kind: "kiln", name: "task" },
    },
  ];
  const clock = spyOn(Date, "now").mockReturnValue(now);
  let loads = 0;
  let setup!: ReturnType<typeof render>;
  try {
    setup = render(
      {
        initialSettings: { ...defaults, cloud: false },
        onQuit: () => {},
        loadSessions: async () => (++loads === 1 ? sessions : new Promise<Session[]>(() => {})),
        loadQuota: async () => [],
      },
      { width: 70, height: 12 },
    );
    await waitForFrame(setup, (frame) => frame.includes("8s"));
    expect(screen(setup)).toContain("Fix task discovery");
    expect(screen(setup)).not.toContain("where");
    clock.mockReturnValue(now + 65_000);
    setup.press("r");
    await Bun.sleep(1_100);
    await waitForFrame(setup, (frame) => frame.includes("1m"));
  } finally {
    clock.mockRestore();
    if (setup) setup.stop();
  }
});

test("the selected session stays visible when a cloud list is taller than the terminal", async () => {
  const sessions: Session[] = Array.from({ length: 25 }, (_, index) => ({
    agent: "claude",
    cwd: "/tmp",
    startedAt: Date.now(),
    place: { kind: "cloud", id: `cse_${index}`, title: `cloud-row-${String(index).padStart(2, "0")}` },
  }));
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false },
      onQuit: () => {},
      loadSessions: async () => sessions,
      loadQuota: async () => [],
    },
    { width: 90, height: 10 },
  );
  try {
    await waitForFrame(setup, (frame) => frame.includes("cloud-row-00"));
    for (const key of Array(20).fill("j")) setup.press(key);
    await waitForFrame(setup, (frame) => frame.includes("cloud-row-20"));
    const frame = screen(setup);
    expect(frame).not.toContain("cloud-row-00");
    expect(frame).toContain("q quit");
  } finally {
    setup.stop();
  }
});

test("time since latest activity fades from green to grey", () => {
  const now = 10_000_000;
  expect([30, 300, 1_800, 7_200].map((seconds) => ageColor(now - seconds * 1_000, now))).toEqual([
    color.green,
    color.teal,
    color.fgDim,
    color.comment,
  ]);
  expect(ageColor(undefined, now)).toBe(color.comment);
});

async function frameAfter(sessions: Session[], size: { width: number; height: number }, keys: string[], until: string) {
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false },
      onQuit: () => {},
      loadSessions: async () => sessions,
      loadQuota: async () => [],
    },
    size,
  );
  try {
    if (sessions.length) await waitForFrame(setup, (frame) => frame.includes("harness"));
    for (const key of keys) setup.press(key);
    await waitForFrame(setup, (frame) => frame.includes(until));
    return screen(setup);
  } finally {
    setup.stop();
  }
}

const waitingSession: Session = {
  agent: "codex",
  cwd: "/home/demo/code/atlas",
  title: "Review changes",
  startedAt: Date.now(),
  lastActiveAt: Date.now(),
  activity: "waiting",
  place: { kind: "kiln", name: "atlas" },
};

test("with nothing to select the hints drop row keys, and a kept filter offers esc clear", async () => {
  const empty = await frameAfter([], { width: 100, height: 8 }, [], "no agents running");
  expect(empty).not.toContain("need input");
  expect(empty).toContain("n new · / filter · p projects · q quit");
  expect(empty).not.toContain("enter open");
  const unmatched = await frameAfter(
    [waitingSession],
    { width: 100, height: 8 },
    ["/", "z", "z", "enter"],
    "no sessions match",
  );
  expect(unmatched).toContain("esc clear · n new · / filter · p projects · q quit");
  expect(unmatched).not.toContain("j/k move");
});

test("a narrow terminal keeps the waiting count, the typed query and the way out of each prompt", async () => {
  const small = await frameAfter([waitingSession], { width: 16, height: 8 }, [], "harness");
  expect(
    small
      .split("\n")
      .find((line) => line.includes("harness"))
      ?.trim(),
  ).toBe("harness");
  const tiny = { width: 20, height: 8 };
  expect(await frameAfter([], tiny, [], "no agents")).toContain("n new");
  expect(await frameAfter([waitingSession], tiny, ["/", ..."wrongvalue"], "no sessions")).toContain("value");
  expect(await frameAfter([], { width: 16, height: 8 }, ["n", "j", "j", "j"], "OpenCode")).toContain("h/l enter esc");
  const waiting = Array.from({ length: 15 }, (_, i) => ({ ...waitingSession, id: String(i) }));
  expect(await frameAfter(waiting, tiny, [], "15 waiting")).not.toContain("need inpu");
  expect(await frameAfter(waiting, tiny, ["/", "a", "t", "l"], "/atl")).toContain("15!");
  const size = { width: 40, height: 10 };
  expect(await frameAfter([waitingSession], size, [], "need input")).toContain("1 need input");
  expect(await frameAfter([waitingSession], size, ["/", "a", "t", "l"], "/atl")).toContain("esc clear");
  expect(await frameAfter([waitingSession], size, ["n"], "esc cancel")).toContain("enter dir");
  expect(await frameAfter([waitingSession], size, ["space"], "space collapse")).toContain("enter open");
  expect(await frameAfter([waitingSession], { width: 24, height: 8 }, ["n"], "h/l")).toContain("esc");
  expect(await frameAfter([waitingSession], size, ["x"], "y confirms")).toContain("else cancels");
});

test("Space expands children, turns the cursor into the open mark and gives both rows a detail line", async () => {
  const sessions: Session[] = [
    {
      agent: "codex",
      id: "parent",
      title: "Review changes",
      cwd: "/tmp/atlas",
      startedAt: 1,
      activity: "working",
      place: { kind: "kiln", name: "parent" },
    },
    {
      agent: "codex",
      id: "child",
      parentSessionId: "parent",
      title: "Check tests",
      cwd: "/tmp/atlas",
      startedAt: 2,
      activity: "working",
      place: { kind: "kiln", name: "child" },
    },
  ];
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false },
      onQuit: () => {},
      loadSessions: async () => sessions,
      loadQuota: async () => [],
    },
    { width: 100, height: 12 },
  );
  try {
    await waitForFrame(setup, (frame) => frame.includes("Review changes"));
    let frame = screen(setup);
    expect(frame).not.toContain("Check tests");
    expect(frame.split("\n").find((line) => line.includes("Review changes"))).toMatch(/›.*Review changes 1/);
    expect(frame).not.toContain("no PR yet");

    setup.press("space");
    await waitForFrame(setup, (frame) => frame.includes("Check tests"));
    frame = screen(setup);
    expect(frame.split("\n").find((line) => line.includes("Review changes"))).toContain("⌄");
    // Only the expanded row shows its detail line; its collapsed child does not.
    expect(frame).toContain("    atlas · no PR yet");
    expect(frame).toContain("Codex · atlas · working");
    expect(frame).toContain("space collapse");
    expect(frame).not.toContain("      atlas · no PR yet");

    setup.press("space");
    await waitForFrame(setup, (frame) => !frame.includes("Check tests"));
    expect(screen(setup)).not.toContain("⌄");
    for (const clear of [["escape"], ["/", "backspace", "backspace", "backspace", "enter"]]) {
      for (const key of ["/", "c", "h", "e", "enter", "j"]) setup.press(key);
      await waitForFrame(setup, (frame) => /›.*Check tests/.test(frame) && frame.includes("/che"));
      for (const key of clear) setup.press(key);
      await waitForFrame(setup, (frame) => /›.*Check tests/.test(frame) && !frame.includes("/che"));
      setup.press("k");
      setup.press("space");
      await waitForFrame(setup, (frame) => !frame.includes("Check tests"));
    }
  } finally {
    setup.stop();
  }
});

test("rows on a branch with a pull request show its number and stage dot, the expanded row lists it, and the details line its checks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kiln-app-pr-"));
  mkdirSync(join(directory, ".git"));
  writeFileSync(join(directory, ".git", "HEAD"), "ref: refs/heads/cb/retry\n");
  const sessions: Session[] = [
    {
      agent: "claude",
      cwd: directory,
      title: "Fix retry backoff",
      startedAt: Date.now(),
      activity: "idle",
      place: { kind: "kiln", name: "retry" },
    },
  ];
  const prs = pullRequests({
    gh: true,
    exec: async () =>
      JSON.stringify([
        {
          number: 212,
          url: "https://github.com/o/r/pull/212",
          state: "OPEN",
          isDraft: false,
          additions: 1,
          deletions: 1,
          labels: [],
          statusCheckRollup: [
            { status: "COMPLETED", conclusion: "SUCCESS" },
            { status: "COMPLETED", conclusion: "FAILURE" },
          ],
        },
      ]),
  });
  let setup!: ReturnType<typeof render>;
  try {
    setup = render(
      {
        initialSettings: { ...defaults, cloud: false },
        onQuit: () => {},
        loadSessions: async () => sessions,
        loadQuota: async () => [],
        prs: prs,
      },
      { width: 100, height: 10 },
    );
    await Bun.sleep(50);
    setup.press("r");
    await Bun.sleep(100);
    await waitForFrame(setup, (frame) => frame.includes("#212 ●"));
    expect(screen(setup)).toContain("PR #212 failing (1 passed, 1 failed)");
    setup.press("space");
    await waitForFrame(setup, (frame) => frame.includes("· #212 ●"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
    if (setup) setup.stop();
  }
});

test("a refresh asked for during another reads again once that one ends", async () => {
  let loads = 0;
  const loadSessions = async (): Promise<Session[]> => {
    loads++;
    if (loads === 1) await Bun.sleep(300);
    return [];
  };
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false },
      onQuit: () => {},
      loadSessions,
      loadQuota: async () => [],
    },
    { width: 70, height: 12 },
  );
  try {
    await Bun.sleep(100);
    setup.press("r");
    await Bun.sleep(600);
    // The first refresh, then the one "r" asked for, both before the two-second interval.
    expect(loads).toBe(2);
  } finally {
    setup.stop();
  }
});

test("a session discovery failure keeps the navigation hints visible", async () => {
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false },
      onQuit: () => {},
      loadSessions: async () => {
        throw new Error("unavailable");
      },
      loadQuota: async () => [],
    },
    { width: 100, height: 20 },
  );
  try {
    await waitForFrame(setup, (frame) => frame.includes("Session discovery unavailable"));
    const frame = screen(setup);
    expect(frame).toContain("q quit");
    expect(frame).not.toContain("no agents running");
    expect(frame).not.toContain("0 tasks");
  } finally {
    setup.stop();
  }
});

test("a short stale session list keeps the selected row and footer visible", async () => {
  const row: Session = {
    agent: "codex",
    cwd: "/tmp",
    startedAt: Date.now(),
    place: { kind: "cloud", id: "thread", title: "visible session" },
  };
  let first = true;
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false },
      onQuit: () => {},
      loadSessions: async () => {
        if (!first) throw new Error("unavailable");
        first = false;
        return [row];
      },
      loadQuota: async () => [],
    },
    { width: 100, height: 5 },
  );
  try {
    await waitForFrame(setup, (frame) => frame.includes("visible session"));
    setup.press("r");
    await waitForFrame(setup, (frame) => frame.includes("Session discovery unavailable"));
    const frame = screen(setup);
    expect(frame).toContain("visible session");
    expect(frame).toContain("q quit");
  } finally {
    setup.stop();
  }
});

test("the narrow picker shows the selected agent", async () => {
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false },
      onQuit: () => {},
      loadSessions: async () => [{ agent: "agy", cwd: "/tmp", startedAt: 1, place: { kind: "kiln", name: "agy" } }],
      loadQuota: async () => [],
    },
    { width: 32, height: 10 },
  );
  try {
    await waitForFrame(setup, (frame) => frame.includes("harness"));
    expect(screen(setup)).not.toContain("taskstatus");
    setup.press("n");
    setup.press("h");
    await waitForFrame(setup, (frame) => frame.includes("[Agy]"));
  } finally {
    setup.stop();
  }
});

const remoteRoute = {
  name: "work-box",
  device: "my-nebula-device",
  paths: ["/srv/atlas"],
  remoteRoot: "/srv/atlas",
  transport: ["nebula-ai", "devices", "ssh"],
};
const localPcRow: Session = {
  agent: "claude",
  id: "local-1",
  title: "Loc one",
  cwd: "/home/demo/code/atlas",
  startedAt: 1,
  activity: "working",
  place: { kind: "kiln", name: "local-1" },
};
const remotePcRow: Session = {
  agent: "codex",
  id: "remote-1",
  title: "Rem two",
  cwd: "/srv/atlas",
  startedAt: 2,
  activity: "waiting",
  place: { kind: "remote" },
  remote: {
    device: remoteRoute,
    name: "codex:remote-1",
    repository: "/srv/atlas",
  },
};

async function pcFrame(sessions: Session[], remotes: (typeof remoteRoute)[], width: number): Promise<string> {
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false, remotes },
      onQuit: () => {},
      loadSessions: async () => sessions,
      loadQuota: async () => [],
    },
    { width, height: 12 },
  );
  try {
    await waitForFrame(
      setup,
      (frame) => frame.includes("harness") && sessions.every((s) => Boolean(s.title) && frame.includes(s.title ?? "")),
    );
    return screen(setup);
  } finally {
    setup.stop();
  }
}

const columnHeader = (frame: string) => frame.split("\n").find((line) => line.includes("harness")) ?? "";
const rowLine = (frame: string, title: string) => frame.split("\n").find((line) => line.includes(title)) ?? "";

const remoteWith = (deviceName: string, id: string, title: string): Session => ({
  ...remotePcRow,
  id,
  title,
  remote: {
    device: { ...remoteRoute, name: deviceName },
    name: `codex:${id}`,
    repository: "/srv/atlas",
  },
});

test("the pc column aligns local and remote computer names and sizes to the longest shown", async () => {
  const longerRemote = remoteWith("long-remote-pc", "remote-2", "Rem three");
  const frame = await pcFrame([localPcRow, remotePcRow, longerRemote], [], 110);
  const header = columnHeader(frame);
  expect(header.trim().split(/\s+/)).toContain("pc");
  expect(header.indexOf("pc")).toBe(rowLine(frame, "Loc one").indexOf(localComputerName()));
  expect(header.indexOf("pc")).toBe(rowLine(frame, "Rem two").indexOf("work-box"));
  expect(header.indexOf("pc")).toBe(rowLine(frame, "Rem three").indexOf("long-remote-pc"));
  // The title column starts at the same place on every row as its header, past the longest computer name.
  expect(header.indexOf("task")).toBe(rowLine(frame, "Loc one").indexOf("Loc one"));
  expect(header.indexOf("task")).toBe(rowLine(frame, "Rem two").indexOf("Rem two"));
  expect(header.indexOf("task")).toBe(rowLine(frame, "Rem three").indexOf("Rem three"));
  expect(frame).not.toContain("[work-box]");
  expect(frame).not.toContain("[long-remote-pc]");
});

test("the pc column is hidden with no remotes configured or listed, and shown when remotes are configured", async () => {
  const localOnly = await pcFrame([localPcRow], [], 110);
  expect(columnHeader(localOnly).trim().split(/\s+/)).not.toContain("pc");
  expect(localOnly).not.toContain(localComputerName());
  expect(localOnly).toContain("Loc one");

  const configured = await pcFrame([localPcRow], [remoteRoute], 110);
  expect(columnHeader(configured).trim().split(/\s+/)).toContain("pc");
  expect(columnHeader(configured).indexOf("pc")).toBe(rowLine(configured, "Loc one").indexOf(localComputerName()));
});

test("the pc column shows only where the title keeps its room", async () => {
  const narrow = await pcFrame([localPcRow, remotePcRow], [remoteRoute], 40);
  expect(columnHeader(narrow).trim().split(/\s+/)).not.toContain("pc");
  expect(narrow).not.toContain("work-box");
  expect(rowLine(narrow, "Loc one")).toContain("Loc");
  expect(rowLine(narrow, "Rem two")).toContain("Rem");

  // The account column takes room too, so the same computers that fit at 80 columns do not fit at 66.
  const longNameRemote = remoteWith("long-remote-computer-name", "remote-1", "Rem two");
  const rows = [{ ...localPcRow, account: "a-long-account" }, longNameRemote];
  const tight = await pcFrame(rows, [remoteRoute], 66);
  expect(columnHeader(tight).trim().split(/\s+/)).not.toContain("pc");
  expect(tight).toContain("Loc one");
  expect(tight).toContain("Rem two");
  const wide = await pcFrame(rows, [remoteRoute], 110);
  expect(columnHeader(wide).trim().split(/\s+/)).toContain("pc");
  expect(wide).toContain("long-remote-comput");
});

test("the new-session picker cycles computers with Tab and Shift+Tab and resets for each n", async () => {
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false, remotes: [remoteRoute] },
      onQuit: () => {},
      loadSessions: async () => [],
      loadQuota: async () => [],
    },
    { width: 110, height: 12 },
  );
  try {
    await waitForFrame(setup, (frame) => frame.includes("n new"));
    expect(screen(setup)).not.toContain("tab pc");
    setup.press("n");
    await waitForFrame(setup, (frame) => frame.includes("on ‹any computer›"));
    expect(screen(setup)).toContain("tab pc");
    setup.press("tab");
    await waitForFrame(setup, (frame) => frame.includes(`on ‹${localComputerName()}›`));
    setup.press("tab");
    await waitForFrame(setup, (frame) => frame.includes("on ‹work-box›"));
    setup.press("tab");
    await waitForFrame(setup, (frame) => frame.includes("on ‹any computer›"));
    setup.press("shift+tab");
    await waitForFrame(setup, (frame) => frame.includes("on ‹work-box›"));
    setup.press("escape");
    setup.press("n");
    await waitForFrame(setup, (frame) => frame.includes("on ‹any computer›"));
  } finally {
    setup.stop();
  }
});

test("the new-session picker names the preferred computer in its first choice", async () => {
  const setup = render(
    {
      initialSettings: { ...defaults, cloud: false, remotes: [{ ...remoteRoute, balance: "prefer" }] },
      onQuit: () => {},
      loadSessions: async () => [],
      loadQuota: async () => [],
    },
    { width: 110, height: 12 },
  );
  try {
    await waitForFrame(setup, (frame) => frame.includes("n new"));
    setup.press("n");
    await waitForFrame(setup, (frame) => frame.includes("on ‹work-box first›"));
    setup.press("tab");
    await waitForFrame(setup, (frame) => frame.includes(`on ‹${localComputerName()}›`));
    setup.press("tab");
    await waitForFrame(setup, (frame) => frame.includes("on ‹work-box›"));
    setup.press("tab");
    await waitForFrame(setup, (frame) => frame.includes("on ‹work-box first›"));
  } finally {
    setup.stop();
  }
});

test("the new-session picker names the computer Tab picks at any width, and offers none without remotes", async () => {
  const single = await frameAfter([], { width: 110, height: 12 }, ["n"], "new");
  expect(single).not.toContain("tab pc");
  expect(single).not.toContain("on ‹");
  for (const [width, label] of [
    [70, "on ‹work-box›"],
    [28, "on ‹wor"],
  ] as const) {
    const setup = render(
      {
        initialSettings: { ...defaults, cloud: false, remotes: [remoteRoute] },
        onQuit: () => {},
        loadSessions: async () => [],
        loadQuota: async () => [],
      },
      { width, height: 12 },
    );
    try {
      await waitForFrame(setup, (frame) => frame.includes("n new"));
      setup.press("n");
      await waitForFrame(setup, (frame) => frame.includes("[Auto]"));
      setup.press("shift+tab");
      await waitForFrame(setup, (frame) => frame.includes(label));
    } finally {
      setup.stop();
    }
  }
});
