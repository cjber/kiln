import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "./conversation";
import {
  createOrchestrator,
  isBootstrapPrompt,
  ORCHESTRATOR_CONTEXT_END,
  ORCHESTRATOR_CONTEXT_START,
  orchestratorBootstrapPrompt,
  stripOrchestratorContext,
} from "./orchestrator";
import type { OrchestratorBlocker } from "./orchestrator-status";
import {
  claimOrchestratorBinding,
  clearOrchestratorBinding,
  type OrchestratorBinding,
  orchestratorBinding,
  rebindOrchestrator,
  saveOrchestratorBinding,
} from "./saved-sessions";
import { type Session, sessionIdentity } from "./sessions";
import { defaults } from "./settings";

const makeSession = (id: string, overrides: Partial<Session> = {}): Session => ({
  agent: "agy",
  id,
  title: `Task ${id}`,
  cwd: "/home/test",
  startedAt: 100,
  lastActiveAt: 200,
  activity: "idle",
  place: { kind: "kiln", name: `agy-${id}` },
  ...overrides,
});

test("stripOrchestratorContext removes appended status block and preserves user text", () => {
  const wrapped = `1 approved, close 3${ORCHESTRATOR_CONTEXT_START}1. [agy:a] (repo) Title - needs input${ORCHESTRATOR_CONTEXT_END}`;
  expect(stripOrchestratorContext(wrapped)).toBe("1 approved, close 3");
  expect(stripOrchestratorContext("plain message")).toBe("plain message");
  expect(isBootstrapPrompt(orchestratorBootstrapPrompt("kiln"))).toBe(true);
  expect(isBootstrapPrompt("hello")).toBe(false);
});

test("singleton sqlite binding claims atomically and rebinds on failover", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-orch-db-"));
  const dbPath = join(dir, "sessions.sqlite");
  try {
    expect(orchestratorBinding(dbPath)).toBeUndefined();
    expect(claimOrchestratorBinding({ startedAt: 1000 }, undefined, 0, dbPath)).toBe(true);
    // A second concurrent process cannot steal a fresh unresolved claim even if it read startedAt = 1000.
    expect(claimOrchestratorBinding({ startedAt: 2000 }, 1000, 500, dbPath)).toBe(false);

    saveOrchestratorBinding(
      { identity: "claude:old", pane: "claude-1", agent: "claude", account: "work", startedAt: 1000 },
      1000,
      dbPath,
    );
    expect(orchestratorBinding(dbPath)).toMatchObject({ identity: "claude:old", pane: "claude-1", account: "work" });

    expect(
      rebindOrchestrator(
        { identity: "claude:old", pane: "claude-1" },
        { identity: "codex:new", pane: null, agent: "codex", account: "default", startedAt: 3000 },
        dbPath,
      ),
    ).toBe(true);
    expect(orchestratorBinding(dbPath)).toMatchObject({
      identity: "codex:new",
      agent: "codex",
      account: "default",
      startedAt: 3000,
    });
    expect(orchestratorBinding(dbPath)?.pane).toBeUndefined();

    clearOrchestratorBinding(9999, dbPath);
    expect(orchestratorBinding(dbPath)?.identity).toBe("codex:new");
    clearOrchestratorBinding(3000, dbPath);
    expect(orchestratorBinding(dbPath)).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensure launches once via auto, resolves delayed identity, and flushes queued messages", async () => {
  let stored: OrchestratorBinding | undefined = { pane: "closed-trust-prompt", startedAt: 100 };
  let starts = 0;
  const posted: { to: string; body: string }[] = [];
  let flushed = 0;

  const controller = createOrchestrator({
    settings: () => defaults,
    cwd: "/home/test",
    deps: {
      loadBinding: () => stored,
      saveBinding: (binding) => {
        stored = binding;
        return true;
      },
      claimBinding: (next, prev) => {
        if (stored && stored.startedAt !== prev) return false;
        stored = next;
        return true;
      },
      clearBinding: () => {
        stored = undefined;
      },
      paneAlive: (pane) => pane !== "closed-trust-prompt",
      startAuto: async () => {
        starts++;
        return { kind: "attach", name: "agy-orch-pane" };
      },
      readConversation: () => undefined,
      postMessage: (to, body, id) => {
        posted.push({ to, body });
        return { id: id ?? "m1" };
      },
      flushMessages: async () => {
        flushed++;
        return [];
      },
      pendingCount: () => 0,
      now: () => 5000,
    },
  });

  // Concurrent ensure calls trigger only one startAuto launch.
  await Promise.all([controller.ensure([]), controller.ensure([])]);
  expect(starts).toBe(1);
  expect(stored?.pane).toBe("agy-orch-pane");
  expect(controller.snapshot().state).toBe("starting");

  // Sending before discovery surfaces the provider id queues locally instead of failing.
  const worker = makeSession("worker1", { agent: "codex", place: { kind: "kiln", name: "codex-w1" } });
  const blockers: OrchestratorBlocker[] = [
    {
      number: 1,
      session: worker,
      identity: sessionIdentity(worker),
      title: "Fix tests",
      detail: "needs input",
      repo: "kiln",
      tone: "attention",
      context: "waiting",
    },
  ];
  await controller.send("1 approved", blockers, [worker]);
  expect(posted).toHaveLength(0);
  expect(controller.snapshot().queued).toBe(1);
  expect(controller.snapshot().messages[0]).toMatchObject({ kind: "you", text: "1 approved", pending: true });

  // Once discovery finds the orchestrator pane with its provider id, binding updates and outbox flushes.
  const liveOrch = makeSession("orch42", { place: { kind: "kiln", name: "agy-orch-pane" } });
  controller.sync([worker, liveOrch]);
  expect(controller.snapshot().state).toBe("ready");
  expect(stored?.identity).toBe("agy:orch42");
  expect(posted).toHaveLength(1);
  expect(posted[0]?.to).toBe("agy:orch42");
  expect(posted[0]?.body).toContain("1 approved");
  expect(posted[0]?.body).toContain("1. [codex:worker1] (kiln) Fix tests - needs input");
  expect(flushed).toBe(1);
});

