import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentCommand,
  closeSession,
  codexReconnectCommand,
  openSession,
  reconnectCodex,
  sessionAction,
} from "./launcher";
import { resumedCodexThread } from "./native-sessions";
import { restartStopped } from "./saved-sessions";
import type { Session } from "./sessions";
import { defaults } from "./settings";
import { kill, start } from "./tmux";
import { killServer } from "./tmux-server";

/** The agent's own command line in a tmux call: the `exec` line of the launch file its pane would run, which it removes. */
function agentLine(command: string[] = []): string | undefined {
  const file = String(command[command.indexOf("/bin/sh") + 1]);
  const line = readFileSync(file, "utf8").trimEnd().split("\n").at(-1);
  rmSync(file);
  return line;
}

test("only kiln-owned sessions can be closed", () => {
  const session: Session = {
    agent: "codex",
    id: "owned",
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "kiln", name: "owned" },
  };
  expect(sessionAction(session)).toEqual({ verb: "close" });
  expect(sessionAction({ ...session, place: { kind: "cloud", id: "task", title: "task" } })).toHaveProperty("reason");
});

test("each terminal-less place has its own close rule", () => {
  const session: Session = { agent: "claude", cwd: "/repo", startedAt: 1, place: { kind: "job", id: "1", attach: [] } };
  expect(sessionAction(session)).toHaveProperty("reason");
  expect(
    sessionAction({ ...session, place: { kind: "job", id: "1", attach: [], stop: ["claude", "stop", "1"] } }),
  ).toEqual({
    verb: "delete",
  });
  expect(sessionAction({ ...session, lifecycle: "completed" })).toEqual({ verb: "delete" });
  expect(sessionAction({ ...session, agent: "codex", place: { kind: "thread", id: "1", attach: [] } })).toEqual({
    verb: "archive",
  });
});

test("an OpenCode thread is archived, and resuming passes its id through any wrapper", async () => {
  const session: Session = {
    agent: "opencode",
    id: "ses_a",
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "thread", id: "ses_a", attach: ["opencode", "--session", "ses_a"] },
  };
  expect(sessionAction(session)).toEqual({ verb: "archive" });
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({
    stdout: new Response("").body,
    stderr: new Response("").body,
    exited: Promise.resolve(0),
    kill() {},
  })) as unknown as typeof Bun.spawn);
  try {
    expect(await closeSession(session)).toBe(true);
    const calls = spawn.mock.calls.map(([command]) => (command as unknown as string[]).slice(0, 3).join(" "));
    expect(calls).toEqual(["opencode api session.interrupt", "opencode api session.update"]);
  } finally {
    spawn.mockRestore();
  }
});

test("opening reports what the view should do without touching the terminal", async () => {
  const session: Session = { agent: "pi", cwd: "/repo", startedAt: 1, place: { kind: "kiln", name: "pi-1" } };
  expect(await openSession(session, defaults)).toEqual({ kind: "attach", name: "pi-1" });
  expect(await openSession({ ...session, place: { kind: "elsewhere", source: "tmux main" } }, defaults)).toEqual({
    kind: "notice",
    text: "Open this session in its terminal · tmux main",
  });
  expect(
    await openSession({ ...session, agent: "claude", place: { kind: "cloud", id: "x", title: "task" } }, defaults),
  ).toEqual({
    kind: "notice",
    text: "this Claude cloud session has no verified link",
  });
});

