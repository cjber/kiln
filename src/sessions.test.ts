import { describe, expect, test } from "bun:test";
import {
  agents,
  keepLast,
  nestSessions,
  openable,
  processStartedAt,
  type Session,
  SessionDiscoveryUnavailable,
  sessionAliases,
  sessionIdentity,
  sessionParents,
  treeParents,
  withSubagentActivity,
} from "./sessions";

test("a provider session exposes its process identity as an alias", () => {
  const run: Session = {
    agent: "codex",
    id: "thread-1",
    pid: 40,
    cwd: "/repo",
    startedAt: 7.5,
    place: { kind: "kiln", name: "codex" },
  };
  expect(sessionAliases(run)).toEqual(["codex:40:7.5"]);
  expect(sessionAliases({ ...run, id: undefined })).toEqual([]);
});

describe("nested sessions", () => {
  const parent: Session = { pid: 1, agent: "codex", cwd: "/z", startedAt: 1, place: { kind: "kiln", name: "parent" } };
  const child: Session = {
    pid: 2,
    parentSessionPid: 1,
    agent: "claude",
    cwd: "/a",
    startedAt: 2,
    place: { kind: "kiln", name: "child" },
  };
  const other: Session = { pid: 3, agent: "pi", cwd: "/b", startedAt: 3, place: { kind: "kiln", name: "child" } };
  test("provider ancestry takes precedence and cycles stay visible", () => {
    const provider = { ...other, agent: "codex" as const, id: "provider" };
    const nested = { ...parent, id: "nested", parentSessionId: "provider", parentSessionPid: 2 };
    expect(sessionParents([child, nested, provider]).get(nested)).toBe(provider);
    const a = { ...parent, id: "a", parentSessionId: "b" };
    const b = { ...provider, id: "b", parentSessionId: "a" };
    expect(nestSessions([a, b])).toHaveLength(2);
    expect(sessionParents([a, b]).get(a)).toBeUndefined();
  });
  test("a child sorts beneath its parent even when its directory sorts first", () => {
    expect(nestSessions([child, other, parent])).toEqual([other, parent, child]);
  });
  test("a child stays visible when its parent is absent", () => {
    expect(nestSessions([child, other])).toEqual([child, other]);
  });
  test("the parent recorded by spawn outranks process ancestry", () => {
    const recorded = { ...child, spawnParent: sessionIdentity(parent), parentSessionPid: 3 };
    expect(sessionParents([recorded, parent, other]).get(recorded)).toBe(parent);
    expect(nestSessions([recorded, other, parent])).toEqual([other, parent, recorded]);
    // Once the recorded parent has gone, the child lists at the top level instead of under a stray process.
    expect(sessionParents([{ ...recorded, parentSessionPid: 3 }, other]).get(recorded)).toBeUndefined();
  });
});

test("cross-provider parents use the parent's provider and keep grandchildren nested", () => {
  const root: Session = {
    agent: "codex",
    id: "root",
    cwd: "/z",
    startedAt: 1,
    place: { kind: "thread", id: "root", attach: [] },
  };
  const child: Session = {
    agent: "claude",
    id: "child",
    pid: 2,
    parentSessionId: "root",
    parentSessionAgent: "codex",
    cwd: "/a",
    startedAt: 2,
    place: { kind: "elsewhere" },
  };
  const grandchild: Session = {
    agent: "pi",
    pid: 3,
    parentSessionPid: 2,
    cwd: "/b",
    startedAt: 3,
    place: { kind: "elsewhere" },
  };
  const collision: Session = { ...root, agent: "claude" };
  expect(sessionParents([child, root, collision, grandchild]).get(child)).toBe(root);
  expect(nestSessions([grandchild, child, root])).toEqual([root, child, grandchild]);
});

test("every provider pair nests by process or explicit provider identity", () => {
  for (const parentAgent of agents) {
    for (const childAgent of agents) {
      const parent: Session = {
        agent: parentAgent,
        id: "parent",
        pid: 1,
        cwd: "/parent",
        startedAt: 1,
        place: { kind: "elsewhere" },
      };
      const child: Session = {
        agent: childAgent,
        id: "child",
        pid: 2,
        cwd: "/child",
        startedAt: 2,
        place: { kind: "elsewhere" },
      };
      for (const linked of [
        { ...child, spawnParent: sessionIdentity(parent) },
        { ...child, parentSessionPid: 1 },
        { ...child, parentSessionId: "parent", parentSessionAgent: parentAgent },
      ]) {
        expect(nestSessions([linked, parent])).toEqual([parent, linked]);
        expect(nestSessions([linked])).toEqual([linked]);
      }
      const cyclicParent = { ...parent, parentSessionId: "child", parentSessionAgent: childAgent };
      const cyclicChild = { ...child, parentSessionId: "parent", parentSessionAgent: parentAgent };
      expect(nestSessions([cyclicParent, cyclicChild])).toEqual([cyclicParent, cyclicChild]);
    }
  }
});

