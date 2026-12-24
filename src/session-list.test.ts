import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { offlineTime } from "./offline-time";
import {
  alertTitle,
  localComputerName,
  resolveSelection,
  selectionAt,
  sessionComputer,
  sessionRows,
  sessionStatus,
  sessionTitle,
  viewport,
} from "./session-list";
import { type Session, sessionIdentity } from "./sessions";

const parent: Session = {
  pid: 1,
  agent: "codex",
  title: "Fix retry",
  cwd: "/z/atlas",
  startedAt: 1,
  lastActiveAt: 20,
  place: { kind: "kiln", name: "parent" },
};
const child: Session = {
  pid: 2,
  parentSessionPid: 1,
  agent: "claude",
  title: "Review retry",
  cwd: "/a/other",
  startedAt: 2,
  place: { kind: "kiln", name: "child" },
};
const entries = (rows: ReturnType<typeof sessionRows>) =>
  rows.flatMap((row) => (row.kind === "session" ? [row.session.pid] : []));

test("daemon children nest by provider thread identity without process ancestry", () => {
  const root: Session = { ...parent, id: "root" };
  const nested: Session = {
    ...parent,
    pid: undefined,
    id: "child",
    parentSessionId: "root",
    place: { kind: "kiln", name: "child" },
  };
  expect(sessionRows([nested, root], "project", "", new Set()).filter((row) => row.kind === "session")).toHaveLength(1);
  expect(
    sessionRows([nested, root], "project", "", new Set([sessionIdentity(root)]))
      .filter((row) => row.kind === "session")
      .map((row) => row.depth),
  ).toEqual([0, 1]);
});

test("children expand or match with their parent", () => {
  const sessions = [child, parent];
  const collapsed = sessionRows(sessions, "project", "", new Set());
  expect(entries(collapsed)).toEqual([1]);
  expect(collapsed.find((row) => row.kind === "session")).toMatchObject({ children: 1, depth: 0 });
  expect(entries(sessionRows(sessions, "project", "", new Set([sessionIdentity(parent)])))).toEqual([1, 2]);
  expect(entries(sessionRows(sessions, "project", "Review", new Set()))).toEqual([1, 2]);
});

test("a collapsed parent still shows the path to a child waiting for input", () => {
  const middle: Session = { ...child, activity: "working" };
  const waiting: Session = {
    ...child,
    pid: 3,
    parentSessionPid: 2,
    activity: "waiting",
    place: { kind: "kiln", name: "w" },
  };
  const quiet: Session = { ...child, pid: 4, activity: "idle", place: { kind: "kiln", name: "q" } };
  const rows = sessionRows([waiting, quiet, middle, parent], "project", "", new Set());
  expect(entries(rows)).toEqual([1, 2, 3]);
  expect(rows.find((row) => row.kind === "session")).toMatchObject({ children: 2 });
  const stopped: Session = { ...waiting, lifecycle: "stopped" };
  expect(entries(sessionRows([stopped, middle, parent], "project", "", new Set()))).toEqual([1]);
});

test("directory groups sort by name and retain latest updates inside each group", () => {
  const recent: Session = { ...parent, pid: 4, lastActiveAt: 30 };
  const blog: Session = { ...parent, pid: 5, cwd: "/a/blog", lastActiveAt: 100 };
  const rows = sessionRows([blog, parent, recent], "project", "", new Set());
  expect(rows.filter((row) => row.kind === "header").map((row) => row.name)).toEqual(["atlas", "blog"]);
  expect(entries(rows)).toEqual([4, 1, 5]);
});

test("input requests remain visible and match their displayed status", () => {
  const orphan: Session = { ...child, pid: 3, parentSessionPid: undefined, activity: "waiting" };
  expect(entries(sessionRows([orphan], "project", "needs input", new Set()))).toEqual([3]);
  expect(entries(sessionRows([{ ...orphan, activity: "idle" }], "project", "", new Set()))).toEqual([3]);
});

const remoteSession: Session = {
  ...parent,
  pid: 9,
  id: "remote-1",
  title: "Tidy remote logs",
  place: { kind: "remote" },
  remote: {
    device: {
      name: "work-box",
      device: "my-nebula-device",
      paths: ["/z/atlas"],
      remoteRoot: "/srv/atlas",
      transport: ["nebula-ai", "devices", "ssh"],
    },
    name: "codex:remote-1",
    repository: "/srv/atlas",
  },
};

test("sessionTitle has no device prefix and sessionComputer names where each row runs", () => {
  expect(sessionTitle(remoteSession)).toBe("Tidy remote logs");
  expect(sessionComputer(remoteSession)).toBe("work-box");
  expect(sessionTitle(parent)).toBe("Fix retry");
  expect(sessionComputer(parent)).toBe(localComputerName());
  expect(localComputerName()).toBe(hostname().split(".")[0]);
  expect(localComputerName()).not.toContain(".");
  expect(
    sessionComputer({ ...parent, place: { kind: "cloud", id: "c1", title: "Task", url: "https://claude.ai/x" } }),
  ).toBeUndefined();
  expect(alertTitle("Fix retry", undefined)).toBe("Fix retry");
  expect(alertTitle("Tidy remote logs", "work-box")).toBe("Tidy remote logs (work-box)");
});

test("the filter matches the computer name for local and remote rows", () => {
  const ids = (filter: string) =>
    sessionRows([parent, remoteSession], "age", filter, new Set()).flatMap((row) =>
      row.kind === "session" ? [row.session.pid] : [],
    );
  expect(ids("work-box")).toEqual([9]);
  expect(ids("WORK-BOX")).toEqual([9]);
  expect(ids(localComputerName())).toEqual([1]);
});

