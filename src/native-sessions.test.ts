import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionAction } from "./launcher";
import {
  claudeActivity,
  claudeListing,
  claudeStatus,
  claudeTurnShown,
  codexExecProcess,
  codexExecThread,
  codexRollout,
  deduplicateSessions,
  environParent,
  finishedClaudeJobs,
  finishedOpencodeChildren,
  inheritedCodexParent,
  isCodexExec,
  isInteractiveCodex,
  listNativeSessions,
  ownNebulaRuns,
  processStopped,
  resumedCodexThread,
  sessionLocation,
  terminalPlaces,
  withCodexThreads,
  withOpencodeSessions,
} from "./native-sessions";
import { attachParents, recordSpawn } from "./saved-sessions";
import type { Place, Session } from "./sessions";
import * as tmux from "./tmux";

test("only the session a Nebula run started carries its id, not the agents that session starts", () => {
  const place = { kind: "elsewhere" as const };
  const run: Session = { agent: "claude", id: "run", pid: 10, cwd: "/r", startedAt: 1, nebulaRun: "rpc_1", place };
  const child: Session = { ...run, agent: "codex", id: "child", pid: 11, parentSessionPid: 10 };
  const next: Session = { ...run, id: "next", pid: 12, parentSessionPid: 10, nebulaRun: "rpc_2" };
  expect(ownNebulaRuns([run, child, next]).map((session) => session.nebulaRun)).toEqual(["rpc_1", undefined, "rpc_2"]);
});

describe("isInteractiveCodex", () => {
  test("keeps a plain session, a resume, and flags that merely contain a subcommand name", () => {
    expect(isInteractiveCodex(["codex"])).toBe(true);
    expect(isInteractiveCodex(["codex", "resume", "0199c-abc"])).toBe(true);
    expect(isInteractiveCodex(["codex", "--search", "--dangerously-bypass-approvals-and-sandbox"])).toBe(true);
  });

  test("keeps a session whose opening prompt starts with a subcommand's name", () => {
    expect(isInteractiveCodex(["codex", "review the retry change"])).toBe(true);
    expect(isInteractiveCodex(["codex", "-m", "gpt-reserve", "review the retry change"])).toBe(true);
  });

  test("discovers headless runs with global options before exec (#432)", () => {
    for (const command of [
      ["codex", "--sandbox", "workspace-write", "exec", "run the sweep"],
      ["codex", "-C", "/repo", "e", "run the sweep"],
      ["codex", "--env", "sample", "exec", "run the sweep"],
    ]) {
      expect(isInteractiveCodex(command)).toBe(false);
      expect(isCodexExec(command)).toBe(true);
    }
    expect(isCodexExec(["codex", "-m", "exec", "review these changes"])).toBe(false);
    for (const prompt of ["exec", "e"]) {
      expect(isInteractiveCodex(["codex", "--", prompt])).toBe(true);
      expect(isCodexExec(["codex", "--", prompt])).toBe(false);
    }
  });

  test("drops the non-session subcommands", () => {
    for (const command of [
      ["codex", "exec", "do a thing"],
      ["codex", "review"],
      ["codex", "agents"],
      ["codex", "app-server"],
      ["codex", "mcp", "list"],
      ["codex", "-c", "features.code_mode_host=true", "app-server"],
      ["codex", "-m", "gpt-reserve", "--config=x=1", "review"],
    ]) {
      expect(isInteractiveCodex(command)).toBe(false);
    }
  });
});

