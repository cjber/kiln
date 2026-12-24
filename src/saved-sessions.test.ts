import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  attachParents,
  codexReplacedSessions,
  continuationDigest,
  forget,
  reconcile,
  recordClosed,
  recordSpawn,
  rememberParents,
  reparent,
  restartStopped,
  type Saved,
  savedRow,
  spawnRecord,
} from "./saved-sessions";
import type { Session } from "./sessions";
import { killServer } from "./tmux-server";

const running: Session = {
  agent: "claude",
  id: "a",
  pid: 10,
  title: "fix the build",
  cwd: "/repo",
  startedAt: 1,
  place: { kind: "kiln", name: "claude-1" },
};
const dead = () => false;
const unknown = () => undefined;

test("a session saved in an earlier boot comes back stopped, until it is running again", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  expect(saved).toEqual([
    {
      agent: "claude",
      id: "a",
      cwd: "/repo",
      title: "fix the build",
      startedAt: 1,
      lastActiveAt: undefined,
      boot: "boot-1",
      pid: 10,
    },
  ]);

  const restarted = reconcile(saved, [], "boot-2", 0, dead, unknown);
  expect(restarted.saved).toEqual(saved);
  expect(restarted.stopped).toMatchObject([
    { agent: "claude", id: "a", title: "fix the build", cwd: "/repo", lifecycle: "stopped", place: { kind: "saved" } },
  ]);
  expect(restarted.stopped[0]?.pid).toBeUndefined();

  const resumed = reconcile(
    saved,
    [{ ...running, pid: 20, processStart: 500 }],
    "boot-2",
    0,
    (pid) => pid === 20,
    () => 500,
  );
  expect(resumed.stopped).toEqual([]);
  expect(resumed.saved).toMatchObject([{ id: "a", boot: "boot-2", pid: 20 }]);
});

test("a stopped session keeps the account its running process was on", () => {
  const { saved } = reconcile([], [{ ...running, agent: "codex", account: "work" }], "boot-1", 0, dead, unknown);
  expect(saved).toMatchObject([{ agent: "codex", account: "work" }]);
  const restarted = reconcile(saved, [], "boot-2", 0, dead, unknown);
  expect(restarted.stopped).toMatchObject([{ agent: "codex", account: "work", lifecycle: "stopped" }]);
});

test("a spawned session seen running keeps what its spawn recorded for a restart on another account", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  const recorded = saved.map((item) => ({
    ...item,
    account: "work",
    brief: "fix it",
    tried: "home",
    interactive: true,
  }));
  const again = reconcile(recorded, [running], "boot-1", 1, dead, unknown);
  expect(again.saved).toMatchObject([{ account: "work", brief: "fix it", tried: "home", interactive: true }]);
});

test("a session killed in this boot whose spawn pane is still dead comes back stopped (#276)", () => {
  const spawned = { ...running, place: { kind: "kiln" as const, name: "claude-a" } };
  const { saved } = reconcile([], [spawned], "boot-1", 0, dead, unknown);
  const withPane = saved.map((item) => ({ ...item, pane: "claude-a" }));
  const deadPane = (pane: string) => pane === "claude-a";
  // Long after the kill, a pane nothing reaped still says the session was cut off, not closed.
  const killed = reconcile(withPane, [], "boot-1", 10_000_000, dead, unknown, () => true, deadPane);
  expect(killed.stopped).toMatchObject([{ id: "a", lifecycle: "stopped", place: { kind: "saved" } }]);
  expect(reconcile(killed.saved, [], "boot-1", 20_000_000, dead, unknown, () => true, deadPane).stopped).toHaveLength(
    1,
  );
  // Once the pane is gone, a session that quit in this boot was closed, as before.
  const reaped = reconcile(
    killed.saved,
    [],
    "boot-1",
    20_000_000,
    dead,
    unknown,
    () => true,
    () => false,
  );
  expect(reaped.stopped).toEqual([]);
  // A child's parent decides whether to run it again, so its dead pane does not offer it.
  const child = withPane.map((item) => ({ ...item, parent: "claude:p", goneAt: 0 }));
  expect(reconcile(child, [], "boot-1", 10_000_000, dead, unknown, () => true, deadPane).stopped).toEqual([]);
});

test("a session whose tmux server died in this boot comes back stopped, unlike one closed under a live server (#423)", () => {
  const server = 500;
  const serverAlive = (pid: number) => pid === server;
  const serverStart = (pid: number) => (pid === server ? 7 : undefined);
  const { saved } = reconcile([], [running], "boot-1", 0, serverAlive, serverStart, () => true, undefined, undefined, {
    server: server,
    paneIds: new Map([[10, "%1"]]),
  });
  expect(saved).toMatchObject([{ id: "a", server, serverStart: 7, paneId: "%1" }]);
  // The server is killed with its sessions; there is no pane left to read an exit from, and it stays stopped for good.
  const killed = reconcile(saved, [], "boot-1", 10_000_000, dead, unknown, () => true);
  expect(killed.stopped).toMatchObject([{ id: "a", lifecycle: "stopped", place: { kind: "saved" } }]);
  expect(reconcile(killed.saved, [], "boot-1", 20_000_000, dead, unknown, () => true).stopped).toHaveLength(1);
  // A new server under the old pid is not the one the session ran in.
  const reused = (pid: number) => (pid === server ? 8 : undefined);
  expect(reconcile(saved, [], "boot-1", 10_000_000, serverAlive, reused, () => true).stopped).toHaveLength(1);
  // A session that quit while its server ran on was closed, as before, after the shutdown window.
  const closed = reconcile(saved, [], "boot-1", 1_000, serverAlive, serverStart, () => true);
  expect(closed.stopped).toEqual([]);
  expect(reconcile(closed.saved, [], "boot-1", 200_000, serverAlive, serverStart, () => true).saved).toHaveLength(1);
  expect(reconcile(closed.saved, [], "boot-1", 1_000_000, serverAlive, serverStart, () => true).saved).toEqual([]);
  // A child's parent decides whether to run it again.
  const child = saved.map((item) => ({ ...item, parent: "claude:p" }));
  expect(reconcile(child, [], "boot-1", 10_000_000, dead, unknown, () => true).stopped).toEqual([]);
});