test("sync reads incremental transcript pages, skips bootstrap prompt, handles resets, and reconciles optimistic sends", async () => {
  const orch = makeSession("orch1");
  let stored: OrchestratorBinding | undefined = { identity: sessionIdentity(orch), pane: "agy-orch1", startedAt: 100 };
  const pages: Page[] = [
    {
      cursor: "c1",
      reset: true,
      items: [
        { id: "boot", kind: "you", text: orchestratorBootstrapPrompt("kiln") },
        { id: "ready", kind: "agent", text: "Ready to orchestrate." },
      ],
    },
    {
      cursor: "c2",
      reset: false,
      items: [
        {
          id: "u1",
          kind: "you",
          text: `approve 1${ORCHESTRATOR_CONTEXT_START}1. [codex:w] (kiln) T - needs input${ORCHESTRATOR_CONTEXT_END}`,
        },
        { id: "t1", kind: "tool", tool: "Bash", text: "kiln msg send codex:w ok" },
        { id: "a1", kind: "agent", text: "Sent approval to codex:w." },
      ],
    },
    {
      cursor: "c3",
      reset: true,
      items: [{ id: "a2", kind: "agent", text: "Fresh after reset." }],
    },
  ];
  let pageIndex = 0;
  let echoed = false;

  const controller = createOrchestrator({
    settings: () => defaults,
    deps: {
      loadBinding: () => stored,
      saveBinding: (binding) => {
        stored = binding;
        return true;
      },
      readConversation: () => () => {
        if (pageIndex === 0) return pages[pageIndex++] as Page;
        if (!echoed) return { cursor: "c1", reset: false, items: [] };
        return pages[Math.min(pageIndex++, pages.length - 1)] as Page;
      },
      postMessage: (_to, _body, id) => ({ id: id ?? "m" }),
      flushMessages: async () => [],
      pendingCount: () => 0,
    },
  });

  controller.sync([orch]);
  expect(controller.snapshot().messages.map((m) => [m.kind, m.text])).toEqual([["agent", "Ready to orchestrate."]]);

  await controller.send("approve 1", [], [orch]);
  expect(controller.snapshot().messages.at(-1)).toMatchObject({ kind: "you", text: "approve 1", pending: true });

  // Second sync brings echoed user message + tool + reply and clears optimistic duplicate.
  echoed = true;
  controller.sync([orch]);
  expect(controller.snapshot().messages.map((m) => [m.kind, m.text])).toEqual([
    ["agent", "Ready to orchestrate."],
    ["you", "approve 1"],
    ["tool", "Bash: kiln msg send codex:w ok"],
    ["agent", "Sent approval to codex:w."],
  ]);

  // Reset replaces history cleanly.
  controller.sync([orch]);
  expect(controller.snapshot().messages.map((m) => [m.kind, m.text])).toEqual([["agent", "Fresh after reset."]]);
});