describe("Codex thread matching", () => {
  const process = (pid: number, threadId?: string) => ({
    pid,
    threadId,
    agent: "codex" as const,
    cwd: "/repo",
    startedAt: pid,
  });
  const threads = [
    { id: "older", cwd: "/repo", createdAt: 1, activity: "idle" as const },
    { id: "newer", cwd: "/repo", createdAt: 2, activity: "working" as const },
  ];

  test("thread IDs win over process start order", () => {
    const result = withCodexThreads([process(1, "newer"), process(2, "older")], threads);
    expect(result.processes.map((item) => item.activity)).toEqual(["working", "idle"]);
    expect(result.headless).toEqual([]);
  });

  test("a matched daemon thread supplies its current directory instead of the terminal launch path", () => {
    const result = withCodexThreads(
      [process(1, "older")],
      [{ id: "older", cwd: "/new-worktree", createdAt: 1, activity: "idle" }],
    );
    expect(result.processes[0]?.cwd).toBe("/new-worktree");
    expect(result.headless).toEqual([]);
  });

  test("a local thread absent from the daemon never borrows its status", () => {
    const result = withCodexThreads([process(1, "local")], threads);
    expect(result.processes[0]?.activity).toBeUndefined();
    expect(result.headless).toHaveLength(2);
  });

  test("unidentified terminals defer to attachable daemon tasks", () => {
    const result = withCodexThreads([process(1), process(2)], threads);
    expect(result.processes).toHaveLength(0);
    expect(result.headless.map((item) => item.place.kind)).toEqual(["thread", "thread"]);
  });

  test("unidentified terminals stay visible when daemon inventory is unavailable", () => {
    expect(withCodexThreads([process(1)], []).processes).toHaveLength(1);
  });

  test("unidentified clients do not steal a remaining daemon task", () => {
    const result = withCodexThreads([process(1), process(2, "older")], threads);
    expect(result.processes.map((item) => item.activity)).toEqual(["idle"]);
    expect(result.headless.map((item) => item.id)).toEqual(["newer"]);
  });

  test("duplicate clients retain thread metadata until placement is resolved", () => {
    const result = withCodexThreads([process(1, "newer"), process(2, "newer"), process(3)], threads);
    expect(result.processes.map((item) => item.id)).toEqual(["newer", "newer"]);
    expect(result.processes.map((item) => item.activity)).toEqual(["working", "working"]);
    expect(result.headless.map((item) => item.id)).toEqual(["older"]);
  });

  test("two terminals cannot share a single daemon status", () => {
    const result = withCodexThreads([process(1), process(2)], threads.slice(0, 1));
    expect(result.processes).toHaveLength(0);
  });

  test("a local CLI fork keeps its rollout parent when no daemon answers", () => {
    const result = withCodexThreads(
      [
        {
          ...process(1, "fork"),
          forkedFromId: "source",
        },
      ],
      [],
    );
    expect(result.processes[0]?.forkedFromId).toBe("source");
    expect(result.processes[0]?.parentSessionId).toBeUndefined();
  });
});

describe("session placement", () => {
  const parentPlace: Place = { kind: "kiln", name: "parent" };
  const childPlace: Place = { kind: "kitty", socket: "@kitty", windowId: 7 };
  test("a piped child does not open its parent's terminal", () => {
    expect(sessionLocation([2, 3, 1, 4], new Map([[4, parentPlace]]), new Set([1, 2]))).toEqual({
      ancestorSessionPid: 1,
      place: undefined,
    });
  });
  test("a child with its own terminal stays openable", () => {
    expect(
      sessionLocation(
        [2, 3, 1, 4],
        new Map<number, Place>([
          [3, childPlace],
          [4, parentPlace],
        ]),
        new Set([1, 2]),
      ),
    ).toEqual({ ancestorSessionPid: 1, place: childPlace });
  });
  test("a shell between a top-level agent and its pane still resolves", () => {
    expect(sessionLocation([2, 3, 4], new Map([[4, parentPlace]]), new Set([2]))).toEqual({ place: parentPlace });
  });
  test("an agent in a split window is tied to its own pane, not the session's last one (#424)", () => {
    // One tmux session, two panes: the agent's (pane pid 100) and a shell the person split beside it (pane pid 200).
    const { places, paneIds } = terminalPlaces(
      [],
      [
        { name: "work", pid: 100, id: "%1" },
        { name: "work", pid: 200, id: "%2" },
      ],
    );
    const agent = sessionLocation([102, 101, 100, 1], places, new Set([102]));
    const shell = sessionLocation([201, 200, 1], places, new Set([102]));
    expect(agent.place).toEqual({ kind: "kiln", name: "work" });
    expect(paneIds.get(agent.place as Place)).toBe("%1");
    expect(paneIds.get(shell.place as Place)).toBe("%2");
  });
});