test("a listing whose process quit before it was written leaves a stopped session stopped", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  const stale = reconcile(saved, [{ ...running, pid: 20 }], "boot-2", 0, dead, unknown);
  expect(stale.saved).toEqual(saved);
  expect(reconcile(stale.saved, [], "boot-2", 0, dead, unknown).stopped).toMatchObject([
    { id: "a", lifecycle: "stopped" },
  ]);
});

test("a listing whose pid now belongs to another process leaves a stopped session stopped", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  const reused = reconcile(
    saved,
    [{ ...running, pid: 20, processStart: 500 }],
    "boot-2",
    0,
    () => true,
    () => 900,
  );
  expect(reused.saved).toEqual(saved);
});

test("a session closed during the same boot is dropped once kiln has outlived the shutdown window", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  const gone = reconcile(saved, [], "boot-1", 1_000, dead, unknown);
  expect(gone.stopped).toEqual([]);
  expect(gone.saved).toMatchObject([{ id: "a", goneAt: 1_000 }]);
  // A shutdown that ends kiln inside the wait leaves the record for the next boot.
  expect(reconcile(gone.saved, [], "boot-2", 2_000, dead, unknown).stopped).toHaveLength(1);
  expect(reconcile(gone.saved, [], "boot-1", 60_000, dead, unknown).saved).toHaveLength(1);
  expect(reconcile(gone.saved, [], "boot-1", 121_000, dead, unknown).saved).toHaveLength(1);
  expect(reconcile(gone.saved, [], "boot-1", 901_000, dead, unknown).saved).toEqual([]);
  expect(reconcile(gone.saved, [running], "boot-1", 60_000, dead, unknown).saved[0]?.goneAt).toBeUndefined();
});

test("a conversation gone during an orderly shutdown is offered after a reboot within the window (#498)", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  const gone = reconcile(saved, [], "boot-1", 1_000, dead, unknown);
  expect(gone.stopped).toEqual([]);
  // Five minutes later, while the same boot is still up, the row stays hidden and a reboot offers it as stopped.
  const fiveMinutes = reconcile(gone.saved, [], "boot-1", 301_000, dead, unknown);
  expect(fiveMinutes.stopped).toEqual([]);
  expect(fiveMinutes.saved).toHaveLength(1);
  expect(reconcile(fiveMinutes.saved, [], "boot-2", 301_001, dead, unknown).stopped).toMatchObject([
    { id: "a", lifecycle: "stopped", place: { kind: "saved" } },
  ]);
  // Twenty minutes into the same boot the row is gone, so the reboot has nothing to offer.
  const expired = reconcile(gone.saved, [], "boot-1", 1_201_000, dead, unknown);
  expect(expired.saved).toEqual([]);
  expect(reconcile(expired.saved, [], "boot-2", 1_201_001, dead, unknown).stopped).toEqual([]);
  // A session closed through kiln, or a child, only gets the normal 120 s wait.
  const close = (item: Saved) => item.id === "a";
  const closed = reconcile(
    saved,
    [],
    "boot-1",
    1_000,
    dead,
    unknown,
    () => true,
    undefined,
    undefined,
    undefined,
    close,
  );
  expect(
    reconcile(closed.saved, [], "boot-1", 301_000, dead, unknown, () => true, undefined, undefined, undefined, close)
      .saved,
  ).toEqual([]);
  expect(
    reconcile(closed.saved, [], "boot-2", 60_000, dead, unknown, () => true, undefined, undefined, undefined, close)
      .stopped,
  ).toEqual([]);
  const child = gone.saved.map((item) => ({ ...item, parent: "claude:p" }));
  expect(reconcile(child, [], "boot-1", 301_000, dead, unknown).saved).toEqual([]);
  expect(reconcile(child, [], "boot-2", 301_000, dead, unknown).stopped).toEqual([]);
});

test("only top-level terminal sessions with a conversation are saved", () => {
  const { saved } = reconcile(
    [],
    [
      { ...running, id: undefined },
      { ...running, id: "child", parentSessionPid: 10 },
      { ...running, id: "--flag" },
      { ...running, id: "job", place: { kind: "job", id: "0b276145", attach: [] } },
      { ...running, id: "kitty", pid: 11, place: { kind: "kitty", socket: "unix:/k", windowId: 1 } },
      { ...running, agent: "codex", id: "thread", pid: undefined, place: { kind: "thread", id: "thread", attach: [] } },
    ],
    "boot-1",
    0,
    dead,
    unknown,
  );
  expect(saved.map((item) => item.id)).toEqual(["kitty", "thread"]);
});

test("a process that moved to a new conversation replaces its record", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  expect(reconcile(saved, [{ ...running, id: "b" }], "boot-1", 0, dead, unknown).saved.map((item) => item.id)).toEqual([
    "b",
  ]);
});