test("a session in a terminal kiln cannot reach is not listed", () => {
  const base = { agent: "claude", cwd: "/w", startedAt: 0 } as const;
  expect(openable({ ...base, place: { kind: "elsewhere", source: "tmux main" } } as Session)).toBe(false);
  expect(openable({ ...base, place: { kind: "kiln", name: "a" } } as Session)).toBe(true);
});

test("a parent whose turn ended is still working while a subagent works", () => {
  const thread = (id: string, activity: Session["activity"], parentSessionId?: string): Session => ({
    agent: "codex",
    id,
    parentSessionId,
    activity,
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "thread", id, attach: [] },
  });
  const root = thread("root", "idle");
  const middle = thread("middle", "idle", "root");
  const leaf = thread("leaf", "working", "middle");
  const asking = thread("asking", "idle");
  const unknown = thread("unknown", undefined);
  const done = thread("done", "idle");
  const finished = { ...thread("finished", "working", "done"), lifecycle: "completed" as const };
  const result = withSubagentActivity([
    root,
    middle,
    leaf,
    unknown,
    thread("child", "working", "unknown"),
    done,
    finished,
    asking,
    thread("question", "waiting", "asking"),
  ]);
  expect(result.map((session) => session.activity)).toEqual([
    "working",
    "working",
    "working",
    undefined,
    "working",
    "idle",
    "working",
    "idle",
    "waiting",
  ]);
  expect(result.map((session) => session.turnEnded)).toEqual([
    true,
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test("a source listing only part of its rows passes its problem on without marking the list stale", async () => {
  const row: Session = { agent: "codex", id: "t", cwd: "/repo", startedAt: 1, place: { kind: "kiln", name: "codex" } };
  const found = await keepLast(async () => ({ sessions: [row], problem: "Stopped sessions unavailable: busy" }), "x")();
  expect(found).toEqual({
    sessions: [row],
    problem: "Stopped sessions unavailable: busy",
    stale: false,
    missing: undefined,
  });
});

test("a source says when a running session may be absent from its rows", async () => {
  const partial = await keepLast(
    async () => ({ sessions: [], problem: "", missing: { reason: "timed out", agent: "claude" as const } }),
    "x",
  )();
  expect(partial.missing).toEqual({ reason: "timed out", agent: "claude" });
  const failed = await keepLast(async (): Promise<Session[]> => Promise.reject(new Error("no")), "Native discovery")();
  expect(failed).toEqual({
    sessions: [],
    problem: "Native discovery unavailable; showing the last successful list",
    stale: true,
    missing: { reason: "Native discovery failed" },
  });
});

test("a process's start time is when it started, read the same each time", async () => {
  const before = Date.now();
  const child = Bun.spawn(["sleep", "5"]);
  try {
    const started = processStartedAt(child.pid);
    // The kernel gives the boot time to the second, so a start can read up to a second early.
    expect(started).toBeGreaterThan(before - 1_100);
    expect(started).toBeLessThan(Date.now() + 100);
    await Bun.sleep(30);
    expect(processStartedAt(child.pid)).toBe(started);
  } finally {
    child.kill();
    await child.exited;
  }
  expect(processStartedAt(child.pid)).toBeUndefined();
});

test("discovery keeps the last rows with unknown activity until fresh status arrives", async () => {
  const row: Session = {
    agent: "codex",
    id: "t",
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "kiln", name: "codex" },
    activity: "idle",
    turnEnded: true,
  };
  const read = keepLast(async (state: "idle" | "hidden" | "working") => {
    if (state === "hidden") throw new SessionDiscoveryUnavailable("session processes are hidden");
    return [{ ...row, activity: state, turnEnded: state === "idle" }];
  }, "Native discovery");

  expect((await read("idle")).sessions).toEqual([row]);
  expect(await read("hidden")).toEqual({
    sessions: [{ ...row, activity: undefined, turnEnded: undefined }],
    problem: "session processes are hidden",
    stale: true,
    missing: { reason: "session processes are hidden" },
  });
  expect((await read("working")).sessions).toEqual([{ ...row, activity: "working", turnEnded: false }]);
});

test("a fork nests for display without a supervisor or shared activity", () => {
  for (const agent of agents) {
    const source: Session = {
      agent,
      id: "source",
      activity: "idle",
      cwd: "/repo",
      startedAt: 1,
      place: { kind: "kiln", name: "source" },
    };
    const fork: Session = { ...source, id: "fork", forkedFromId: "source", activity: "working" };
    const rows = [fork, source];
    expect(nestSessions(rows)).toEqual([source, fork]);
    expect(treeParents(rows).get(fork)).toBe(source);
    expect(sessionParents(rows).get(fork)).toBeUndefined();
    expect(withSubagentActivity(rows)[1]?.activity).toBe("idle");
  }
});