test("resumed daemon terminals retain their explicit thread ID", () => {
  const id = "01a0f263-aa24-75d3-ae9a-4d2440758175";
  expect(resumedCodexThread(["codex", "resume", id, "--remote", "unix://"])).toBe(id);
  expect(resumedCodexThread(["codex", "--config", "resume", id])).toBeUndefined();
  expect(resumedCodexThread(["codex", "resume", "--last"])).toBeUndefined();
  expect(resumedCodexThread(["codex", "--config", "prompt=resume", id])).toBeUndefined();
});

test("duplicate clients keep an openable terminal regardless of process order", () => {
  const outside: Session = {
    id: "task",
    pid: 1,
    agent: "codex",
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "elsewhere" },
  };
  const inside: Session = { ...outside, pid: 2, place: { kind: "kiln", name: "task" } };
  expect(deduplicateSessions([outside, inside])).toEqual([inside]);
  expect(deduplicateSessions([inside, outside])).toEqual([inside]);
});

describe("finished Claude jobs", () => {
  const job = { kind: "background", id: "82f7d7c3", sessionId: "provider-id", name: "Finished", cwd: "/repo" };

  test("lists completed, stopped and crashed jobs without a process or an activity", () => {
    const [done, stopped, crashed] = finishedClaudeJobs([
      { ...job, state: "done", startedAt: 5 },
      { ...job, id: "0b276145", state: "stopped" },
      { ...job, id: "1c387256", state: "crashed" },
    ]);
    expect(done).toMatchObject({
      agent: "claude",
      id: "provider-id",
      title: "Finished",
      startedAt: 5,
      lifecycle: "completed",
      place: { kind: "job", id: "82f7d7c3", attach: ["claude", "attach", "82f7d7c3"] },
    });
    expect(done?.activity).toBeUndefined();
    expect(done?.pid).toBeUndefined();
    expect(stopped?.lifecycle).toBe("stopped");
    expect(crashed?.lifecycle).toBe("stopped");
    expect(sessionAction(done as Session)).toEqual({ verb: "delete" });
  });

  test("ignores running jobs, unknown states and ids that are not job ids", () => {
    expect(
      finishedClaudeJobs([
        { ...job, state: "done", pid: 4 },
        { ...job, state: "running" },
        { ...job, state: "archived" },
        { ...job, state: "done", kind: "interactive" },
        { ...job, state: "done", id: "../escape" },
        { ...job, state: "done", cwd: "relative" },
      ]),
    ).toEqual([]);
  });
});

test("a Claude turn with a background shell or agent still running is working, as Claude counts it", () => {
  expect(claudeActivity("shell")).toBe("working");
  expect(claudeActivity("busy")).toBe("working");
  expect(claudeActivity("idle")).toBe("idle");
});