test("a stopped row is hidden while its conversation is listed some other way", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  const job: Session = { ...running, pid: undefined, place: { kind: "job", id: "0b276145", attach: [] } };
  const result = reconcile(saved, [job], "boot-2", 0, dead, unknown);
  expect(result.stopped).toEqual([]);
  expect(result.saved).toHaveLength(1);
});

test("a row whose conversation its provider lists as finished is dropped, not offered after a restart", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  const done: Session = {
    ...running,
    pid: undefined,
    lifecycle: "completed",
    place: { kind: "job", id: "0b276145", attach: [] },
  };
  expect(reconcile(saved, [done], "boot-1", 0, () => true, unknown).saved).toEqual([]);
  expect(reconcile(saved, [done], "boot-2", 0, dead, unknown)).toEqual({ saved: [], stopped: [] });
});

test("a row from an earlier boot whose conversation is gone is dropped, not offered", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  // A running session is saved before its provider has written anything.
  expect(
    reconcile(
      saved,
      [],
      "boot-1",
      0,
      () => true,
      unknown,
      () => false,
    ).saved,
  ).toHaveLength(1);
  expect(reconcile(saved, [], "boot-2", 0, dead, unknown, () => false)).toEqual({ saved: [], stopped: [] });
});

test("a process missing from one listing is kept while it is still there", () => {
  const { saved } = reconcile([], [running], "boot-1", 0, dead, unknown);
  const gone = reconcile(saved, [], "boot-1", 1_000, dead, unknown);
  const unlisted = reconcile(gone.saved, [], "boot-1", 500_000, () => true, unknown);
  expect(unlisted.saved).toMatchObject([{ id: "a", boot: "boot-1" }]);
  expect(unlisted.saved[0]?.goneAt).toBeUndefined();
});

test("the saved list is stored, and forgetting removes one session from it", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const ids = () =>
    new Database(path, { readonly: true })
      .query<{ id: string }, []>("SELECT id FROM sessions ORDER BY id")
      .all()
      .map((row) => row.id);
  expect(restartStopped([running, { ...running, id: "b", pid: 11 }], new Set(), path)).toEqual([]);
  expect(ids()).toEqual(["a", "b"]);
  forget(running, path);
  expect(ids()).toEqual(["b"]);
});

test("a child handed to its grandparent keeps that parent, recorded or not", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const grandparent: Session = { ...running, id: "lead" };
  const spawned: Session = { ...running, id: "child" };
  recordSpawn({ agent: "claude", id: "child", cwd: "/repo", parent: "claude:gone", startedAt: 2 }, path);
  reparent(spawned, grandparent, path);
  expect(attachParents([spawned], path)[0]?.spawnParent).toBe("claude:lead");
  const unrecorded: Session = { ...running, id: "other" };
  reparent(unrecorded, grandparent, path);
  expect(attachParents([unrecorded], path)[0]?.spawnParent).toBe("claude:lead");
});

test("a session whose server died after its conversation was removed is not listed stopped (#424)", () => {
  const server = 500;
  const { saved } = reconcile(
    [],
    [running],
    "boot-1",
    0,
    (pid) => pid === server,
    () => 7,
    () => true,
    undefined,
    undefined,
    { server: server, paneIds: new Map([[10, "%1"]]) },
  );
  // Resume would refuse a Claude conversation with no transcript, as the earlier-boot rows are checked.
  const killed = reconcile(saved, [], "boot-1", 10_000_000, dead, unknown, () => false);
  expect(killed.stopped).toEqual([]);
  expect(reconcile(killed.saved, [], "boot-1", 20_000_000, dead, unknown, () => false).saved).toEqual([]);
});

test("a top-level spawn whose server dies before discovery reads it is listed stopped (#424)", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const server = Bun.spawn(["sleep", "60"]);
  const agent = Bun.spawn(["sleep", "60"]);
  try {
    recordSpawn(
      {
        agent: "codex",
        id: "spawned",
        cwd: "/repo",
        startedAt: 1,
        pid: agent.pid,
        pane: "codex-spawned",
        server: server.pid,
      },
      path,
    );
    server.kill("SIGKILL");
    agent.kill("SIGHUP");
    await Promise.all([server.exited, agent.exited]);
    expect(restartStopped([], new Set(), path).map((session) => session.id)).toEqual(["spawned"]);
  } finally {
    for (const child of [server, agent]) child.kill();
  }
});

test("a session quit before its server was killed stays closed, though no discovery saw it gone (#424)", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const server = Bun.spawn(["sleep", "60"]);
  const quit = Bun.spawn(["sleep", "60"]);
  const cut = Bun.spawn(["sleep", "60"]);
  const paneIds = new Map([
    [quit.pid, "%1"],
    [cut.pid, "%2"],
  ]);
  try {
    const listing: Session[] = [
      { ...running, agent: "codex", pid: quit.pid },
      { ...running, agent: "codex", id: "b", pid: cut.pid, place: { kind: "kiln", name: "claude-2" } },
    ];
    restartStopped(listing, new Set(["claude-1", "claude-2"]), path, { server: server.pid, paneIds });
    quit.kill();
    await quit.exited;
    // The server's pane-exited hook reports the exit at once; the server is killed before any discovery runs.
    recordClosed("%1", server.pid, path);
    server.kill("SIGKILL");
    cut.kill("SIGHUP");
    await Promise.all([server.exited, cut.exited]);
    expect(restartStopped([], new Set(), path).map((session) => session.id)).toEqual(["b"]);
  } finally {
    for (const child of [server, quit, cut]) child.kill();
  }
});