test("resumes a stopped bound orchestrator session instead of launching a duplicate", async () => {
  const stopped = makeSession("orch-old", { lifecycle: "stopped", place: { kind: "saved" } });
  let stored: OrchestratorBinding | undefined = { identity: sessionIdentity(stopped), startedAt: 100 };
  let resumed = 0;
  let started = 0;

  const controller = createOrchestrator({
    settings: () => defaults,
    deps: {
      loadBinding: () => stored,
      saveBinding: (binding) => {
        stored = binding;
        return true;
      },
      startAuto: async () => {
        started++;
        return { kind: "attach", name: "new-pane" };
      },
      resumeStopped: async () => {
        resumed++;
        return { name: "agy-resumed" };
      },
      readConversation: () => undefined,
      pendingCount: () => 0,
    },
  });

  await controller.ensure([stopped]);
  expect(resumed).toBe(1);
  expect(started).toBe(0);
  expect(controller.snapshot().state).toBe("starting");
});

test("preserves FIFO outbox when mailbox posting fails instead of dropping prompts", async () => {
  const orch = makeSession("orch-rl");
  const stored: OrchestratorBinding = { identity: sessionIdentity(orch), pane: "agy-orch-rl", startedAt: 100 };
  let shouldFail = true;
  const posted: string[] = [];

  const controller = createOrchestrator({
    settings: () => defaults,
    deps: {
      loadBinding: () => stored,
      saveBinding: () => true,
      readConversation: () => undefined,
      postMessage: (_to, body, id) => {
        if (shouldFail) throw new Error("20 messages in ten minutes");
        posted.push(body);
        return { id: id ?? "id" };
      },
      flushMessages: async () => [],
      pendingCount: () => 0,
    },
  });

  await controller.send("first prompt", [], [orch]);
  await controller.send("second prompt", [], [orch]);
  expect(controller.snapshot().queued).toBe(2);
  expect(controller.snapshot().error).toContain("20 messages");

  shouldFail = false;
  controller.sync([orch]);
  expect(posted).toEqual(["first prompt", "second prompt"]);
  expect(controller.snapshot().queued).toBe(0);
});

test("unreachable pane stays starting, surfaces workspace trust prompts, and recovers once reachable", async () => {
  const pane = "agy-boot";
  const stored: OrchestratorBinding = { pane, agent: "agy", startedAt: 100 };
  let screenText = "Loading Antigravity CLI...";
  const booting: Session = {
    agent: "agy",
    cwd: "/home/test/.local/state/kiln/orchestrator",
    startedAt: 100,
    place: { kind: "kiln", name: pane },
  };

  const controller = createOrchestrator({
    settings: () => defaults,
    deps: {
      loadBinding: () => stored,
      saveBinding: () => true,
      readScreen: () => ({ text: screenText, width: 100 }),
      postMessage: () => ({ id: "queued" }),
      flushMessages: async () => [],
      readConversation: () => undefined,
      pendingCount: () => 0,
    },
  });

  // No conversation id yet: must stay starting rather than claiming ready.
  controller.sync([booting]);
  expect(controller.snapshot().state).toBe("starting");
  expect(controller.snapshot().error).toBeUndefined();

  // If the pane sits at Agy's trust dialog, surface it immediately as an actionable error.
  screenText = "Do you trust the contents of this project?\n> Yes, I trust this folder";
  controller.sync([booting]);
  expect(controller.snapshot().state).toBe("error");
  expect(controller.snapshot().error).toContain("workspace trust prompt");

  // An id can appear before the provider has accepted the workspace.
  await controller.send("hello", [], [{ ...booting, id: "conv-1", activity: "idle" }]);
  expect(controller.snapshot()).toMatchObject({ state: "error", queued: 1 });

  // Once the trust dialog clears and a conversation id appears, transition cleanly to ready.
  screenText = "Ready";
  controller.sync([{ ...booting, id: "conv-1", activity: "idle" }]);
  expect(controller.snapshot().state).toBe("ready");
  expect(controller.snapshot().error).toBeUndefined();
});

test("sending while the orchestrator is busy queues without surfacing a transient wait as an error", async () => {
  const busyOrch = makeSession("orch-busy", { activity: "working" });
  const stored: OrchestratorBinding = {
    identity: sessionIdentity(busyOrch),
    pane: "agy-orch-busy",
    startedAt: 100,
  };
  let queuedCount = 0;

  const controller = createOrchestrator({
    settings: () => defaults,
    deps: {
      loadBinding: () => stored,
      saveBinding: () => true,
      readConversation: () => undefined,
      postMessage: (_to, _body, id) => {
        queuedCount++;
        return { id: id ?? "m1" };
      },
      flushMessages: async () => [
        {
          message: { id: "m1", from: "kiln-orchestrator", to: "agy:orch-busy", body: "hi", createdAt: 1 },
          delivered: false,
          reason: "Agy is working",
        },
      ],
      pendingCount: () => queuedCount,
    },
  });

  await controller.send("1 approved", [], [busyOrch]);
  expect(controller.snapshot().error).toBeUndefined();
  expect(controller.snapshot().queued).toBe(1);
});