test("opening a muse exec run resumes its conversation instead of attaching to its output pane", async () => {
  const session: Session = {
    agent: "muse",
    id: "01a208f4-762b-70b0-bd87-d5004cccab28",
    cwd: "/nonexistent-kiln-dir",
    startedAt: 1,
    museExec: true,
    place: { kind: "kiln", name: "muse-execpane" },
  };
  // The resume path refuses a missing directory; attaching to the exec pane would not check it at all.
  expect(await openSession(session, defaults)).toEqual({
    kind: "notice",
    text: "/nonexistent-kiln-dir is not a directory",
  });
  expect(await openSession({ ...session, id: undefined }, defaults)).toEqual({
    kind: "notice",
    text: "this session has no conversation to resume",
  });
  // A non-Muse row carrying the flag falls through to its own place instead of resuming in Muse.
  expect(await openSession({ ...session, agent: "claude", cwd: "/repo" }, defaults)).toEqual({
    kind: "attach",
    name: "muse-execpane",
  });

  const commands: string[][] = [];
  let paneExists = false;
  const spawn = spyOn(Bun, "spawnSync").mockImplementation(((command: string[]) => {
    commands.push(command);
    if (command.includes("new-session")) paneExists = true;
    return {
      exitCode: command.includes("has-session") ? (paneExists ? 0 : 1) : 0,
      stdout: Buffer.from(""),
      stderr: Buffer.from(""),
    };
  }) as unknown as typeof Bun.spawnSync);
  const which = spyOn(Bun, "which").mockReturnValue("/usr/bin/muse");
  try {
    const live: Session = { ...session, cwd: tmpdir() };
    const id = session.id as string;
    const name = `muse-${new Bun.CryptoHasher("sha256").update(id).digest("hex").slice(0, 16)}`;
    expect(await openSession(live, defaults)).toEqual({ kind: "attach", name });
    expect(agentLine(commands.find((command) => command.includes("new-session")))).toEndWith(` muse resume ${id}`);
    // A second open reuses the running resume pane instead of starting another.
    const started = commands.filter((command) => command.includes("new-session")).length;
    expect(await openSession(live, defaults)).toEqual({ kind: "attach", name });
    expect(commands.filter((command) => command.includes("new-session")).length).toBe(started);
    // An exec run found outside kiln resumes the same way instead of being sent back to its own terminal.
    expect(await openSession({ ...live, place: { kind: "elsewhere", source: "tmux main" } }, defaults)).toEqual({
      kind: "attach",
      name,
    });
  } finally {
    spawn.mockRestore();
    which.mockRestore();
  }
});

test("deleting a finished job runs claude rm and reports its refusal", async () => {
  const job: Session = {
    agent: "claude",
    cwd: "/repo",
    startedAt: 1,
    lifecycle: "completed",
    place: { kind: "job", id: "82f7d7c3", attach: [] },
  };
  const commands: string[][] = [];
  let code = 0;
  const spawn = spyOn(Bun, "spawn").mockImplementation(((command: string[]) => {
    commands.push(command);
    return {
      stdout: new Response("").body,
      stderr: new Response(code ? "worktree has unpushed commits\nmore detail" : "").body,
      exited: Promise.resolve(code),
    };
  }) as unknown as typeof Bun.spawn);
  try {
    expect(await closeSession(job)).toBe(true);
    expect(commands).toEqual([["claude", "rm", "82f7d7c3"]]);
    commands.length = 0;
    const live: Session = {
      ...job,
      lifecycle: undefined,
      place: { kind: "job", id: "82f7d7c3", attach: [], stop: ["claude", "stop", "82f7d7c3"] },
    };
    expect(await closeSession(live)).toBe(true);
    expect(commands).toEqual([
      ["claude", "stop", "82f7d7c3"],
      ["claude", "rm", "82f7d7c3"],
    ]);
    code = 1;
    expect(await closeSession(job)).toBe("could not delete Claude: worktree has unpushed commits");
  } finally {
    spawn.mockRestore();
  }
});