test("a close names the pane, not the process discovery listed in it (#424)", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const server = Bun.spawn(["sleep", "60"]);
  // An npm Codex's pane runs a node wrapper, and discovery lists the native child under it, another pid.
  const agent = Bun.spawn(["sleep", "60"]);
  try {
    const kiln = { server: server.pid, paneIds: new Map([[agent.pid, "%7"]]) };
    restartStopped([{ ...running, agent: "codex", pid: agent.pid }], new Set(["claude-1"]), path, kiln);
    agent.kill();
    await agent.exited;
    recordClosed("%7", server.pid, path);
    server.kill("SIGKILL");
    await server.exited;
    expect(restartStopped([], new Set(), path)).toEqual([]);
  } finally {
    for (const child of [server, agent]) child.kill();
  }
});

test("a listing taken before a session quit cannot undo its close (#424)", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const server = Bun.spawn(["sleep", "60"]);
  const agent = Bun.spawn(["sleep", "60"]);
  try {
    const kiln = { server: server.pid, paneIds: new Map([[agent.pid, "%1"]]) };
    const listing: Session[] = [{ ...running, agent: "codex", pid: agent.pid }];
    restartStopped(listing, new Set(["claude-1"]), path, kiln);
    agent.kill();
    await agent.exited;
    recordClosed("%1", server.pid, path);
    // A listing that saw the agent running before it quit is written after the close.
    restartStopped(listing, new Set(["claude-1"]), path, kiln);
    server.kill("SIGKILL");
    await server.exited;
    expect(restartStopped([], new Set(), path)).toEqual([]);
  } finally {
    for (const child of [server, agent]) child.kill();
  }
});

test("a session quit before a restart is not offered after it (#424)", () => {
  const kiln = { server: 500, paneIds: new Map([[10, "%1"]]) };
  const { saved } = reconcile(
    [],
    [running],
    "boot-1",
    0,
    dead,
    () => 7,
    () => true,
    undefined,
    undefined,
    kiln,
  );
  const closed = (item: { paneId?: string }) => item.paneId === "%1";
  const after = reconcile(saved, [], "boot-2", 0, dead, unknown, () => true, undefined, undefined, undefined, closed);
  expect(after).toEqual({ saved: [], stopped: [] });
  // Without that evidence the restart cut it off.
  expect(reconcile(saved, [], "boot-2", 0, dead, unknown).stopped).toHaveLength(1);
});