test("a busy Claude session's status comes from its own record, or for print mode from its transcript", () => {
  const shells = () => true;
  const none = () => false;
  const interactive = { entrypoint: "cli" };
  const print = { status: "busy", entrypoint: "sdk-cli" };
  expect(claudeStatus("idle", print, true, shells)).toBe("idle");
  expect(claudeStatus("waiting", interactive, false, none)).toBe("waiting");
  expect(claudeStatus(undefined, print, true, none)).toBeUndefined();
  // An interactive Claude keeps its record current, so a turn the transcript shows ended is still busy until it says so.
  expect(claudeStatus("busy", { ...interactive, status: "busy" }, true, shells)).toBe("busy");
  expect(claudeStatus("busy", { ...interactive, status: "shell" }, true, none)).toBe("shell");
  expect(claudeStatus("busy", {}, true, shells)).toBe("busy");
  // Its pane settles a busy status with no turn running, as while Claude compacts an idle conversation.
  const idlePane = () => false;
  expect(claudeStatus("busy", { ...interactive, status: "busy" }, true, shells, idlePane)).toBe("idle");
  expect(claudeStatus("busy", { ...interactive, status: "busy" }, false, shells, idlePane)).toBe("busy");
  expect(claudeStatus("busy", { ...interactive, status: "busy" }, true, shells, () => true)).toBe("busy");
  expect(claudeStatus("busy", { ...interactive, status: "busy" }, true, shells, () => undefined)).toBe("busy");
  // Running agents or workflows keep the ended turn working, which the pane cannot show.
  const busy = { ...interactive, status: "busy" };
  expect(claudeStatus("busy", busy, true, none, idlePane, () => true)).toBe("shell");
  expect(claudeStatus("busy", busy, true, none, idlePane, () => false)).toBe("idle");
  // A print-mode record stays busy for the life of the process.
  expect(claudeStatus("busy", print, false, shells)).toBe("busy");
  expect(claudeStatus("busy", print, undefined, none)).toBe("busy");
  expect(claudeStatus("busy", print, true, shells)).toBe("shell");
  expect(claudeStatus("busy", print, true, none)).toBe("idle");
  // A background agent runs inside a print-mode process, with no shell of its own.
  expect(claudeStatus("busy", print, true, none, undefined, () => true)).toBe("shell");
});

test("a Claude pane shows a turn running only while its footer offers to interrupt it", () => {
  const prompt = "─────\n❯ \n─────\n  [Opus 5.5] · ~/drive/proj/wow · main · ctx 9%…\n";
  expect(
    claudeTurnShown(`${prompt}  ⏵⏵ bypass permissions on · 1 background task · esc to interrupt · ↓ to mana…\n\n`),
  ).toBe(true);
  expect(claudeTurnShown(`${prompt}  ⏵⏵ auto mode on (shift+tab to cycle)\n`)).toBe(false);
  expect(claudeTurnShown(`${prompt}  ⏵⏵ auto mode on · 1 shell · ↓ to manage\n`)).toBe(false);
  // A footer cut short may have lost the words.
  expect(claudeTurnShown(`${prompt}  ⏵⏵ bypass permissions on · 3 background tasks · es…\n`)).toBeUndefined();
  expect(claudeTurnShown("\n\n")).toBeUndefined();
});

test("a failed Claude listing keeps the last rows with their status unknown, and says they are kept", () => {
  const source = JSON.stringify([{ pid: 1, cwd: "/repo", name: "one", status: "busy" }]);
  const start = () => 50;
  const kept = { agents: [{ pid: 1, cwd: "/repo", name: "one", processStart: 50 }], kept: true };
  expect(claudeListing(source, start)).toEqual({
    agents: [{ pid: 1, cwd: "/repo", name: "one", status: "busy", processStart: 50 }],
    kept: false,
  });
  expect(claudeListing(undefined, start)).toEqual(kept);
  expect(claudeListing('[{"pid": 1', start)).toEqual(kept);
  expect(claudeListing("[]", start)).toEqual({ agents: [], kept: false });
  // A process's first listing has nothing to keep, so a failure there lists no Claude at all (#277).
  expect(claudeListing(undefined, start)).toEqual({ agents: [], kept: true });
});

test("a cached Claude row keeps the start of the process it was listed with, not the pid's next owner", () => {
  let ticks = 100;
  const start = () => ticks;
  claudeListing(JSON.stringify([{ pid: 4242, cwd: "/repo", sessionId: "a" }]), start);
  // The listed process exits and the kernel hands its pid to another process before a listing fails.
  ticks = 900;
  expect(claudeListing(undefined, start).agents).toEqual([
    { pid: 4242, cwd: "/repo", sessionId: "a", processStart: 100 },
  ]);
  claudeListing("[]", start);
});