test("a session a restart stopped resumes its conversation, and x only forgets the row", async () => {
  const stopped: Session = {
    agent: "codex",
    id: "0199c5a1-7a0e-7c11-9d3f-2f6d1c0e8a11",
    cwd: tmpdir(),
    startedAt: 1,
    lifecycle: "stopped",
    place: { kind: "saved" },
  };
  expect(sessionAction(stopped)).toEqual({ verb: "forget" });
  const commands: string[][] = [];
  const spawn = spyOn(Bun, "spawnSync").mockImplementation(((command: string[]) => {
    commands.push(command);
    return { exitCode: command.includes("has-session") ? 1 : 0 };
  }) as unknown as typeof Bun.spawnSync);
  const which = spyOn(Bun, "which").mockReturnValue("/usr/bin/codex");
  try {
    const settings = {
      ...defaults,
      remoteControl: false,
      zoxide: false,
      agents: { ...defaults.agents, codex: ["env", "CODEX_HOME=/x", "codex", "--search"] },
    };
    const outcome = await openSession(stopped, settings);
    expect(outcome.kind).toBe("attach");
    expect(agentLine(commands.find((command) => command.includes("new-session")))).toEndWith(
      " env CODEX_HOME=/x codex resume 0199c5a1-7a0e-7c11-9d3f-2f6d1c0e8a11 --search",
    );
    expect(await openSession({ ...stopped, agent: "claude" }, settings)).toMatchObject({ kind: "attach" });
    expect(agentLine(commands.findLast((command) => command.includes("new-session")))).toEndWith(
      " claude --resume 0199c5a1-7a0e-7c11-9d3f-2f6d1c0e8a11",
    );
  } finally {
    spawn.mockRestore();
    which.mockRestore();
  }
});

test("closing a running session also drops it from the sessions a restart brings back", async () => {
  const before = Bun.env.XDG_STATE_HOME;
  const state = mkdtempSync(join(tmpdir(), "kiln-close-"));
  Bun.env.XDG_STATE_HOME = state;
  const spawn = spyOn(Bun, "spawnSync").mockImplementation((() => ({
    exitCode: 0,
  })) as unknown as typeof Bun.spawnSync);
  try {
    const session: Session = {
      agent: "claude",
      id: "closed-on-purpose",
      pid: 10,
      cwd: "/repo",
      startedAt: 1,
      place: { kind: "kiln", name: "claude-1" },
    };
    const path = join(state, "kiln", "sessions.sqlite");
    const saved = () => new Database(path, { readonly: true }).query("SELECT id FROM sessions").all();
    restartStopped([session], new Set());
    expect(saved()).toHaveLength(1);
    expect(await closeSession(session)).toBe(true);
    expect(saved()).toEqual([]);
  } finally {
    spawn.mockRestore();
    if (before === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = before;
  }
});

test("a first prompt is the agent's own argument and never reads as an option or subcommand", () => {
  const settings = { ...defaults, remoteControl: true };
  expect(agentCommand("claude", settings, undefined, "fix the tests")).toEqual([
    "claude",
    "--remote-control",
    "--",
    "fix the tests",
  ]);
  expect(agentCommand("claude", settings, undefined, "mcp")).toEqual(["claude", "--remote-control", "--", "mcp\n"]);
  expect(agentCommand("codex", settings, undefined, "--help")).toEqual(["codex", "--", "--help"]);
  expect(agentCommand("opencode", settings, undefined, "-x").at(-1)).toBe("--prompt=-x");
  expect(agentCommand("pi", settings, undefined, "go").slice(-2)).toEqual(["--", "go"]);
  expect(agentCommand("muse", settings, undefined, "go")).toEqual(["muse", "--", "go"]);
  expect(agentCommand("agy", settings, undefined, "--help")).toEqual(["agy", "--prompt-interactive=--help"]);
  expect(agentCommand("codex", settings)).toEqual(["codex"]);
});

test("an agy resume names its conversation with --conversation", () => {
  const id = "01a1ee06-1787-71c3-b858-29eb0cd46d25";
  expect(agentCommand("agy", defaults, id)).toEqual(["agy", "--conversation", id]);
  expect(agentCommand("agy", defaults, id, "go")).toEqual(["agy", "--conversation", id, "--prompt-interactive=go"]);
});

test("a muse resume follows the muse word, after any wrapper, and takes no prompt", () => {
  const id = "01a1ee06-1787-71c3-b858-29eb0cd46d25";
  // Muse's resume command rejects any prompt positional; resumeStopped refuses one instead.
  expect(agentCommand("muse", defaults, id, "carry on")).toEqual(["muse", "resume", id]);
  const wrapped = { ...defaults, agents: { ...defaults.agents, muse: ["wrapper", "muse", "--provider", "meta"] } };
  expect(agentCommand("muse", wrapped, id)).toEqual(["wrapper", "muse", "resume", id, "--provider", "meta"]);
});

test("reconnect preserves an authoritative UUID and refuses process aliases or known activity", async () => {
  const thread = "12345678-1234-1234-1234-123456789abc";
  expect(codexReconnectCommand(defaults, thread)).toEqual(["codex", "resume", thread, "--remote", "unix://"]);
  const base: Session = {
    agent: "codex",
    id: thread,
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "kiln", name: "missing" },
  };
  expect(await reconnectCodex({ ...base, id: "40:7" }, defaults)).toEqual({
    problem: "the Codex session has no authoritative thread id",
  });
  expect(await reconnectCodex({ ...base, activity: "working" }, defaults)).toEqual({
    problem: "the Codex status is available; reconnect is refused",
  });
});