test("binds daemon-owned orchestrator threads (place.kind === 'thread') by dedicated workspace", () => {
  const workspace = "/home/test/.local/state/kiln/orchestrator";
  let stored: OrchestratorBinding | undefined = { pane: "codex-pane", agent: "codex", startedAt: 1000 };
  const thread: Session = {
    agent: "codex",
    id: "thread-99",
    title: "Manage Kiln sessions",
    cwd: workspace,
    startedAt: 1050,
    lastActiveAt: 1100,
    activity: "idle",
    place: { kind: "thread", id: "thread-99", attach: ["codex", "resume", "thread-99"] },
  };
  const unrelated: Session = makeSession("other", { agent: "codex", cwd: "/home/test/repo", startedAt: 1060 });

  const controller = createOrchestrator({
    settings: () => defaults,
    cwd: workspace,
    deps: {
      loadBinding: () => stored,
      saveBinding: (binding) => {
        stored = binding;
        return true;
      },
      readConversation: (session) => () => ({
        items: [
          {
            id: "1",
            kind: "you",
            text: session.id === "other" ? "unrelated" : orchestratorBootstrapPrompt("kiln", 1000),
          },
        ],
        cursor: "1",
        reset: false,
      }),
      pendingCount: () => 0,
    },
  });

  const other = { ...thread, id: "other", startedAt: 1100 };
  controller.sync([other]);
  expect(stored?.identity).toBeUndefined();
  controller.sync([unrelated, thread, { ...thread, id: "child", parentSessionId: "thread-99" }, other]);
  expect(controller.snapshot().state).toBe("ready");
  expect(controller.snapshot().identity).toBe("codex:thread-99");
  expect(stored?.identity).toBe("codex:thread-99");
});

test("a resumed Codex id does not clear a startup prompt or receive a message prematurely", async () => {
  const session = makeSession("resume", {
    agent: "codex",
    activity: undefined,
    place: { kind: "kiln", name: "codex-boot" },
  });
  let posts = 0;
  const controller = createOrchestrator({
    settings: () => defaults,
    deps: {
      loadBinding: () => ({ pane: "codex-boot", agent: "codex", identity: "codex:resume", startedAt: 1 }),
      readScreen: () => ({
        text: "Trust this folder? Codex can read, edit, and run files here. Trust and continue",
        width: 100,
      }),
      postMessage: () => ({ id: String(++posts) }),
      pendingCount: () => 0,
    },
  });
  await controller.send("hello", [], [session]);
  expect(controller.snapshot().error).toContain("workspace trust");
  expect(posts).toBe(0);
});

test("an archived Codex pane cannot strand a draft, and its replacement uses the shared daemon", async () => {
  let binding: OrchestratorBinding = { pane: "codex-old", agent: "codex", startedAt: 1 };
  const controller = createOrchestrator({
    settings: () => defaults,
    cwd: "/fixture",
    deps: {
      loadBinding: () => binding,
      saveBinding: (b) => {
        binding = b;
        return true;
      },
      claimBinding: (b) => {
        binding = b;
        return true;
      },
      paneAlive: () => true,
      readScreen: () => ({
        text: "This thread was archived\nPress U to unarchive this thread and continue here.",
        width: 80,
      }),
      startAuto: async (_, settings) => {
        expect(settings.agents.codex).toEqual(["codex", "--remote", "unix://"]);
        return { kind: "attach", name: "codex-replacement" };
      },
    },
  });
  await controller.send("hello", [], []);
  expect(controller.snapshot()).toMatchObject({ pane: "codex-replacement", state: "starting", queued: 1 });
});

test("only an archived Codex pane replaces a ready session", () => {
  for (const agent of ["codex", "muse"] as const) {
    const session = makeSession("old", { agent, place: { kind: "kiln", name: "old" } });
    let text = "";
    const controller = createOrchestrator({
      settings: () => defaults,
      deps: {
        loadBinding: () => ({ pane: "old", agent, identity: sessionIdentity(session), startedAt: 1 }),
        readScreen: () => ({ text, width: 80 }),
        readConversation: () => undefined,
        pendingCount: () => 0,
      },
    });
    controller.sync([session]);
    expect(controller.snapshot().state).toBe("ready");
    text =
      "This thread was archived                  u to unarchive\n  Press U to unarchive this thread and continue here.";
    controller.sync([session]);
    expect(controller.snapshot().state).toBe(agent === "codex" ? "error" : "ready");
  }
});