test("daemon execution IDs are explicit and validated", () => {
  const id = "01a1102b-bf08-7ee1-b19c-55540647c1fa";
  expect(inheritedCodexParent(`OTHER=private\0CODEX_THREAD_ID=${id}\0`)).toBe(id);
  expect(inheritedCodexParent(`CODEX_SESSION_ID=${id}\0`)).toBe(id);
  expect(inheritedCodexParent(`CODEX_THREAD_ID=invalid\0CODEX_SESSION_ID=${id}\0`)).toBeUndefined();
  expect(inheritedCodexParent("OTHER=value\0")).toBeUndefined();
});
test("children retain the parent thread when duplicate terminal clients are removed", () => {
  const outside: Session = {
    agent: "codex",
    id: "parent",
    pid: 1,
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "elsewhere" },
  };
  const inside: Session = { ...outside, pid: 2, place: { kind: "kiln", name: "parent" } };
  for (const agent of ["claude", "codex", "opencode", "pi", "muse", "agy"] as const) {
    const child: Session = {
      agent,
      id: "child",
      pid: 3,
      parentSessionPid: 1,
      cwd: "/child",
      startedAt: 3,
      place: { kind: "elsewhere" },
    };
    const result = deduplicateSessions([outside, inside, child]);
    expect(result[1]?.parentSessionId).toBe("parent");
    expect(result[1]?.parentSessionAgent).toBe("codex");
  }
});