test("a session quit in its kiln pane, even after a respawn, is recorded closed by the server's pane-exited hook (#424)", async () => {
  const state = mkdtempSync(join(tmpdir(), "kiln-saved-"));
  const path = join(state, "kiln", "sessions.sqlite");
  const server = `kiln-closed-${process.pid}`;
  const env = { ...Bun.env, KILN_TMUX_SERVER: server, XDG_STATE_HOME: state, TMUX: "", TMUX_PANE: "" };
  const tmux = (...args: string[]) =>
    Bun.spawnSync(["tmux", "-L", server, ...args], { stdout: "pipe", stderr: "pipe", env })
      .stdout.toString()
      .trim();
  const kilnRun = (code: string) =>
    Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { respawn, start } from ${JSON.stringify(join(import.meta.dir, "tmux"))};
        import { closedHook } from ${JSON.stringify(join(import.meta.dir, "spawn"))};
        process.exit((${code}) ? 0 : 1);`,
      ],
      { env },
    ).exitCode;
  try {
    expect(kilnRun(`start("agent", "/", ["sh", "-c", "read line"], "agent", false, undefined, {}, closedHook())`)).toBe(
      0,
    );
    // Another session stays open, as one usually is: tmux before 3.8 runs no hook for the last session's pane.
    tmux("new-session", "-d", "-s", "other", "sleep", "600");
    const [serverPid, paneId] = tmux("display-message", "-p", "-t", "=agent:", "#{pid} #{pane_id}").split(" ");
    // The row holds whatever process discovery listed, which need not be the pane's own.
    restartStopped(
      [{ ...running, agent: "codex", pid: 4_242, place: { kind: "kiln", name: "agent" } }],
      new Set(["agent"]),
      path,
      { server: Number(serverPid), paneIds: new Map([[4_242, paneId as string]]) },
    );
    // A Codex reconnect replaces the command in place, then releases the pane once the new one runs.
    expect(kilnRun(`respawn("agent", "/", ["sh", "-c", "read line"])`)).toBe(0);
    tmux("set-option", "-w", "-t", "=agent:", "remain-on-exit", "off");
    // A person quits the agent; the server runs on long enough for the hook, then is killed before any discovery.
    tmux("send-keys", "-t", "=agent:", "Enter");
    // The hook's kiln writes while this polls, so wait on its lock as the product's readers do.
    const db = new Database(path);
    db.exec("PRAGMA busy_timeout=5000");
    const closed = () => db.query<{ pane: string }, []>("SELECT pane FROM closed").all();
    for (let tries = 0; closed().length === 0 && tries < 80; tries++) await Bun.sleep(50);
    expect(closed()).toEqual([{ pane: paneId as string }]);
    db.close();
    process.kill(Number(serverPid), "SIGKILL");
    while (existsSync(`/proc/${serverPid}`)) await Bun.sleep(10);
    expect(restartStopped([], new Set(), path)).toEqual([]);
  } finally {
    killServer(server);
  }
});
test("a session its tmux server took down is listed stopped from the state file (#423)", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  // Stand-ins for kiln's tmux server and the agents in its panes.
  const server = Bun.spawn(["sleep", "60"]);
  const closed = Bun.spawn(["sleep", "60"]);
  const cut = Bun.spawn(["sleep", "60"]);
  const panes = new Set(["claude-1", "claude-2"]);
  const kiln = {
    server: server.pid,
    paneIds: new Map([
      [closed.pid, "%1"],
      [cut.pid, "%2"],
    ]),
  };
  try {
    const listing: Session[] = [
      { ...running, agent: "codex", pid: closed.pid },
      { ...running, agent: "codex", id: "b", pid: cut.pid, place: { kind: "kiln", name: "claude-2" } },
    ];
    restartStopped(listing, panes, path, kiln);
    closed.kill();
    await closed.exited;
    // One agent quits while its server runs on, so it was closed.
    expect(restartStopped([listing[1] as Session], panes, path, kiln)).toEqual([]);
    server.kill("SIGKILL");
    cut.kill("SIGHUP");
    await Promise.all([server.exited, cut.exited]);
    // The server is gone, with no exit recorded for its panes: only the session it still held was cut off.
    expect(restartStopped([], new Set(), path).map((session) => session.id)).toEqual(["b"]);
    expect(restartStopped([], new Set(), path).map((session) => session.id)).toEqual(["b"]);
  } finally {
    for (const child of [server, closed, cut]) child.kill();
  }
});

test("a state file a newer kiln gave another column still lists the sessions a restart stopped", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const terminal: Session = { ...running, agent: "codex" };
  recordSpawn({ agent: "opencode", id: "child", cwd: "/repo", parent: "codex:a", startedAt: 2 }, path);
  restartStopped([terminal], new Set(), path);
  const db = new Database(path);
  db.exec("ALTER TABLE sessions ADD COLUMN future TEXT; UPDATE sessions SET boot = 'earlier';");
  db.close();
  // The child from the earlier boot is dropped, so the list is written back into the wider table.
  expect(restartStopped([], new Set(), path).map((session) => session.id)).toEqual(["a"]);
  expect(
    new Database(path, { readonly: true })
      .query<{ id: string }, []>("SELECT id FROM sessions")
      .all()
      .map((row) => row.id),
  ).toEqual(["a"]);
});

test("a state file that cannot be read is an error, not an empty list", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "not a database");
  expect(() => restartStopped([], new Set(), path)).toThrow();
});

test("a fresh process lists unchanged stopped sessions while another connection holds the write lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-saved-locked-"));
  const path = join(dir, "sessions.sqlite");
  recordSpawn({ agent: "codex", id: "stopped-one", cwd: dir, startedAt: 1 }, path);
  const holder = new Database(path);
  try {
    holder.query("UPDATE sessions SET boot = 'earlier-boot' WHERE id = 'stopped-one'").run();
    holder.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    // A subprocess opens the state file with an empty module cache, as a fresh `kiln resume` does. Its listing
    // changes nothing, so neither opening the database nor refreshing it needs the write lock the holder keeps.
    const script = `
      import { restartStopped } from ${JSON.stringify(join(import.meta.dir, "saved-sessions"))};
      const stopped = restartStopped([], new Set(), process.env.KILN_TEST_DB);
      process.stdout.write(JSON.stringify(stopped));
    `;
    const run = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...Bun.env, KILN_TEST_DB: path, TMUX: "", TMUX_PANE: "" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toMatchObject([
      { agent: "codex", id: "stopped-one", cwd: dir, lifecycle: "stopped", place: { kind: "saved" } },
    ]);
  } finally {
    holder.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("a running child that has not changed is listed while another connection holds the write lock", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-child-")), "sessions.sqlite");
  const child: Session = {
    agent: "claude",
    id: "child-one",
    pid: process.pid,
    cwd: "/work",
    startedAt: 1,
    spawnParent: "claude:parent-one",
    place: { kind: "kiln", name: "child-pane" },
  };
  restartStopped([child], new Set(["child-pane"]), path);
  const holder = new Database(path);
  try {
    holder.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    expect(restartStopped([child], new Set(["child-pane"]), path)).toEqual([]);
  } finally {
    holder.close();
  }
}, 15_000);

test("slow probes run without the write lock, and their answers are reused inside it", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-saved-probe-"));
  const path = join(dir, "sessions.sqlite");
  const log = join(dir, "probes.log");
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  // A fake tmux that tries for the write lock with no wait and records whether another process holds it. A cut-off
  // pane (dead with status 1) is reported, so a probe under the write lock fails to lock and marks it busy.
  writeFileSync(
    join(bin, "tmux"),
    `#!${process.execPath}
import { Database } from "bun:sqlite";
import { appendFileSync } from "node:fs";
const db = new Database(process.env.KILN_TEST_DB, { strict: true });
db.exec("PRAGMA busy_timeout=0");
let lock = "busy";
try {
  db.exec("BEGIN IMMEDIATE");
  lock = "free";
} catch {}
db.close();
appendFileSync(process.env.KILN_TEST_LOG, lock + "\\n");
if (process.argv.includes("display-message")) process.stdout.write("1 1 0 %1 gen 123 456\\n");
else process.stdout.write("pane output\\n");
`,
    { mode: 0o755 },
  );
  try {
    // A spawn from this boot whose process is gone; `endedPane` on its pane decides whether it was cut off.
    recordSpawn({ agent: "codex", id: "cut-one", cwd: dir, startedAt: 1, pane: "cut-pane" }, path);
    // Also a running session to save, so this listing really changes a row and runs the write pass under the lock.
    const live: Session = {
      agent: "codex",
      id: "live-one",
      pid: process.pid,
      cwd: dir,
      startedAt: 2,
      place: { kind: "kiln", name: "live-pane" },
    };
    const script = `
      import { restartStopped } from ${JSON.stringify(join(import.meta.dir, "saved-sessions"))};
      const stopped = restartStopped(JSON.parse(process.env.KILN_TEST_SESSIONS ?? "[]"), new Set(["cut-pane"]), process.env.KILN_TEST_DB);
      process.stdout.write(JSON.stringify(stopped));
    `;
    const run = Bun.spawnSync([process.execPath, "-e", script], {
      env: {
        ...Bun.env,
        PATH: `${bin}:${Bun.env.PATH ?? ""}`,
        KILN_TEST_DB: path,
        KILN_TEST_LOG: log,
        KILN_TEST_SESSIONS: JSON.stringify([live]),
        TMUX: "",
        TMUX_PANE: "",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect((JSON.parse(run.stdout.toString()) as Session[]).map((session) => session.id)).toEqual(["cut-one"]);
    expect(savedRow({ agent: "codex", id: "live-one" }, path)).toBeDefined();
    const locks = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
    expect(locks.length).toBeGreaterThan(0);
    expect(locks.filter((lock) => lock !== "free")).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

test("a parent recorded for a spawn survives reconciliation and reaches the session", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  recordSpawn(
    { agent: "opencode", id: "child", cwd: "/repo", title: "task", parent: "claude:parent", startedAt: 2 },
    path,
  );
  const child: Session = {
    agent: "opencode",
    id: "child",
    pid: 30,
    cwd: "/repo",
    startedAt: 2,
    place: { kind: "thread", id: "child", attach: [] },
  };
  restartStopped([child], new Set(), path);
  expect(attachParents([child], path)[0]?.spawnParent).toBe("claude:parent");
  expect(restartStopped([child], new Set(), path)).toEqual([]);
  expect(attachParents([child], path)[0]?.spawnParent).toBe("claude:parent");
});

test("a headless child keeps the parent ancestry found while its process ran, while its provider lists it", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const parent: Session = {
    agent: "claude",
    id: "lead",
    pid: 10,
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "kiln", name: "claude-lead" },
  };
  const running: Session = {
    agent: "opencode",
    id: "ses_child",
    pid: 40,
    parentSessionPid: 10,
    cwd: "/repo",
    startedAt: 2,
    place: { kind: "elsewhere" },
  };
  rememberParents(attachParents([parent, running], path), path);
  // The run has exited; the OpenCode service still lists the session, with no process to trace.
  const { pid: _pid, parentSessionPid: _ancestor, ...finished } = running;
  restartStopped([parent, finished], new Set(), path);
  expect(attachParents([parent, finished], path)[1]?.spawnParent).toBe("claude:lead");
  // A provider parent outranks ancestry, so nothing is recorded for a child that has one.
  const provided = { ...running, id: "ses_other", parentSessionId: "lead", parentSessionAgent: "claude" as const };
  rememberParents([parent, provided], path);
  expect(attachParents([provided], path)[0]?.spawnParent).toBeUndefined();
});

test("a child row stays while its session is listed, and is dropped like any closed one after", () => {
  const child = {
    agent: "opencode" as const,
    id: "ses_child",
    cwd: "/repo",
    parent: "claude:lead",
    startedAt: 2,
    boot: "b",
  };
  const listed: Session = {
    agent: "opencode",
    id: "ses_child",
    cwd: "/repo",
    startedAt: 2,
    place: { kind: "elsewhere" },
  };
  // Long after its process exited, a child its provider still lists keeps its row and its parent.
  const exited = { ...child, pid: 40, goneAt: 0 };
  expect(reconcile([exited], [listed], "b", 200_000, () => false, unknown).saved).toEqual([
    { ...exited, goneAt: undefined },
  ]);
  const gone = reconcile([child], [], "b", 0, () => false, unknown).saved;
  expect(reconcile(gone, [], "b", 200_000, () => false, unknown).saved).toEqual([]);
});

test("a parent read from a detached run's environment is recorded once, and outlives the run", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const detached: Session = {
    agent: "opencode",
    id: "ses_detached",
    pid: 50,
    spawnParent: "claude:lead",
    cwd: "/repo",
    startedAt: 3,
    place: { kind: "elsewhere" },
  };
  rememberParents([detached], path);
  const { pid: _pid, spawnParent: _parent, ...finished } = detached;
  expect(attachParents([finished], path)[0]?.spawnParent).toBe("claude:lead");
});

test("a restart never turns a child into a stopped session", () => {
  const child = {
    agent: "opencode" as const,
    id: "ses_child",
    cwd: "/repo",
    parent: "claude:lead",
    startedAt: 2,
    boot: "b",
  };
  const after = reconcile([child], [], "c", 0, () => false, unknown);
  expect(after.stopped).toEqual([]);
  expect(after.saved).toEqual([]);
  // One its provider still lists keeps its row and parent across the restart, as nesting needs.
  const listed: Session = {
    agent: "opencode",
    id: "ses_child",
    cwd: "/repo",
    startedAt: 2,
    place: { kind: "elsewhere" },
  };
  expect(reconcile([child], [listed], "c", 0, () => false, unknown)).toEqual({
    saved: [{ ...child, boot: "c" }],
    stopped: [],
  });
});

test("a headless OpenCode run is never saved, even when its parent is unknown", () => {
  const run: Session = {
    agent: "opencode",
    id: "ses_run",
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "thread", id: "ses_run", attach: ["opencode", "--session", "ses_run"] },
  };
  const codex: Session = { ...run, agent: "codex", id: "thread", place: { kind: "thread", id: "thread", attach: [] } };
  expect(reconcile([], [run, codex], "b", 0, () => false, unknown).saved.map((item) => item.agent)).toEqual(["codex"]);
});

test("a spawn is found by its pane after its process has gone, even when its row moved to a thread id", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  recordSpawn(
    {
      agent: "codex",
      id: "40:7",
      cwd: "/repo",
      title: "audit",
      parent: "claude:lead",
      startedAt: 7,
      pid: 40,
      pane: "codex-1",
    },
    path,
  );
  expect(spawnRecord("codex-1", path)).toMatchObject({ agent: "codex", id: "40:7", parent: "claude:lead" });
  expect(spawnRecord("other", path)).toBeUndefined();
  // The row moves to the thread id once Codex names it, and keeps the pane its exit hook still names.
  restartStopped(
    [{ agent: "codex", id: "thread", pid: 40, cwd: "/repo", startedAt: 7, place: { kind: "kiln", name: "c" } }],
    new Set(),
    path,
  );
  expect(spawnRecord("codex-1", path)).toMatchObject({ agent: "codex", id: "thread", pane: "codex-1" });
});

test("a spawned run keeps the start time its exit hook was bound to while it runs", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  recordSpawn(
    {
      agent: "claude",
      id: "child",
      cwd: "/repo",
      parent: "codex:lead",
      startedAt: 5_000,
      pid: 40,
      pane: "claude-child",
    },
    path,
  );
  // The listing reads the process's own start time, which is not the run's.
  restartStopped(
    [
      {
        agent: "claude",
        id: "child",
        pid: 40,
        cwd: "/repo",
        startedAt: 4_990,
        place: { kind: "kiln", name: "claude-child" },
      },
    ],
    new Set(),
    path,
  );
  expect(spawnRecord("claude-child", path)).toMatchObject({ startedAt: 5_000, parent: "codex:lead" });
  // Resumed in a pane of its own, as `kiln resume` starts it, the conversation is a later run than the spawn's.
  restartStopped(
    [
      {
        agent: "claude",
        id: "child",
        pid: 41,
        cwd: "/repo",
        startedAt: 9_000,
        place: { kind: "kiln", name: "claude-0123456789abcdef" },
      },
    ],
    new Set(),
    path,
  );
  expect(spawnRecord("claude-child", path)).toMatchObject({ startedAt: 9_000 });
});

test("a spawned Codex run keeps its parent, title and predecessors once its thread id is known", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  recordSpawn(
    {
      agent: "codex",
      id: "40:7",
      cwd: "/repo",
      title: "audit",
      parent: "claude:lead",
      startedAt: 7,
      pid: 40,
      replacedSessions: "claude:coordinator",
      continuationDigest: continuationDigest("fixture-proof"),
    },
    path,
  );
  const unnamed: Session = { agent: "codex", pid: 40, cwd: "/repo", startedAt: 7, place: { kind: "kiln", name: "c" } };
  expect(attachParents([unnamed], path)[0]).toMatchObject({ spawnParent: "claude:lead", title: "audit" });

  const named = { ...unnamed, id: "0193-thread" };
  expect(attachParents([named], path)[0]).toMatchObject({ spawnParent: "claude:lead", title: "audit" });
  // Saving the run under its thread id replaces the row recorded for its process.
  restartStopped([named], new Set(), path);
  expect(attachParents([named], path)[0]).toMatchObject({ spawnParent: "claude:lead", title: "audit" });
  expect(restartStopped([named], new Set(), path)).toEqual([]);
  expect(attachParents([named], path)[0]).toMatchObject({ spawnParent: "claude:lead", title: "audit" });
  expect(codexReplacedSessions(named.id, "fixture-proof", path)).toEqual(["claude:coordinator"]);
  expect(codexReplacedSessions(named.id, "wrong-proof", path)).toEqual([]);
  expect(codexReplacedSessions("other-thread", "fixture-proof", path)).toEqual([]);
  recordSpawn({ ...named, title: "reconciled" }, path);
  expect(savedRow(named, path)?.replacedSessions).toBe("claude:coordinator");
  const resumed = { ...named, pid: 41, startedAt: 8, place: { kind: "kiln" as const, name: "resumed" } };
  restartStopped([resumed], new Set(), path);
  expect(savedRow(resumed, path)?.replacedSessions).toBeUndefined();
  expect(codexReplacedSessions(named.id, "fixture-proof", path)).toEqual([]);
});

test("a discovered Codex thread keeps its spawn metadata and receipt when discovery precedes its spawn record", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  const pane = "codex-handoff";
  const thread = "0193-thread";
  const receipt = "@handoff:codex-fixture";
  const discovered: Session = {
    agent: "codex",
    id: thread,
    pid: 40,
    cwd: "/repo",
    startedAt: 5_000,
    place: { kind: "kiln", name: pane },
  };
  // Discovery saves the thread before the spawn records its pid:startedAt placeholder.
  expect(restartStopped([discovered], new Set([pane]), path)).toEqual([]);
  expect(
    recordSpawn(
      {
        agent: "codex",
        id: "40:5000",
        cwd: "/repo",
        title: "handoff",
        parent: "claude:lead",
        startedAt: 5_000,
        pid: 40,
        pane,
        brief: "continue the handoff",
        handoffReceipt: receipt,
        replacedSessions: "claude:source",
        continuationDigest: continuationDigest("fixture-proof"),
        tried: "previous",
        interactive: true,
      },
      path,
    ),
  ).toBe(true);
  // The next refresh folds the placeholder into the discovered thread instead of dropping its spawn fields.
  expect(restartStopped([discovered], new Set([pane]), path)).toEqual([]);
  expect(savedRow({ agent: "codex", id: "40:5000" }, path)).toBeUndefined();
  expect(savedRow({ agent: "codex", id: thread }, path)).toMatchObject({
    agent: "codex",
    id: thread,
    pane,
    parent: "claude:lead",
    brief: "continue the handoff",
    handoffReceipt: receipt,
    replacedSessions: "claude:source",
    continuationDigest: continuationDigest("fixture-proof"),
    tried: "previous",
    interactive: true,
  });
  expect(codexReplacedSessions(thread, "fixture-proof", path)).toEqual(["claude:source"]);
  expect(spawnRecord(pane, path)).toMatchObject({ agent: "codex", id: thread, pane, handoffReceipt: receipt });
  // A later refresh keeps the one thread row and its spawn metadata.
  expect(restartStopped([discovered], new Set([pane]), path)).toEqual([]);
  expect(savedRow({ agent: "codex", id: "40:5000" }, path)).toBeUndefined();
  expect(spawnRecord(pane, path)).toMatchObject({ id: thread, parent: "claude:lead", handoffReceipt: receipt });
});

test("a placeholder from another pid, start, boot, pane or place is not attributed to a discovered Codex thread", () => {
  const session: Session = {
    agent: "codex",
    id: "thread",
    pid: 40,
    cwd: "/repo",
    startedAt: 5_000,
    place: { kind: "kiln", name: "codex-pane" },
  };
  const discovered: Saved = {
    agent: "codex",
    id: "thread",
    cwd: "/repo",
    startedAt: 5_000,
    boot: "boot-1",
    pid: 40,
  };
  const placeholder: Saved = {
    agent: "codex",
    id: "40:5000",
    cwd: "/repo",
    title: "handoff",
    parent: "claude:lead",
    startedAt: 5_000,
    boot: "boot-1",
    pid: 40,
    pane: "codex-pane",
    brief: "continue",
    handoffReceipt: "@handoff:codex-fixture",
    replacedSessions: "claude:source",
    continuationDigest: continuationDigest("fixture-proof"),
    tried: "previous",
    interactive: true,
    server: 500,
    serverStart: 7,
    paneId: "%7",
  };
  const mismatches: [string, Partial<Saved>, Session["place"]][] = [
    ["pid", { pid: 41 }, session.place],
    ["start", { startedAt: 4_999 }, session.place],
    ["boot", { boot: "boot-0" }, session.place],
    ["pane", { pane: "codex-other" }, session.place],
    ["place", {}, { kind: "elsewhere" }],
  ];
  for (const [reason, change, place] of mismatches) {
    const result = reconcile(
      [discovered, { ...placeholder, ...change }],
      [{ ...session, place }],
      "boot-1",
      0,
      dead,
      unknown,
    );
    const thread = result.saved.find((item) => item.agent === "codex" && item.id === "thread");
    expect(thread, reason).toMatchObject({ id: "thread", cwd: "/repo", startedAt: 5_000, boot: "boot-1", pid: 40 });
    expect(thread?.handoffReceipt, reason).toBeUndefined();
    expect(thread?.parent, reason).toBeUndefined();
    expect(thread?.pane, reason).toBeUndefined();
    expect(thread?.brief, reason).toBeUndefined();
    expect(thread?.replacedSessions, reason).toBeUndefined();
    expect(thread?.continuationDigest, reason).toBeUndefined();
    expect(thread?.server, reason).toBeUndefined();
    expect(thread?.paneId, reason).toBeUndefined();
  }
});

test("a child's record outlives its process while its pane waits for the exit report, so the report can reap it", () => {
  const spawned = { ...running, place: { kind: "kiln" as const, name: "codex-a" } };
  const { saved } = reconcile([], [spawned], "boot-1", 0, dead, unknown);
  const child = saved.map((item) => ({ ...item, parent: "claude:p", pane: "codex-a" }));
  const kept = (pane: string) => pane === "codex-a";
  // The exit hook can run long after the process is gone; until it reaps the pane, its record is what it reports from.
  const gone = reconcile(
    child,
    [],
    "boot-1",
    10_000_000,
    dead,
    unknown,
    () => true,
    () => false,
    kept,
  );
  const waiting = reconcile(
    gone.saved,
    [],
    "boot-1",
    10_500_000,
    dead,
    unknown,
    () => true,
    () => false,
    kept,
  );
  expect(waiting.saved).toMatchObject([{ id: "a", pane: "codex-a" }]);
  expect(waiting.stopped).toHaveLength(0);
  // Once the report has reaped the pane, the record goes as any closed child's does.
  expect(
    reconcile(
      waiting.saved,
      [],
      "boot-1",
      20_000_000,
      dead,
      unknown,
      () => true,
      () => false,
      () => false,
    ).saved,
  ).toHaveLength(0);
});

test("a listing that could not see kiln's panes saves nothing, so a spawned run keeps its pane and start time", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kiln-saved-")), "kiln", "sessions.sqlite");
  recordSpawn(
    { agent: "muse", id: "child", cwd: "/repo", parent: "claude:lead", startedAt: 5_000, pid: 40, pane: "muse-child" },
    path,
  );
  // tmux did not answer, so the run in its pane is listed as running elsewhere, with its process's start time.
  const listed = { agent: "muse" as const, id: "child", pid: 40, cwd: "/repo", startedAt: 5_078 };
  restartStopped([{ ...listed, place: { kind: "elsewhere", source: "muse" } }], undefined, path);
  expect(spawnRecord("muse-child", path)).toMatchObject({ startedAt: 5_000, pid: 40 });
  // Gone, with tmux still not answering, its row stays for the exit report.
  restartStopped([], undefined, path);
  expect(spawnRecord("muse-child", path)).toMatchObject({ startedAt: 5_000 });
});