test("the filter matches the status column's own words", () => {
  const waiting: Session = { ...parent, pid: 3, activity: "waiting" };
  expect(entries(sessionRows([parent, waiting], "age", "unknown", new Set()))).toEqual([1]);
  expect(entries(sessionRows([parent, waiting], "age", "needs input", new Set()))).toEqual([3]);
});

test("the cursor follows its session and rests in place when the session goes", () => {
  const other: Session = { ...parent, pid: 3 };
  const at = selectionAt([parent, other], 1);
  expect(resolveSelection([other, parent], at).index).toBe(0);
  expect(resolveSelection([parent], at).index).toBe(0);
  expect(resolveSelection([], at)).toEqual({ key: undefined, index: 0 });
});

test("project groups put a linked worktree under its repository", () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-repo-"));
  const repo = join(root, "atlas");
  const worktree = join(root, "atlas-fix");
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { stdout: "ignore", stderr: "ignore" });
  try {
    git("init", "-q", repo);
    git("-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init");
    git("-C", repo, "worktree", "add", "-q", worktree);
    const rows = sessionRows(
      [
        { ...parent, cwd: repo },
        { ...parent, pid: 3, cwd: join(worktree, "src") },
      ],
      "project",
      "",
      new Set(),
    );
    expect(rows.filter((row) => row.kind === "header")).toEqual([
      { kind: "header", key: `dir:${repo}`, name: "atlas", directory: repo },
    ]);
    expect(entries(rows)).toEqual([1, 3]);
    const separate = join(root, "work");
    git("init", "-q", separate, `--separate-git-dir=${join(root, "meta")}`);
    git("-C", separate, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "init");
    git("-C", separate, "worktree", "add", "-q", join(root, "work-fix"));
    expect(
      sessionRows(
        [
          { ...parent, cwd: separate },
          { ...parent, pid: 3, cwd: join(root, "work-fix") },
        ],
        "project",
        "",
        new Set(),
      ).filter((row) => row.kind === "header"),
    ).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a finished background job uses the same status word in its row and its detail line", () => {
  const job: Session = { ...parent, lifecycle: "completed", place: { kind: "job", id: "j", attach: [] } };
  const { label, hint } = sessionStatus(job);
  expect(hint.startsWith(label)).toBe(true);
});

test("ready and completed sessions keep distinct labels and tones", () => {
  const ready = sessionStatus({ ...parent, activity: "idle" });
  const completed = sessionStatus({ ...parent, activity: "idle", lifecycle: "completed" });
  expect(ready.label).toBe("ready");
  expect(completed.label).toBe("completed");
  expect(ready.tone).not.toBe(completed.tone);
});

test("an offline remote row shows offline since its computer last answered", () => {
  const offlineSince = new Date(2026, 11, 23, 22, 15).getTime();
  const now = new Date(2026, 11, 24, 9, 0).getTime();
  const remote = remoteSession.remote;
  if (!remote) throw new Error("expected a remote session");
  const session: Session = {
    ...remoteSession,
    lifecycle: "stopped",
    activity: "idle",
    remote: { ...remote, offlineSince },
  };
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    expect(sessionStatus(session)).toEqual({
      label: "offline",
      hint: "work-box offline since 23 Dec 22:15",
      tone: "muted",
    });
    expect(offlineTime(offlineSince, now)).toBe("23 Dec 22:15");
    const sameDay = new Date(2026, 11, 24, 8, 30).getTime();
    expect(offlineTime(sameDay, now)).toBe("08:30");
    expect(sessionStatus({ ...session, remote: { ...remote, offlineSince: sameDay } }).hint).toBe(
      "work-box offline since 08:30",
    );
    const rows = sessionRows([session], "project", "offline", new Set());
    expect(rows.flatMap((row) => (row.kind === "session" ? [row.session.remote?.device.name] : []))).toEqual([
      "work-box",
    ]);
  } finally {
    clock.mockRestore();
  }
});

test("the viewport counts a session's detail line and keeps its heading pinned", () => {
  const session = (pid: number, cwd: string): Session => ({
    ...parent,
    pid,
    cwd,
    place: { kind: "kiln", name: `${pid}` },
  });
  const sessions = [1, 2, 3, 4, 5].map((pid) => session(pid, "/a")).concat([session(6, "/b")]);
  const keys = sessionRows(sessions, "directory", "", new Set()).flatMap((row) =>
    row.kind === "session" && (row.session.pid ?? 0) >= 4 ? [row.key] : [],
  );
  const rows = sessionRows(sessions, "directory", "", new Set(keys));
  // Rows: /a, 1..5, /b, 6. Sessions 4 to 6 are expanded and add their detail line, so five lines hold two of them.
  const view = viewport(rows, 5, 5);
  expect(view.pinned?.kind === "header" && view.pinned.directory).toBe("/a");
  expect(view.rows.map((row) => (row.kind === "session" ? row.session.pid : row.key))).toEqual([4, 5]);
  // The heading of the next group shows with its session instead of staying pinned above it.
  const next = viewport(rows, 6, 3);
  expect(next.pinned).toBeUndefined();
  expect(next.rows.map((row) => (row.kind === "session" ? row.session.pid : row.key))).toEqual(["dir:/b", 6]);
  // Collapsed sessions take one line each.
  expect(viewport(rows, 1, 5)).toEqual({ pinned: undefined, rows: rows.slice(0, 4) });
});