describe("OpenCode pairing", () => {
  const process = { pid: 1, agent: "opencode" as const, cwd: "/repo", startedAt: 1, shared: true };
  const stored = {
    id: "ses_a",
    cwd: "/repo/sub",
    createdAt: 1,
    updatedAt: 5,
    activity: "working" as const,
    running: true,
    title: "Fix",
  };

  test("a terminal takes its session's status by id", () => {
    const { processes, headless } = withOpencodeSessions([{ ...process, id: "ses_a" }], {
      sessions: [stored],
      live: true,
    });
    expect(processes[0]).toMatchObject({
      title: "Fix",
      cwd: "/repo/sub",
      activity: "working",
      lastActiveAt: 5,
      opencodeService: true,
    });
    expect(headless).toEqual([]);
  });

  test("a terminal is never paired by directory, and an unattached running session can be opened", () => {
    const { processes, headless } = withOpencodeSessions([process], {
      sessions: [{ ...stored, cwd: "/repo" }],
      live: true,
    });
    expect(processes[0]?.activity).toBeUndefined();
    expect(headless[0]?.place).toEqual({ kind: "thread", id: "ses_a", attach: ["opencode", "--session", "ses_a"] });
    expect(headless[0]?.opencodeService).toBe(true);
  });

  test("both a terminal's session and an unattached one carry the checkout they work in", () => {
    const workdirs = new Map([["ses_a", "/worktrees/fix"]]);
    const paired = withOpencodeSessions([{ ...process, id: "ses_a" }], { sessions: [stored], live: true }, workdirs);
    expect(paired.processes[0]).toMatchObject({ cwd: "/repo/sub", workdir: "/worktrees/fix" });
    const unattached = withOpencodeSessions([], { sessions: [stored], live: true }, workdirs);
    expect(unattached.headless[0]).toMatchObject({ cwd: "/repo/sub", workdir: "/worktrees/fix" });
  });

  test("finished runs stay until their service listing hides them, and helpers keep their parent", () => {
    const { headless } = withOpencodeSessions([], {
      sessions: [
        { ...stored, id: "ses_old", activity: "idle", running: false },
        { ...stored, id: "ses_failed", activity: "waiting", running: false },
        { ...stored, id: "ses_child", parentId: "ses_a" },
      ],
      live: true,
    });
    expect(headless.map((session) => [session.id, session.parentSessionId])).toEqual([
      ["ses_old", undefined],
      ["ses_failed", undefined],
      ["ses_child", "ses_a"],
    ]);
  });

  test("an unattached run carries the PID of its opencode run process", () => {
    const { headless } = withOpencodeSessions(
      [],
      { sessions: [stored], live: true },
      new Map(),
      new Map([["ses_a", 4242]]),
    );
    expect(headless[0]).toMatchObject({ id: "ses_a", pid: 4242 });
  });

  test("a terminal whose session is not stored carries no activity", () => {
    const named = { ...process, id: "ses_new" };
    for (const live of [true, false])
      expect(withOpencodeSessions([named], { sessions: [], live }).processes[0]?.activity).toBeUndefined();
  });

  test("a private server's terminal does not borrow the shared service's status", () => {
    const { processes, headless } = withOpencodeSessions([{ ...process, id: "ses_a", shared: false }], {
      sessions: [stored],
      live: true,
    });
    expect(processes[0]?.activity).toBeUndefined();
    expect(processes[0]?.opencodeService).toBeUndefined();
    expect(headless).toHaveLength(1);
  });

  test("two terminals on one conversation are one row, preferring the one kiln can open", () => {
    const row = (pid: number, place: Session["place"]): Session => ({
      agent: "opencode",
      id: "ses_a",
      pid,
      cwd: "/repo",
      startedAt: pid,
      place,
    });
    expect(
      deduplicateSessions([row(1, { kind: "elsewhere" }), row(2, { kind: "kiln", name: "a" })]).map(({ pid }) => pid),
    ).toEqual([2]);
  });

  test("a live run absent from the service, or with no service at all, is listed from its exact id", () => {
    const run = { pid: 77, id: "ses_run", cwd: "/worktree/fix", startedAt: 9 };
    for (const live of [false, true]) {
      const { headless } = withOpencodeSessions([], { sessions: [], live }, new Map(), new Map(), [run]);
      expect(headless).toHaveLength(1);
      // Its directory and start are the process's own; what it is doing is not known.
      expect(headless[0]).toMatchObject({
        agent: "opencode",
        id: "ses_run",
        pid: 77,
        cwd: "/worktree/fix",
        startedAt: 9,
      });
      expect(headless[0]?.activity).toBeUndefined();
      expect(headless[0]?.place).toEqual({
        kind: "thread",
        id: "ses_run",
        attach: ["opencode", "--session", "ses_run"],
      });
      expect(headless[0]?.opencodeService).toBeUndefined();
    }
  });

  test("a run the service already lists is one row, with the service's status", () => {
    const run = { pid: 77, id: "ses_a", cwd: "/repo", startedAt: 9 };
    const { headless } = withOpencodeSessions([], { sessions: [stored], live: true }, new Map(), new Map(), [run]);
    expect(headless).toHaveLength(1);
    expect(headless[0]).toMatchObject({ id: "ses_a", activity: "working", opencodeService: true });
  });

  test("a run whose id the page does not name is one process row with its recorded parent", () => {
    const dir = mkdtempSync(join(tmpdir(), "kiln-opencode-"));
    const path = join(dir, "sessions.sqlite");
    try {
      recordSpawn(
        {
          agent: "opencode",
          id: "ses_run",
          cwd: "/worktree/fix",
          title: "Fix run",
          parent: "codex:parent",
          startedAt: 9,
          pid: 77,
        },
        path,
      );
      const run = { pid: 77, id: "ses_run", cwd: "/worktree/fix", startedAt: 9 };
      const { headless } = withOpencodeSessions([], { sessions: [], live: true }, new Map(), new Map(), [run]);
      const attached = attachParents(headless, path);
      expect(attached).toHaveLength(1);
      expect(attached[0]).toMatchObject({
        id: "ses_run",
        pid: 77,
        title: "Fix run",
        spawnParent: "codex:parent",
      });
      expect(attached[0]?.activity).toBeUndefined();
      expect(attached[0]?.opencodeService).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a run whose id a terminal already owns is not listed twice", () => {
    const run = { pid: 77, id: "ses_a", cwd: "/repo", startedAt: 9 };
    const { processes, headless } = withOpencodeSessions(
      [{ ...process, id: "ses_a" }],
      { sessions: [stored], live: true },
      new Map(),
      new Map(),
      [run],
    );
    expect(processes).toHaveLength(1);
    expect(headless).toEqual([]);
  });
});

test("a detached run names its parent by the one session variable it inherited", () => {
  const environ =
    (...entries: string[]) =>
    () =>
      entries.join("\0");
  expect(environParent(1, environ("HOME=/h", "CLAUDE_CODE_SESSION_ID=lead", "PATH=/bin"))).toBe("claude:lead");
  // Two agents' variables leave the parent unclear, and nothing is guessed.
  expect(environParent(1, environ("CLAUDE_CODE_SESSION_ID=lead", "CODEX_THREAD_ID=t"))).toBeUndefined();
  expect(environParent(1, environ("HOME=/h"))).toBeUndefined();
  expect(
    environParent(1, () => {
      throw new Error("gone");
    }),
  ).toBeUndefined();
});

test("an OpenCode child closes once its run has exited and its last turn ended without needing anyone", () => {
  const child = (fields: Partial<Session>): Session => ({
    agent: "opencode",
    id: "ses_a",
    cwd: "/repo",
    startedAt: 1,
    activity: "idle",
    spawnParent: "claude:parent",
    place: { kind: "thread", id: "ses_a", attach: [] },
    ...fields,
  });
  const done = child({});
  const fromOpencode = child({ spawnParent: undefined, parentSessionId: "ses_parent" });
  const running = child({ pid: 42 });
  const working = child({ activity: "working" });
  const failed = child({ activity: "waiting" });
  const unknown = child({ activity: undefined });
  const topLevel = child({ spawnParent: undefined });
  const terminal = child({ place: { kind: "kiln", name: "opencode-a" } });
  expect(finishedOpencodeChildren([done, fromOpencode, running, working, failed, unknown, topLevel, terminal])).toEqual(
    [done, fromOpencode],
  );
  // A process row is never archived by discovery, whether its activity is idle or unknown.
  expect(finishedOpencodeChildren([child({ activity: undefined, pid: 42 })])).toEqual([]);
});

test("a codex exec run is named by its own thread, never by a sub-agent thread it also holds", () => {
  const rollout = (id: string) => `/home/u/.codex/sessions/2026/11/13/rollout-2026-11-13T14-57-57-${id}.jsonl`;
  const threads = new Map([
    [rollout("sub-1"), { id: "sub-1", parent: "root" }],
    [rollout("root"), { id: "root" }],
    [rollout("sub-2"), { id: "sub-2", parent: "root" }],
  ]);
  const read = (path: string) => threads.get(path);
  const files = ["/dev/null", "/home/u/.codex/state_5.sqlite", ...threads.keys(), "/repo/rollout-notes.jsonl"];
  expect(codexExecThread(files, read)?.id).toBe("root");
  // Before Codex opens its rollout the run has no thread yet.
  expect(codexExecThread(["/dev/null"], read)).toBeUndefined();
  expect(codexExecThread([rollout("sub-1")], read)).toBeUndefined();
});

test("a Codex fork rollout points to its source, preserves the root original, and keeps subagent parents", () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiln-codex-fork-"));
  const sessions = join(scratch, "sessions", "2026", "12", "21");
  try {
    mkdirSync(sessions, { recursive: true });
    const writeRollout = (name: string, payload: object) => {
      const path = join(sessions, `rollout-${name}.jsonl`);
      writeFileSync(path, `${JSON.stringify({ type: "session_meta", payload: { id: name, ...payload } })}\n`);
      return path;
    };
    const original = writeRollout("original", { source: "cli" });
    const fork = writeRollout("fork", { source: "cli", forked_from_id: "original" });
    const subagent = writeRollout("subagent", {
      source: { subagent: { thread_spawn: { parent_thread_id: "fork" } } },
      forked_from_id: "original",
    });
    const legacySubagent = writeRollout("legacy-subagent", {
      parent_thread_id: "spawn-parent",
      forked_from_id: "fork-source",
    });
    // A forked exec run answers as its fork thread even when its source rollout is not held; when both are
    // held, the root original stays the run's thread. A subagent keeps its spawn parent over fork metadata.
    expect(codexExecThread([fork])?.id).toBe("fork");
    expect(codexExecThread([original, fork])?.id).toBe("original");
    expect(codexExecThread([fork, subagent])?.id).toBe("fork");
    expect(codexExecThread([subagent])).toBeUndefined();
    expect(codexExecProcess(41, "/work", 9, [fork])).toMatchObject({
      id: "fork",
      forkedFromId: "original",
      activity: "working",
      codexExec: true,
    });
    expect(codexExecProcess(41, "/work", 9, [original, fork])).toMatchObject({ id: "original" });
    expect(codexExecProcess(41, "/work", 9, [original]).parentSessionId).toBeUndefined();
    // A local CLI process finds its explicit fork source among its open rollouts.
    expect(codexRollout([original, subagent, fork], "fork")?.forkedFrom).toBe("original");
    expect(codexRollout([original, subagent, fork], "original")?.forkedFrom).toBeUndefined();
    expect(codexRollout([subagent], "subagent")?.parent).toBe("fork");
    expect(codexRollout([legacySubagent], "legacy-subagent")?.parent).toBe("spawn-parent");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a running codex exec process is working and is not on the shared daemon", () => {
  // Exec runs one turn non-interactively and exits as it ends, so its live process is its working turn (#239).
  const run = codexExecProcess(40, "/work", 7.5, ["/dev/null"]);
  expect(run).toEqual({
    pid: 40,
    agent: "codex",
    id: undefined,
    cwd: "/work",
    startedAt: 7.5,
    activity: "working",
    codexExec: true,
  });
});

test("a headless Codex coordinator stays discoverable after spawning subagents (#439)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "kiln-codex-rollout-"));
  const sessions = join(scratch, "sessions", "2026", "12", "07");
  try {
    mkdirSync(sessions, { recursive: true });
    const writeRollout = (id: string, payload: object) => {
      const path = join(sessions, `rollout-${id}.jsonl`);
      writeFileSync(path, `${JSON.stringify({ type: "session_meta", payload: { id, ...payload } })}\n`);
      return path;
    };
    const coordinator = writeRollout("coordinator", { source: "exec" });
    const child = writeRollout("child", {
      source: { subagent: { thread_spawn: { parent_thread_id: "coordinator" } } },
    });
    const legacyChild = writeRollout("legacy-child", { parent_thread_id: "coordinator" });
    expect(codexExecProcess(40, "/work", 7.5, [child, coordinator, legacyChild])).toMatchObject({
      id: "coordinator",
      activity: "working",
      codexExec: true,
    });
    expect(codexExecThread([child, legacyChild])).toBeUndefined();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a process stopped by SIGSTOP reads as stopped until it is continued (#280)", async () => {
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  try {
    expect(processStopped(child.pid)).toBe(false);
    process.kill(child.pid, "SIGSTOP");
    for (let waited = 0; !processStopped(child.pid) && waited < 2_000; waited += 20) await Bun.sleep(20);
    expect(processStopped(child.pid)).toBe(true);
    process.kill(child.pid, "SIGCONT");
    for (let waited = 0; processStopped(child.pid) && waited < 2_000; waited += 20) await Bun.sleep(20);
    expect(processStopped(child.pid)).toBe(false);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
});

test("a reachable tmux server with hidden processes cannot mark sessions stopped", async () => {
  const panes = spyOn(tmux, "panes").mockResolvedValue([
    { name: "hidden", pid: process.pid, server: process.pid, id: "%0" },
  ]);
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue("session processes are hidden");
  try {
    await expect(listNativeSessions({ kitty: false })).rejects.toThrow("session processes are hidden");
    expect(panes).not.toHaveBeenCalled();
  } finally {
    hidden.mockRestore();
    panes.mockRestore();
  }
});