test("reconnect reports startup failure when the target pane is gone", async () => {
  const session: Session = {
    agent: "codex",
    id: "12345678-1234-1234-1234-123456789abc",
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "kiln", name: "missing-reconnect-pane" },
  };
  expect(await reconnectCodex(session, defaults)).toEqual({ problem: "could not restart the Codex pane" });
});

test("reconnect replaces a private pane with the same UUID and reports provider failure", async () => {
  const server = `kiln-reconnect-${process.pid}`;
  const previous = Bun.env.KILN_TMUX_SERVER;
  Bun.env.KILN_TMUX_SERVER = server;
  const root = mkdtempSync(join(tmpdir(), "kiln-reconnect-"));
  const log = join(root, "args");
  const script = join(root, "fake-codex");
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\nsleep 6\n`);
  chmodSync(script, 0o700);
  const thread = "12345678-1234-1234-1234-123456789abc";
  const session: Session = {
    agent: "codex",
    id: thread,
    cwd: root,
    startedAt: 1,
    place: { kind: "kiln", name: "reconnect-child" },
  };
  try {
    expect(start("reconnect-child", root, ["sh", "-c", "sleep 30"], "reconnect", true)).toBe(true);
    const settings = { ...defaults, agents: { ...defaults.agents, codex: [script] } };
    expect(await reconnectCodex(session, settings, 250)).toEqual({ name: "reconnect-child" });
    expect(readFileSync(log, "utf8")).toContain(`${thread}\n--remote\nunix://`);
    writeFileSync(script, "#!/bin/sh\nexit 7\n");
    chmodSync(script, 0o700);
    expect(await reconnectCodex(session, settings, 250)).toMatchObject({
      problem: expect.stringContaining("status 7"),
    });
  } finally {
    kill("reconnect-child");
    killServer(server);
    if (previous === undefined) delete Bun.env.KILN_TMUX_SERVER;
    else Bun.env.KILN_TMUX_SERVER = previous;
  }
});

test("configured reconnect flags and wrappers preserve the identity discovery reads", () => {
  const thread = "12345678-1234-1234-1234-123456789abc";
  for (const command of [
    ["codex", "--model", "example"],
    ["env", "WRAPPED=1", "/opt/bin/codex", "--model", "example"],
  ]) {
    const settings = { ...defaults, agents: { ...defaults.agents, codex: command } };
    const argv = codexReconnectCommand(settings, thread);
    const provider = argv.findIndex((word) => word.split("/").pop() === "codex");
    expect(resumedCodexThread(argv.slice(provider))).toBe(thread);
    expect(argv.slice(provider + 3)).toEqual(["--model", "example", "--remote", "unix://"]);
    expect(argv.slice(0, provider + 1)).toEqual(command.slice(0, provider + 1));
  }
});
