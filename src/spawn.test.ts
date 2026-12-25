import { Database } from "bun:sqlite";
import { afterAll, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import * as claudeUsage from "./claude-usage";
import { claudeNeedsLogin } from "./claude-usage";
import * as limits from "./limits";
import * as mailbox from "./mailbox";
import { outboxPath, peekUnread, takeUnread, writeOutbox } from "./mailbox";
import * as messages from "./messages";
import { findRecipient } from "./messages";
import { runMsgCli } from "./msg-cli";
import * as nativeSessions from "./native-sessions";
import * as opencode from "./opencode";
import * as quota from "./quota";
import * as routing from "./routing";
import * as savedSessions from "./saved-sessions";
import { recordSpawn, restartStopped, spawnRecord } from "./saved-sessions";
import * as sessions from "./sessions";
import {
  assertOnboarded,
  claudeGrants,
  claudeRunHome,
  exitHook,
  exitMessage,
  exitReporter,
  exitReportId,
  headlessCommand,
  hookRun,
  interactiveClaudeCommand,
  reapUnclaimed,
  reportSpawnExit,
  settleClaudeTrust,
  spawnAgent,
  spawnedConversation,
  spawnGrants,
  spawnOptions,
  spawnUsage,
  watchSpawnExit,
} from "./spawn";
import * as tmux from "./tmux";
import { ended, exists, kill, kiln as kilnPath, paneIdentity, paneState, respawn, start } from "./tmux";
import { killServer } from "./tmux-server";

// A private tmux server, so these tests never touch the real sessions.
Bun.env.KILN_TMUX_SERVER = `kiln-spawn-${process.pid}`;
const paneDir = mkdtempSync(join(tmpdir(), "kiln-spawn-pane-"));
// Exit hooks and watchers run outside this process, where the Bun.which mock and askClaude spies do not apply.
// A stub login check keeps a fixture exit from looking like an expired Claude login and starting a live provider.
const authBin = join(paneDir, "bin");
mkdirSync(authBin, { recursive: true });
writeFileSync(join(authBin, "claude"), "#!/bin/sh\nprintf %s '{\"loggedIn\":true}'\n", { mode: 0o755 });
for (const agent of sessions.agents) {
  if (agent !== "claude") writeFileSync(join(authBin, agent), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
}
const realPath = Bun.env.PATH;
Bun.env.PATH = `${authBin}:${realPath ?? ""}`;
const realWhich = Bun.which;
// Never let a fallback in these tests resolve a real provider binary and start live work outside the fixture.
const testWhich = spyOn(Bun, "which").mockImplementation((command, options) =>
  sessions.agents.some((agent) => agent === command) ? null : realWhich(command, options),
);
afterAll(() => {
  testWhich.mockRestore();
  if (realPath === undefined) delete Bun.env.PATH;
  else Bun.env.PATH = realPath;
  killServer(`kiln-spawn-${process.pid}`);
  rmSync(paneDir, { recursive: true, force: true });
});

/**
 * Wait for the `wait-for` channel a pane's exit hook signals, reading the pane meanwhile as a spawn's exit watcher does:
 * a tmux built with libutempter can lose the pane's SIGCHLD and run the hook only once a read sends it one (#230).
 */
async function hookSignalled(name: string, channel: string): Promise<number> {
  const waiting = Bun.spawn(["tmux", "-L", `kiln-spawn-${process.pid}`, "wait-for", channel]);
  let done = false;
  const exited = waiting.exited.finally(() => {
    done = true;
  });
  while (!done) {
    paneState(name);
    await Bun.sleep(20);
  }
  return exited;
}

test("spawn takes the agent, an optional directory and title, and the prompt after --", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-spawn-"));
  try {
    expect(
      spawnOptions(["opencode", "--dir", dir, "--title", "fix the tests", "--", "run the API tests", "and fix them"]),
    ).toEqual({
      agent: "opencode",
      dir,
      title: "fix the tests",
      model: undefined,
      prompt: "run the API tests and fix them",
    });
    expect(spawnOptions(["auto", "--", "work"], "/tmp").agent).toBe("auto");
    expect(() => spawnOptions(["auto", "--model", "sonnet", "--", "work"], "/tmp")).toThrow(
      "--model names one agent's own choice",
    );
    expect(spawnOptions(["claude", "--", "--not-a-flag"], "/tmp")).toEqual({
      agent: "claude",
      dir: "/tmp",
      title: undefined,
      model: undefined,
      prompt: "--not-a-flag",
    });
    expect(spawnOptions(["claude", "--model", "claude-sonnet-5", "--", "work"], dir).model).toBe("claude-sonnet-5");
    // --as and --json pick the parent and the output; the prompt after -- keeps a literal --as.
    expect(spawnOptions(["pi", "--as", "@nebula", "--json", "--", "--as", "@x"], dir)).toEqual({
      agent: "pi",
      dir,
      title: undefined,
      model: undefined,
      prompt: "--as @x",
      as: "@nebula",
      json: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--effort is passed as each agent's own flag, and refused where the agent has none", () => {
  expect(headlessCommand(["claude"], "claude", "id", "work", undefined, undefined, undefined, [], "xhigh")).toContain(
    "--effort",
  );
  expect(headlessCommand(["codex"], "codex", "", "work", undefined, undefined, undefined, [], "xhigh")).toEqual([
    "codex",
    "exec",
    "--skip-git-repo-check",
    "-c",
    "model_reasoning_effort=xhigh",
    "work",
  ]);
  expect(headlessCommand(["pi"], "pi", "id", "work", undefined, undefined, undefined, [], "high")).toContain(
    "--thinking",
  );
  expect(headlessCommand(["muse"], "muse", "id", "work", undefined, undefined, undefined, [], "high")).toContain(
    "--reasoning-effort",
  );
  expect(headlessCommand(["agy"], "agy", "", "work", undefined, "m", undefined, [], "high")).toEqual([
    "agy",
    "-p",
    "work",
    "--model",
    "m",
    "--effort",
    "high",
  ]);
  expect(spawnOptions(["codex", "--effort", "xhigh", "--", "work"], "/tmp").effort).toBe("xhigh");
  expect(() => spawnOptions(["opencode", "--effort", "high", "--", "work"], "/tmp")).toThrow(
    "not supported for opencode",
  );
});

test("spawn defaults to the current directory and rejects a missing prompt or agent", () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-spawn-"));
  try {
    expect(spawnOptions(["pi", "--", "check the build"], dir)).toEqual({
      agent: "pi",
      dir: resolve(dir),
      title: undefined,
      model: undefined,
      prompt: "check the build",
    });
    for (const args of [[], ["unknown", "--", "hi"], ["opencode"]])
      expect(() => spawnOptions(args, dir)).toThrow(spawnUsage);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("headless commands keep the id kiln chose for the child", () => {
  expect(headlessCommand(["opencode"], "opencode", "ses_x", "do the work", "task")).toEqual([
    "opencode",
    "run",
    "--session",
    "ses_x",
    "--title",
    "task",
    "do the work",
  ]);
  expect(headlessCommand(["claude"], "claude", "session-id", "do the work")).toEqual([
    "env",
    "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0",
    "claude",
    "-p",
    "--session-id",
    "session-id",
    "do the work",
  ]);
  expect(headlessCommand(["claude"], "claude", "session-id", "do the work", "sweep oss")).toEqual([
    "env",
    "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0",
    "claude",
    "-p",
    "--session-id",
    "session-id",
    "--name",
    "sweep oss",
    "do the work",
  ]);
});

test("a chosen model is passed to every provider's headless command", () => {
  expect(headlessCommand(["claude"], "claude", "id", "work", undefined, "sonnet")).toEqual([
    "env",
    "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0",
    "claude",
    "-p",
    "--session-id",
    "id",
    "--model",
    "sonnet",
    "work",
  ]);
  expect(headlessCommand(["codex"], "codex", "", "work", undefined, "gpt-5")).toEqual([
    "codex",
    "exec",
    "--skip-git-repo-check",
    "--model",
    "gpt-5",
    "work",
  ]);
  expect(headlessCommand(["opencode"], "opencode", "ses_1", "work", "task", "provider/model")).toEqual([
    "opencode",
    "run",
    "--session",
    "ses_1",
    "--title",
    "task",
    "--model",
    "provider/model",
    "work",
  ]);
  expect(headlessCommand(["pi"], "pi", "id", "work", undefined, "model")).toEqual([
    "pi",
    "-p",
    "--session-id",
    "id",
    "--model",
    "model",
    "-e",
    expect.any(String),
    "work",
  ]);
  expect(headlessCommand(["muse"], "muse", "id", "work", undefined, "model")).toEqual([
    "muse",
    "exec",
    "--trust-workspace",
    "--session-id",
    "id",
    "--model",
    "model",
    "work",
  ]);
  // agy names its own conversation, so a print-mode run carries no id of kiln's.
  expect(headlessCommand(["agy"], "agy", "", "work", undefined, "m")).toEqual(["agy", "-p", "work", "--model", "m"]);
  // `exec` follows the muse word, not the whole configured command: options before it never start a session.
  expect(headlessCommand(["muse", "--provider", "echo"], "muse", "id", "work")).toEqual([
    "muse",
    "exec",
    "--trust-workspace",
    "--provider",
    "echo",
    "--session-id",
    "id",
    "work",
  ]);
});

test("a Codex child runs outside a git repository, and a Muse child loads its workspace's rules (#270, #271)", () => {
  // Codex takes the flag once and only after `exec`, so one the configured command passes moves there.
  expect(headlessCommand(["codex", "--skip-git-repo-check"], "codex", "", "go")).toEqual([
    "codex",
    "exec",
    "--skip-git-repo-check",
    "go",
  ]);
  // `--trust-workspace` is an option of `muse exec`, so it follows `exec` after any wrapper.
  expect(headlessCommand(["env", "A=1", "muse"], "muse", "id", "go")).toEqual([
    "env",
    "A=1",
    "muse",
    "exec",
    "--trust-workspace",
    "--session-id",
    "id",
    "go",
  ]);
});

for (const status of [1, 0]) {
  test(`a Codex spawn that exits with status ${status} before starting its thread fails with the reason, leaving nothing behind (#270)`, async () => {
    const saved = { state: Bun.env.XDG_STATE_HOME, config: Bun.env.XDG_CONFIG_HOME, codex: Bun.env.CODEX_HOME };
    const root = join(paneDir, `codex-refused-${status}`);
    const state = join(root, "state");
    mkdirSync(join(root, "config", "kiln"), { recursive: true });
    const codex = join(root, "codex.sh");
    writeFileSync(codex, `#!/bin/sh\necho 'Not inside a trusted directory.'\nexit ${status}\n`, { mode: 0o755 });
    writeFileSync(join(root, "config", "kiln", "config.toml"), `[agents]\ncodex = [${JSON.stringify(codex)}]\n`);
    Bun.env.XDG_STATE_HOME = state;
    Bun.env.XDG_CONFIG_HOME = join(root, "config");
    // Kiln reads the allowance of the home Codex runs in, so the machine's own login must not be the one it reads.
    Bun.env.CODEX_HOME = join(root, "codex");
    try {
      await expect(spawnAgent({ agent: "codex", dir: root, prompt: "go" }, "claude:parent")).rejects.toThrow(
        `Codex exited with status ${status} before Kiln identified its conversation:\nNot inside a trusted directory.`,
      );
      // No pane, outbox or exit report is left for a child that never ran.
      const listed = Bun.spawnSync([
        "tmux",
        "-L",
        `kiln-spawn-${process.pid}`,
        "list-sessions",
        "-F",
        "#{session_name}",
      ]);
      expect(
        listed.stdout
          .toString()
          .split("\n")
          .filter((session) => session.startsWith("codex-")),
      ).toEqual([]);
      const outboxes = join(outboxPath("none"), "..");
      expect(existsSync(outboxes) ? readdirSync(outboxes) : []).toEqual([]);
      expect(peekUnread("claude:parent")).toHaveLength(0);
    } finally {
      for (const [key, value] of [
        ["XDG_STATE_HOME", saved.state],
        ["XDG_CONFIG_HOME", saved.config],
        ["CODEX_HOME", saved.codex],
      ] as const) {
        if (value === undefined) delete Bun.env[key];
        else Bun.env[key] = value;
      }
    }
  }, 40_000);
}

const codexStartupPrompts = [
  {
    kind: "workspace trust",
    prompt: [
      "  Folder access",
      "  /home/test/work",
      "",
      "  Trust this folder? Codex can read, edit, and run files here, subject to your",
      "  permission settings. Folder settings can run code automatically, even",
      "  without a model request. Continue only if you trust these files. Your trust",
      "  decision will be saved.",
      "",
      "› 1. Trust and continue",
      "  2. Back to Agent Command Center",
    ].join("\n"),
    reason: "Codex is waiting at the workspace trust prompt",
  },
  {
    kind: "hook review",
    prompt: [
      "  Hooks need review",
      "  1 hook is new or changed.",
      "  Hooks can run outside the sandbox after you trust them.",
      "",
      "› Trust all and continue",
      "  Continue without trusting (hooks won't run)",
    ].join("\n"),
    reason: "Codex is waiting at the hook review prompt",
  },
  {
    kind: "daemon compatibility",
    prompt: [
      "  Background server has incompatible feature settings",
      "  These settings persist and can disable functionality for other clients.",
      "  Restart may interrupt active or queued work.",
      "",
      "› Restart with these settings",
      "  Run without daemon this time",
    ].join("\n"),
    reason: "Codex is waiting at the daemon compatibility prompt",
  },
] as const;

for (const fixture of codexStartupPrompts) {
  test(`an interactive Codex waiting at the ${fixture.kind} prompt fails fast and leaves no session`, async () => {
    const saved = { state: Bun.env.XDG_STATE_HOME, config: Bun.env.XDG_CONFIG_HOME, codex: Bun.env.CODEX_HOME };
    const root = join(paneDir, `codex-startup-${fixture.kind.replaceAll(" ", "-")}`);
    mkdirSync(join(root, "config", "kiln"), { recursive: true });
    const codex = join(root, "codex.sh");
    writeFileSync(codex, `#!/bin/sh\ncat <<'PROMPT'\n${fixture.prompt}\nPROMPT\nexec sleep 30\n`, { mode: 0o755 });
    writeFileSync(join(root, "config", "kiln", "config.toml"), `[agents]\ncodex = [${JSON.stringify(codex)}]\n`);
    Bun.env.XDG_STATE_HOME = join(root, "state");
    Bun.env.XDG_CONFIG_HOME = join(root, "config");
    Bun.env.CODEX_HOME = join(root, "codex");
    try {
      const before = Date.now();
      await expect(
        spawnAgent({ agent: "codex", dir: root, prompt: "go", interactive: true }, "claude:parent"),
      ).rejects.toThrow(`Codex did not start: ${fixture.reason}`);
      expect(Date.now() - before).toBeLessThan(5_000);
      const listed = Bun.spawnSync([
        "tmux",
        "-L",
        `kiln-spawn-${process.pid}`,
        "list-sessions",
        "-F",
        "#{session_name}",
      ]);
      expect(
        listed.stdout
          .toString()
          .split("\n")
          .filter((session) => session.startsWith("codex-")),
      ).toEqual([]);
      const outboxes = join(outboxPath("none"), "..");
      expect(existsSync(outboxes) ? readdirSync(outboxes) : []).toEqual([]);
      expect(peekUnread("claude:parent")).toHaveLength(0);
    } finally {
      for (const [key, value] of [
        ["XDG_STATE_HOME", saved.state],
        ["XDG_CONFIG_HOME", saved.config],
        ["CODEX_HOME", saved.codex],
      ] as const) {
        if (value === undefined) delete Bun.env[key];
        else Bun.env[key] = value;
      }
    }
  }, 15_000);
}

test("an auto spawn falls back from blocked interactive Codex to another provider", async () => {
  const saved = {
    state: Bun.env.XDG_STATE_HOME,
    config: Bun.env.XDG_CONFIG_HOME,
    codex: Bun.env.CODEX_HOME,
    claude: Bun.env.CLAUDE_CONFIG_DIR,
  };
  const root = join(paneDir, "codex-startup-fallback");
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  mkdirSync(join(root, "claude"), { recursive: true });
  const codex = join(root, "codex.sh");
  writeFileSync(
    codex,
    `#!/bin/sh\nprintf '%s\\n' 'Hooks need review' '1 hook is new or changed.' 'Trust all and continue'\nexec sleep 30\n`,
    { mode: 0o755 },
  );
  const claude = join(root, "claude.sh");
  writeFileSync(
    claude,
    [
      "#!/bin/sh",
      'config_dir="$CLAUDE_CONFIG_DIR"',
      '[ -n "$config_dir" ] || config_dir="$HOME/.claude"',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--session-id" ]; then id="$2"; shift 2; continue; fi',
      "  shift",
      "done",
      'mkdir -p "$config_dir/sessions"',
      `printf '{"sessionId":"%s"}' "$id" > "$config_dir/sessions/$$.json"`,
      "sleep 30",
    ].join("\n"),
    { mode: 0o755 },
  );
  writeFileSync(
    join(root, "config", "kiln", "config.toml"),
    `[agents]\ncodex = [${JSON.stringify(codex)}]\nclaude = [${JSON.stringify(claude)}]\n`,
  );
  Bun.env.XDG_STATE_HOME = join(root, "state");
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  Bun.env.CODEX_HOME = join(root, "codex");
  Bun.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const quotaRead = spyOn(quota, "readQuota").mockResolvedValue([
    { agent: "codex", name: "default", windows: [{ label: "wk", percent: 0 }], source: "codex-daemon" },
    { agent: "claude", name: "default", windows: [{ label: "5h", percent: 50 }], source: "claude-usage" },
  ]);
  let child: string | undefined;
  try {
    child = await spawnAgent({ agent: "auto", dir: root, prompt: "go", interactive: true }, "claude:parent");
    expect(child).toStartWith("claude:");
    const listed = Bun.spawnSync(["tmux", "-L", `kiln-spawn-${process.pid}`, "list-sessions", "-F", "#{session_name}"]);
    expect(
      listed.stdout
        .toString()
        .split("\n")
        .filter((session) => session.startsWith("codex-")),
    ).toEqual([]);
  } finally {
    quotaRead.mockRestore();
    if (child) {
      const id = child.slice("claude:".length);
      kill(`claude-${id.replaceAll("-", "").slice(0, 20)}`);
    }
    for (const [key, value] of [
      ["XDG_STATE_HOME", saved.state],
      ["XDG_CONFIG_HOME", saved.config],
      ["CODEX_HOME", saved.codex],
      ["CLAUDE_CONFIG_DIR", saved.claude],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  }
}, 20_000);

// tmux reads the exit after the kernel does, on a later read or, past the wait, never; either way the spawn fails.
for (const lag of ["once", "past the wait"] as const) {
  test(`a Codex spawn that exits before tmux reads its pane as dead, ${lag}, still fails with the reason (#418)`, async () => {
    const saved = { state: Bun.env.XDG_STATE_HOME, config: Bun.env.XDG_CONFIG_HOME, codex: Bun.env.CODEX_HOME };
    const root = join(paneDir, `codex-unread-exit-${lag === "once" ? "once" : "never"}`);
    mkdirSync(join(root, "config", "kiln"), { recursive: true });
    const codex = join(root, "codex.sh");
    writeFileSync(codex, "#!/bin/sh\necho 'Not inside a trusted directory.'\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(root, "config", "kiln", "config.toml"), `[agents]\ncodex = [${JSON.stringify(codex)}]\n`);
    Bun.env.XDG_STATE_HOME = join(root, "state");
    Bun.env.XDG_CONFIG_HOME = join(root, "config");
    Bun.env.CODEX_HOME = join(root, "codex");
    // The first pane read after the process exits, or every one, comes before tmux has handled its exit, as a loaded
    // machine can order them: the kernel says the process is gone while tmux still shows its pane running.
    const spawn = Bun.spawnSync;
    let lagged = false;
    const spy = spyOn(Bun, "spawnSync").mockImplementation(((command: string[], options?: object) => {
      const result = spawn(command, options);
      const read = command.some((part) => String(part).startsWith("#{pane_dead} ")) ? result.stdout.toString() : "";
      if ((lagged && lag === "once") || !/^1 /.test(read)) return result;
      lagged = true;
      return { ...result, exitCode: result.exitCode, stdout: Buffer.from(read.replace(/^1 \S* \S* /, "0   ")) };
    }) as typeof Bun.spawnSync);
    try {
      await expect(spawnAgent({ agent: "codex", dir: root, prompt: "go" }, "claude:parent")).rejects.toThrow(
        lag === "once"
          ? "Codex exited with status 0 before Kiln identified its conversation:\nNot inside a trusted directory."
          : /^Codex exited with status (0|-1) before Kiln identified its conversation:\nNot inside a trusted directory\.$/,
      );
      expect(lagged).toBe(true);
    } finally {
      spy.mockRestore();
      for (const [key, value] of [
        ["XDG_STATE_HOME", saved.state],
        ["XDG_CONFIG_HOME", saved.config],
        ["CODEX_HOME", saved.codex],
      ] as const) {
        if (value === undefined) delete Bun.env[key];
        else Bun.env[key] = value;
      }
    }
  }, 40_000);
}

test("an exit hook quotes its command for tmux and a report names the reason", () => {
  expect(exitHook(["/home/me/bin/kiln", "msg", "exit", "claude-1", "claude:child", "claude:parent"])).toBe(
    'run-shell -b "/home/me/bin/kiln msg exit claude-1 claude:child claude:parent"',
  );
  // A path with spaces stays one word inside the hook's shell command.
  expect(exitHook(["/home/me/kiln bin/kiln", "msg", "exit", "claude-1"])).toBe(
    "run-shell -b \"'/home/me/kiln bin/kiln' msg exit claude-1\"",
  );
  expect(exitMessage("claude:child", "limit child", 1, "You've hit your limit")).toBe(
    'Child claude:child exited with status 1 while working on "limit child".\n\nLast output:\n\nYou\'ve hit your limit',
  );
  expect(exitMessage("claude:child", undefined, 0, undefined)).toBe("Child claude:child finished.");
  expect(exitMessage("claude:child", undefined, undefined, "  ")).toBe("Child claude:child ended.");
});

test("a spawned pane's exit hook runs, and its kept pane reports the status and output", async () => {
  const marker = join(paneDir, "hook-ran");
  expect(
    start(
      "limit-child",
      paneDir,
      ["sh", "-c", "echo you hit the limit; exit 3"],
      "limit child",
      false,
      exitHook(["/usr/bin/touch", marker]),
    ),
  ).toBe(true);
  // The read the watcher makes lets a tmux that lost the pane's SIGCHLD collect it and run the hook.
  for (let waited = 0; !existsSync(marker) && waited < 2_000; waited += 50) {
    paneState("limit-child");
    await Bun.sleep(50);
  }
  expect(existsSync(marker)).toBe(true);
  expect(ended("limit-child")).toEqual({ status: 3, output: "you hit the limit" });
  expect(kill("limit-child")).toBe(true);
});

test("an interactive Claude held at a startup dialog fails the spawn and closes its session", async () => {
  const name = "dialog-child";
  const argv = ["sh", "-c", "echo 'Allow external CLAUDE.md file imports?'; sleep 30"];
  expect(start(name, paneDir, argv, "dialog", false, "")).toBe(true);
  try {
    await expect(
      settleClaudeTrust(name, crypto.randomUUID(), { dir: paneDir }, argv, "dialog", "", 300),
    ).rejects.toThrow("Its screen showed:\nAllow external CLAUDE.md file imports?");
    expect(exists(name)).toBe(false);
  } finally {
    kill(name);
  }
});

test("an interactive spawn into a home with unfinished first-run setup is refused up front", () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-onboarding-"));
  const json = join(home, ".claude.json");
  try {
    expect(() => assertOnboarded(json, home)).not.toThrow();
    writeFileSync(json, JSON.stringify({ projects: {} }));
    expect(() => assertOnboarded(json, home)).toThrow("first-run setup is not finished");
    writeFileSync(json, JSON.stringify({ hasCompletedOnboarding: true }));
    expect(() => assertOnboarded(json, home)).not.toThrow();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an exit before registration keeps the pane until the spawn is recorded", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "state");
  const name = "unregistered-child";
  try {
    expect(start(name, paneDir, ["sh", "-c", "echo stopped; exit 3"], "early", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    await reportSpawnExit(name, "", "");
    expect(ended(name)?.status).toBe(3);
    recordSpawn({ agent: "codex", id: "early", cwd: paneDir, startedAt: Date.now(), pane: name });
    await reportSpawnExit(name, "", "");
    expect(ended(name)).toBeUndefined();
  } finally {
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a spawned run that quits cleanly is recorded closed in its pane, a failed one is not (#424)", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "closed-state");
  const statuses = { "closed-child": "exit 0", "failed-child": "exit 3" };
  try {
    for (const [name, command] of Object.entries(statuses)) {
      expect(start(name, paneDir, ["sh", "-c", command], name, true)).toBe(true);
      for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
      recordSpawn({ agent: "codex", id: name, cwd: paneDir, startedAt: Date.now(), pane: name, ...paneIdentity(name) });
    }
    const quit = paneIdentity("closed-child")?.paneId;
    for (const name of Object.keys(statuses)) await reportSpawnExit(name, "", "");
    expect(ended("closed-child")).toBeUndefined();
    const db = new Database(join(paneDir, "closed-state", "kiln", "sessions.sqlite"));
    expect(db.query<{ pane: string }, []>("SELECT pane FROM closed").all()).toEqual([{ pane: quit as string }]);
    db.close();
  } finally {
    for (const name of Object.keys(statuses)) kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a delayed exit report does not kill a live replacement pane", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "replacement-state");
  const name = "replacement-child";
  try {
    expect(start(name, paneDir, ["sh", "-c", "sleep 2"], "replacement", true)).toBe(true);
    recordSpawn({ agent: "codex", id: "replacement", cwd: paneDir, startedAt: Date.now(), pane: name });
    await reportSpawnExit(name, "", "");
    expect(ended(name)).toBeUndefined();
  } finally {
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a spawned child's exit is reported when tmux never runs its pane-died hook", async () => {
  // A tmux built with libutempter can lose a pane command's SIGCHLD, so its pane-died hook never fires (#230).
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "watched-state");
  const name = "watched-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sh", "-c", "echo missed hook; exit 5"], "watched", true)).toBe(true);
    recordSpawn({
      agent: "codex",
      id: "watched-thread",
      cwd: paneDir,
      title: "watched",
      startedAt: Date.now(),
      pane: name,
    });
    await watchSpawnExit(name, "", "codex:parent", "", 20);
    const messages = takeUnread("codex:parent");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain("codex:watched-thread exited with status 5");
    expect(ended(name)).toBeUndefined();
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("an exit watcher stops once its session is closed", async () => {
  const name = "watched-close";
  expect(start(name, paneDir, ["sleep", "60"], "watched close", true)).toBe(true);
  const watching = watchSpawnExit(name, "", "codex:close-parent", "", 20);
  await Bun.sleep(100);
  kill(name);
  // tmux 3.8 answers a read of a missing session with empty formats and status 0 (#235).
  expect(paneState("never-started")).toBe("gone");
  expect(await Promise.race([watching.then(() => "stopped"), Bun.sleep(2_000).then(() => "still watching")])).toBe(
    "stopped",
  );
});

test("an exit watcher leaves a respawned pane to whoever respawned it", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "watched-respawn-state");
  const name = "watched-respawn";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sleep", "60"], "watched respawn", true)).toBe(true);
    recordSpawn({ agent: "codex", id: "watched-respawn", cwd: paneDir, startedAt: Date.now(), pane: name });
    const watching = watchSpawnExit(name, "", "codex:respawn-parent", "", 20);
    await Bun.sleep(100);
    expect(respawn(name, paneDir, ["sh", "-c", "exit 6"])).toBe(true);
    await watching;
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    expect(ended(name)?.status).toBe(6);
    expect(takeUnread("codex:respawn-parent")).toHaveLength(0);
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("an offline child exit reaches its parent mailbox without a provider call", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "mailbox-state");
  const name = "mailbox-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sh", "-c", "echo offline-limit; exit 7"], "offline", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "codex",
      id: "offline-thread",
      cwd: paneDir,
      title: "offline",
      startedAt: Date.now(),
      pane: name,
    });
    await reportSpawnExit(name, "", "codex:parent");
    const messages = takeUnread("codex:parent");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain("codex:offline-thread exited with status 7");
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("every exit of a resumed child reaches the parent recorded for that run", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "resumed-state");
  const name = "resumed-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    // A resume reuses the conversation id, so each run is told apart by the start time its spawn recorded.
    const runs = [
      { startedAt: 1_000, parent: "codex:first-parent", status: 3 },
      { startedAt: 2_000, parent: "codex:first-parent", status: 4 },
      { startedAt: 3_000, parent: "codex:second-parent", status: 5 },
    ];
    for (const run of runs) {
      expect(start(name, paneDir, ["sh", "-c", `exit ${run.status}`], "resumed", true)).toBe(true);
      for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
      recordSpawn({ agent: "claude", id: "resumed-conversation", cwd: paneDir, startedAt: run.startedAt, pane: name });
      await reportSpawnExit(name, "", run.parent);
      expect(exists(name)).toBe(false);
    }
    expect(takeUnread("codex:first-parent").map((message) => message.body)).toEqual([
      "Child claude:resumed-conversation exited with status 3.",
      "Child claude:resumed-conversation exited with status 4.",
    ]);
    expect(takeUnread("codex:second-parent").map((message) => message.body)).toEqual([
      "Child claude:resumed-conversation exited with status 5.",
    ]);
    // The hook and the watcher reporting one run read the same record, so they share one message id.
    const record = { agent: "claude" as const, id: "resumed-conversation", startedAt: 3_000 };
    expect(exitReportId(record)).toBe(exitReportId({ ...record }));
    expect(exitReportId(record)).not.toBe(exitReportId({ ...record, startedAt: 2_000 }));
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a stale run's delayed exit hook neither reaps a resumed run nor reports it to the stale parent", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "stale-hook-state");
  const name = "stale-hook-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    const record = { agent: "claude" as const, id: "stale-hook-conversation", cwd: paneDir, pane: name };
    // Run A exits and its watcher reports it, while A's pane-died hook is still delayed.
    expect(start(name, paneDir, ["sh", "-c", "exit 3"], "stale", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({ ...record, parent: "codex:old-parent", startedAt: 1_000 });
    await reportSpawnExit(name, "", "codex:old-parent", "1000");
    expect(exists(name)).toBe(false);
    // Run B resumes the conversation under another parent, in a pane of the same name, and exits.
    recordSpawn({ ...record, parent: "codex:new-parent", startedAt: 2_000 });
    expect(start(name, paneDir, ["sh", "-c", "exit 4"], "stale", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    // A's delayed hook fires now, bound to run A.
    await reportSpawnExit(name, "", "codex:old-parent", "1000");
    expect(exists(name)).toBe(true);
    await reportSpawnExit(name, "", "codex:new-parent", "2000");
    expect(exists(name)).toBe(false);
    expect(takeUnread("codex:old-parent").map((message) => message.body)).toEqual([
      "Child claude:stale-hook-conversation exited with status 3.",
    ]);
    expect(takeUnread("codex:new-parent").map((message) => message.body)).toEqual([
      "Child claude:stale-hook-conversation exited with status 4.",
    ]);
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a delayed exit hook without a run neither reaps a run-bound resumed run nor reports it", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "legacy-hook-state");
  const name = "legacy-hook-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    const record = { agent: "claude" as const, id: "legacy-hook-conversation", cwd: paneDir, pane: name };
    // Run A exits and its watcher reports it, while A's hook, which names no run, is still delayed.
    expect(start(name, paneDir, ["sh", "-c", "exit 3"], "legacy", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({ ...record, parent: "codex:old-parent", startedAt: 1_000, runBound: true });
    await reportSpawnExit(name, "", "codex:old-parent", "1000");
    expect(exists(name)).toBe(false);
    // Run B resumes the conversation under another parent, in a pane of the same name, and exits.
    recordSpawn({ ...record, parent: "codex:new-parent", startedAt: 2_000, runBound: true });
    expect(start(name, paneDir, ["sh", "-c", "exit 4"], "legacy", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    // A's delayed hook fires now and names no run.
    await reportSpawnExit(name, "", "codex:old-parent");
    expect(exists(name)).toBe(true);
    await reportSpawnExit(name, "", "codex:new-parent", "2000");
    expect(exists(name)).toBe(false);
    expect(takeUnread("codex:old-parent").map((message) => message.body)).toEqual([
      "Child claude:legacy-hook-conversation exited with status 3.",
    ]);
    expect(takeUnread("codex:new-parent").map((message) => message.body)).toEqual([
      "Child claude:legacy-hook-conversation exited with status 4.",
    ]);
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test.each(["1000", ""])(
  "a run replaced while its reporter's discovery is paused is neither read nor reaped by it (run %p)",
  async (run) => {
    const state = Bun.env.XDG_STATE_HOME;
    Bun.env.XDG_STATE_HOME = join(paneDir, `replaced-run-state-${run || "none"}`);
    const name = `replaced-run-child-${run || "none"}`;
    let release!: (rows: sessions.Session[]) => void;
    const barrier = new Promise<sessions.Session[]>((resolve) => {
      release = resolve;
    });
    const discovery = spyOn(sessions, "listSessions").mockImplementation(() => barrier);
    let reporting: ReturnType<typeof reportSpawnExit> | undefined;
    try {
      const record = { agent: "claude" as const, id: "replaced-run-conversation", cwd: paneDir, pane: name };
      expect(start(name, paneDir, ["sh", "-c", "exit 3"], "replaced", true)).toBe(true);
      for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
      recordSpawn({ ...record, parent: "codex:old-parent", startedAt: 1_000 });
      // Run A's reporter, bound to its run or from a hook naming none, pauses in discovery.
      reporting = reportSpawnExit(name, "", "", run);
      expect(discovery).toHaveBeenCalledTimes(1);
      // Meanwhile A is reaped, and run B resumes in a pane of the same name under another parent and exits.
      kill(name);
      recordSpawn({ ...record, parent: "codex:new-parent", startedAt: 2_000, runBound: true });
      expect(start(name, paneDir, ["sh", "-c", "exit 4"], "replaced", true)).toBe(true);
      for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
      release([]);
      await reporting;
      expect(ended(name)?.status).toBe(4);
      expect(takeUnread("codex:old-parent")).toHaveLength(0);
      expect(takeUnread("codex:new-parent")).toHaveLength(0);
    } finally {
      release([]);
      await reporting;
      discovery.mockRestore();
      kill(name);
      if (state === undefined) delete Bun.env.XDG_STATE_HOME;
      else Bun.env.XDG_STATE_HOME = state;
    }
  },
);

test("an interactive spawn's launcher reads the config dir kiln trusted, never the pane's home", async () => {
  const root = join(paneDir, "launcher-config");
  const home = join(root, "home");
  const bin = join(root, "bin");
  const dir = join(root, "work");
  for (const path of [join(root, "config", "kiln"), join(root, "claude"), home, bin, dir])
    mkdirSync(path, { recursive: true });
  const claude = join(root, "claude.sh");
  writeFileSync(claude, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(root, "config", "kiln", "config.toml"), `[agents]\nclaude = [${JSON.stringify(claude)}]\n`);
  // env(1) held before it execs Claude: its command line carries the session id, its environment is the pane's. It
  // registers the session where its arguments say Claude will run, so a launch read with that config settles at once.
  writeFileSync(
    join(bin, "env"),
    [
      "#!/bin/sh",
      'case " $* " in *" --session-id "*) ;; *) exec /usr/bin/env "$@" ;; esac',
      'dir=$(printf %s "$1" | cut -d= -f2-)',
      'while [ "$1" != --session-id ]; do shift; done',
      'mkdir -p "$dir/sessions" && printf \'{"sessionId":"%s"}\' "$2" > "$dir/sessions/$$.json"',
      "read -r _",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const server = `kiln-spawn-${process.pid}`;
  const tmux = (...args: string[]) => Bun.spawnSync(["tmux", "-L", server, ...args], { stdout: "pipe" });
  // A pane's environment is the tmux server's, whose HOME and CLAUDE_CONFIG_DIR are not the spawn's. The server's
  // global environment lasts only while it runs.
  expect(start("launcher-hold", paneDir, ["sh", "-c", "read -r _"], "hold")).toBe(true);
  const restore = ["HOME", "CLAUDE_CONFIG_DIR"].map(
    (key) => [key, tmux("show-environment", "-g", key).stdout.toString().trim()] as const,
  );
  tmux("set-environment", "-g", "HOME", home);
  tmux("set-environment", "-gu", "CLAUDE_CONFIG_DIR");
  // tmux finds a pane's command on its client's PATH, which Bun hands a child only from the environment it started with.
  const spawner = `import { spawnAgent } from ${JSON.stringify(resolve(import.meta.dir, "spawn.ts"))}; console.log(await spawnAgent({ agent: "claude", dir: ${JSON.stringify(dir)}, prompt: "go", interactive: true }));`;
  const spawned = Bun.spawnSync([process.execPath, "-e", spawner], {
    env: {
      ...Bun.env,
      PATH: `${bin}:${Bun.env.PATH}`,
      XDG_STATE_HOME: join(root, "state"),
      XDG_CONFIG_HOME: join(root, "config"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const child = spawned.stdout.toString().trim();
  try {
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
    expect(spawned.stderr.toString()).toBe("");
    expect(child).toStartWith("claude:");
  } finally {
    kill("launcher-hold");
    if (child) kill(`claude-${child.slice("claude:".length).replaceAll("-", "").slice(0, 20)}`);
    for (const [key, line] of restore)
      if (line.startsWith(`${key}=`)) tmux("set-environment", "-g", key, line.slice(key.length + 1));
      else tmux("set-environment", "-gu", key);
  }
}, 60_000);

test("a resumed child that exits before its spawn settles reports to the new parent under a new exit id", async () => {
  const saved = {
    state: Bun.env.XDG_STATE_HOME,
    config: Bun.env.XDG_CONFIG_HOME,
    claude: Bun.env.CLAUDE_CONFIG_DIR,
  };
  const root = join(paneDir, "resumed-early");
  const state = join(root, "state");
  const dir = join(root, "work");
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  mkdirSync(join(root, "claude"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  Bun.env.XDG_STATE_HOME = state;
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  Bun.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const server = `kiln-spawn-${process.pid}`;
  // The pane's exit hook runs in the tmux server's environment, so it reads this test's state too.
  Bun.spawnSync(["tmux", "-L", server, "set-environment", "-g", "XDG_STATE_HOME", state]);
  const id = crypto.randomUUID();
  const name = `claude-${id.replaceAll("-", "").slice(0, 20)}`;
  // A Claude that exits before it registers its session, noting the spawn record its exit reporters would read.
  const seen = join(root, "seen.json");
  const claude = join(root, "claude.sh");
  const reader = `import { spawnRecord } from ${JSON.stringify(resolve(import.meta.dir, "saved-sessions.ts"))}; await Bun.write(${JSON.stringify(seen)}, JSON.stringify(spawnRecord(${JSON.stringify(name)}) ?? null));`;
  writeFileSync(claude, `#!/bin/sh\nXDG_STATE_HOME='${state}' '${process.execPath}' -e '${reader}'\nexit 7\n`, {
    mode: 0o755,
  });
  writeFileSync(join(root, "config", "kiln", "config.toml"), `[agents]\nclaude = [${JSON.stringify(claude)}]\n`);
  // Its fake home is no real login, so the CLI's auth answer is stubbed: this exit is not an auth failure.
  const auth = spyOn(claudeUsage, "askClaude").mockResolvedValue(true);
  try {
    // The run before this one exited and was reported to its own parent.
    recordSpawn({
      agent: "claude",
      id,
      cwd: dir,
      title: "resumed",
      parent: "codex:old-parent",
      startedAt: 1_000,
      pane: name,
    });
    expect(
      await spawnAgent(
        {
          agent: "claude",
          dir,
          prompt: "carry on",
          interactive: true,
          resume: { id, codeMode: false, title: "resumed" },
        },
        "codex:new-parent",
      ),
    ).toBe(`claude:${id}`);
    const record = JSON.parse(await Bun.file(seen).text());
    expect(record).toMatchObject({ agent: "claude", id, parent: "codex:new-parent" });
    expect(record.startedAt).not.toBe(1_000);
    let messages = takeUnread("codex:new-parent");
    for (let waited = 0; messages.length === 0 && waited < 15_000; waited += 100) {
      await Bun.sleep(100);
      messages = takeUnread("codex:new-parent");
    }
    expect(messages.map((message) => message.body)).toEqual([
      `Child claude:${id} exited with status 7 while working on "resumed".`,
    ]);
    expect(messages[0]?.id).toBe(exitReportId({ agent: "claude", id, startedAt: record.startedAt }));
    expect(takeUnread("codex:old-parent")).toHaveLength(0);
  } finally {
    auth.mockRestore();
    kill(name);
    Bun.spawnSync(["tmux", "-L", server, "set-environment", "-gu", "XDG_STATE_HOME"]);
    for (const [key, value] of [
      ["XDG_STATE_HOME", saved.state],
      ["XDG_CONFIG_HOME", saved.config],
      ["CLAUDE_CONFIG_DIR", saved.claude],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  }
}, 30_000);

test("a resume replaces a pane whose agent was killed, rather than calling it running (#276)", async () => {
  const saved = {
    state: Bun.env.XDG_STATE_HOME,
    config: Bun.env.XDG_CONFIG_HOME,
    claude: Bun.env.CLAUDE_CONFIG_DIR,
  };
  const root = join(paneDir, "resumed-dead");
  const state = join(root, "state");
  const dir = join(root, "work");
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  mkdirSync(join(root, "claude"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  Bun.env.XDG_STATE_HOME = state;
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  Bun.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const server = `kiln-spawn-${process.pid}`;
  Bun.spawnSync(["tmux", "-L", server, "set-environment", "-g", "XDG_STATE_HOME", state]);
  const id = crypto.randomUUID();
  const name = `claude-${id.replaceAll("-", "").slice(0, 20)}`;
  const claude = join(root, "claude.sh");
  writeFileSync(claude, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(root, "config", "kiln", "config.toml"), `[agents]\nclaude = [${JSON.stringify(claude)}]\n`);
  // Its fake home is no real login, so the CLI's auth answer is stubbed: this exit is not an auth failure.
  const auth = spyOn(claudeUsage, "askClaude").mockResolvedValue(true);
  try {
    // The earlier run was SIGKILLed, as an OOM killer does, and its kept pane stayed dead: nothing reaped it.
    expect(start(name, dir, ["sh", "-c", "kill -KILL $$"], "killed", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 5_000; waited += 50) await Bun.sleep(50);
    expect(ended(name)?.status).toBe(137);
    recordSpawn({
      agent: "claude",
      id,
      cwd: dir,
      title: "killed",
      parent: "codex:killed-parent",
      startedAt: 1_000,
      pane: name,
      runBound: true,
    });
    expect(
      await spawnAgent({
        agent: "claude",
        dir,
        prompt: "carry on",
        interactive: true,
        resume: { id, codeMode: false, title: "killed" },
      }),
    ).toBe(`claude:${id}`);
    // The killed run is reported to its parent before its pane is replaced.
    expect(takeUnread("codex:killed-parent").map((message) => message.body)).toEqual([
      `Child claude:${id} exited with status 137 while working on "killed".`,
    ]);
  } finally {
    auth.mockRestore();
    kill(name);
    Bun.spawnSync(["tmux", "-L", server, "set-environment", "-gu", "XDG_STATE_HOME"]);
    for (const [key, value] of [
      ["XDG_STATE_HOME", saved.state],
      ["XDG_CONFIG_HOME", saved.config],
      ["CLAUDE_CONFIG_DIR", saved.claude],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  }
}, 30_000);

test("kiln resume offers a session whose spawn pane holds a failed exit, not one that quit cleanly (#276)", async () => {
  const path = join(paneDir, "cut-off", "sessions.sqlite");
  const statuses = { "claude-quit": "exit 0", "claude-oomed": "kill -KILL $$" };
  try {
    for (const [pane, command] of Object.entries(statuses)) {
      expect(start(pane, paneDir, ["sh", "-c", command], pane, true)).toBe(true);
      for (let waited = 0; !ended(pane) && waited < 5_000; waited += 50) await Bun.sleep(50);
      // A Codex row, since a Claude one is resumable only with a transcript this test has no need for.
      recordSpawn({ agent: "codex", id: pane, cwd: paneDir, startedAt: 1_000, pane }, path);
    }
    expect(restartStopped([], new Set(Object.keys(statuses)), path).map((session) => session.id)).toEqual([
      "claude-oomed",
    ]);
  } finally {
    for (const pane of Object.keys(statuses)) kill(pane);
  }
});

test("replacement during paused discovery prevents cleanup, reporting and archival", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "discovery-race-state");
  const name = "discovery-race-child";
  const server = `kiln-spawn-${process.pid}`;
  const channel = `exited-${crypto.randomUUID()}`;
  let release!: (rows: sessions.Session[]) => void;
  const barrier = new Promise<sessions.Session[]>((resolve) => {
    release = resolve;
  });
  const discovery = spyOn(sessions, "listSessions").mockImplementation(() => barrier);
  const archive = spyOn(opencode, "archiveOpencodeSession").mockResolvedValue(undefined);
  let reporting: ReturnType<typeof reportSpawnExit> | undefined;
  try {
    expect(
      start(
        name,
        paneDir,
        ["sh", "-c", "exit 7"],
        "old child",
        true,
        exitHook(["tmux", "-L", server, "wait-for", "-S", channel]),
      ),
    ).toBe(true);
    expect(await hookSignalled(name, channel)).toBe(0);
    expect(ended(name)?.status).toBe(7);
    recordSpawn({ agent: "opencode", id: "ses_old", cwd: paneDir, startedAt: Date.now(), pane: name });
    reporting = reportSpawnExit(name, "", "codex:race-parent");
    expect(discovery).toHaveBeenCalledTimes(1);
    expect(respawn(name, paneDir, ["cat"])).toBe(true);
    release([]);
    await reporting;
    expect(exists(name)).toBe(true);
    expect(ended(name)).toBeUndefined();
    expect(takeUnread("codex:race-parent")).toHaveLength(0);
    expect(archive).not.toHaveBeenCalled();
  } finally {
    release([]);
    await reporting;
    discovery.mockRestore();
    archive.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a completed OpenCode exit reports and reaps locally without interrupting or archiving its conversation", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "completed-state");
  const name = "completed-child";
  const server = `kiln-spawn-${process.pid}`;
  const channel = `completed-${crypto.randomUUID()}`;
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const archive = spyOn(opencode, "archiveOpencodeSession").mockResolvedValue(undefined);
  try {
    expect(
      start(
        name,
        paneDir,
        ["sh", "-c", "echo done; exit 0"],
        "completed",
        true,
        exitHook(["tmux", "-L", server, "wait-for", "-S", channel]),
      ),
    ).toBe(true);
    expect(await hookSignalled(name, channel)).toBe(0);
    recordSpawn({ agent: "opencode", id: "ses_done", cwd: paneDir, startedAt: Date.now(), pane: name });
    await reportSpawnExit(name, "", "codex:completed-parent");
    expect(exists(name)).toBe(false);
    expect(takeUnread("codex:completed-parent")[0]?.body).toContain("opencode:ses_done finished");
    expect(archive).not.toHaveBeenCalled();
  } finally {
    discovery.mockRestore();
    archive.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a watcher reports a child whose pane is gone before its exit can be read", async () => {
  // A pane's session can end before tmux has its status: a person closed it, tmux restarted, or a build without
  // remain-on-exit removed it. The record still names the child, so the report is made rather than lost (#240).
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "gone-state");
  const name = "gone-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sleep", "60"], "gone", true)).toBe(true);
    recordSpawn({
      agent: "claude",
      id: "gone-session",
      cwd: paneDir,
      title: "gone work",
      startedAt: 2_000,
      pane: name,
      runBound: true,
    });
    expect(kill(name)).toBe(true);
    // A watcher left from an earlier run of the conversation must not report this run, even with no pane to check.
    await watchSpawnExit(name, "claude:gone-session", "claude:gone-parent", "1000", 20);
    await reportSpawnExit(name, "claude:gone-session", "claude:gone-parent");
    expect(peekUnread("claude:gone-parent")).toHaveLength(0);
    await watchSpawnExit(name, "claude:gone-session", "claude:gone-parent", "2000", 20);
    const messages = peekUnread("claude:gone-parent");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain('claude:gone-session ended while working on "gone work"');
    // The hook and the watcher can both report one exit; the message id keeps that one message.
    await reportSpawnExit(name, "claude:gone-session", "claude:gone-parent", "2000");
    expect(peekUnread("claude:gone-parent")).toHaveLength(1);
    // A send to the child now names its exit rather than a missing session.
    expect(() => findRecipient([], "claude:gone-session")).toThrow("claude:gone-session has exited");
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a watcher that reads an exit while it is reported cannot report it without its status", async () => {
  // The hook and the watcher are separate processes. A reporter used to close the pane before posting, so a watcher
  // that read the pane in between found it gone and posted a status-less report first, which the message id then kept.
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "claim-order-state");
  const name = "claim-order-child";
  const server = `kiln-spawn-${process.pid}`;
  const channel = `claimed-${crypto.randomUUID()}`;
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const realPost = mailbox.post;
  let seenAtPost: ReturnType<typeof paneState> | undefined;
  let watching: Promise<void> | undefined;
  // Run the watcher's read at the moment the first reporter posts, the step a second process can take in that window.
  const posting = spyOn(mailbox, "post").mockImplementation((...args: Parameters<typeof mailbox.post>) => {
    if (!watching) {
      seenAtPost = paneState(name);
      watching = watchSpawnExit(name, "claude:claim-order", "claude:claim-parent", "3000", 20);
    }
    return realPost(...args);
  });
  try {
    expect(
      start(
        name,
        paneDir,
        ["sh", "-c", "exit 7"],
        "claim order",
        true,
        exitHook(["tmux", "-L", server, "wait-for", "-S", channel]),
      ),
    ).toBe(true);
    expect(await hookSignalled(name, channel)).toBe(0);
    recordSpawn({
      agent: "claude",
      id: "claim-order",
      cwd: paneDir,
      title: "claim order",
      startedAt: 3_000,
      pane: name,
      runBound: true,
    });
    await reportSpawnExit(name, "claude:claim-order", "claude:claim-parent", "3000");
    await watching;
    expect(seenAtPost).toMatchObject({ status: 7 });
    const messages = peekUnread("claude:claim-parent");
    expect(messages.map((message) => message.body)).toEqual([
      'Child claude:claim-order exited with status 7 while working on "claim order".',
    ]);
    expect(exists(name)).toBe(false);
  } finally {
    posting.mockRestore();
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a reporter that stops before closing a pane leaves its exit, with its status, to the next", async () => {
  // A reporter writes nothing before it posts and closes the pane only after, so one that stops or fails at any step
  // leaves the dead pane and its status for the hook or the watcher to report.
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "stopped-state");
  const name = "stopped-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sh", "-c", "exit 7"], "stopped", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "claude",
      id: "stopped",
      cwd: paneDir,
      title: "stopped",
      startedAt: 5_000,
      pane: name,
      runBound: true,
    });
    // One reporter read the exit and stopped there.
    expect(paneState(name)).toMatchObject({ status: 7 });
    // Another could not post.
    const failing = spyOn(mailbox, "post").mockImplementation(() => {
      throw new Error("database is locked");
    });
    try {
      await reportSpawnExit(name, "claude:stopped", "claude:stopped-parent", "5000");
    } finally {
      failing.mockRestore();
    }
    expect(ended(name)?.status).toBe(7);
    expect(peekUnread("claude:stopped-parent")).toHaveLength(0);
    // The hook and the watcher of that run still report it once, with its status, and close the pane.
    await reportSpawnExit(name, "claude:stopped", "claude:stopped-parent", "5000");
    await watchSpawnExit(name, "claude:stopped", "claude:stopped-parent", "5000", 20);
    expect(peekUnread("claude:stopped-parent").map((message) => message.body)).toEqual([
      'Child claude:stopped exited with status 7 while working on "stopped".',
    ]);
    expect(exists(name)).toBe(false);
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("an exit hook or watcher reads the spawn's tmux server, without a UTF-8 locale", async () => {
  // Neither runs in the spawner's process, so neither has its settings. One that read kiln's default server, or a tmux
  // reply printed for a client without a UTF-8 locale, found no pane and reported the child as ended without its status,
  // ahead of the report that had it.
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "reporter-state");
  const home = join(paneDir, "reporter-home");
  mkdirSync(home, { recursive: true });
  const name = "reporter-child";
  try {
    expect(start(name, paneDir, ["sh", "-c", "echo reporter; exit 7"], "reporter", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "claude",
      id: "reporter",
      cwd: paneDir,
      title: "reporter",
      startedAt: 6_000,
      pane: name,
      runBound: true,
    });
    // Only what a hook started by a server without a locale has: no tmux server named, and no LANG.
    const env = { PATH: Bun.env.PATH ?? "", HOME: home, XDG_STATE_HOME: Bun.env.XDG_STATE_HOME };
    for (const command of ["exit", "watch"]) {
      const argv = exitReporter(command, name, "claude:reporter", "claude:reporter-parent", "6000");
      expect(await Bun.spawn(argv, { env, stdout: "ignore", stderr: "ignore" }).exited).toBe(0);
    }
    expect(peekUnread("claude:reporter-parent").map((message) => message.body)).toEqual([
      'Child claude:reporter exited with status 7 while working on "reporter".\n\nLast output:\n\nreporter',
    ]);
    expect(exists(name)).toBe(false);
  } finally {
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
}, 30_000);

test("an exit reporter is told the directory of the tmux socket when tmux was pointed at one", () => {
  // tmux puts a server's socket under TMUX_TMPDIR, so a reporter started without it would look for the pane's server in
  // /tmp, find none and report the child as ended without its status (#295).
  const directory = Bun.env.TMUX_TMPDIR;
  try {
    Bun.env.TMUX_TMPDIR = "/run/kiln sockets";
    expect(exitReporter("exit", "pane").slice(0, 3)).toEqual([
      "env",
      `KILN_TMUX_SERVER=kiln-spawn-${process.pid}`,
      "TMUX_TMPDIR=/run/kiln sockets",
    ]);
    delete Bun.env.TMUX_TMPDIR;
    expect(exitReporter("exit", "pane").slice(0, 3)).toEqual([
      "env",
      `KILN_TMUX_SERVER=kiln-spawn-${process.pid}`,
      kilnPath,
    ]);
  } finally {
    if (directory === undefined) delete Bun.env.TMUX_TMPDIR;
    else Bun.env.TMUX_TMPDIR = directory;
  }
});

test("a spawn with no caller reports its exit to the parent its record names", async () => {
  // A spawn from a shell, a timer or a detached worker records no caller, but the parent found for it later by process
  // ancestry is in the record, so its exit still reaches the session that started it (#240).
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "recorded-parent-state");
  const name = "recorded-parent-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sh", "-c", "echo recorded; exit 4"], "recorded", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "codex",
      id: "recorded-thread",
      cwd: paneDir,
      title: "recorded",
      parent: "codex:recorded-parent",
      startedAt: Date.now(),
      pane: name,
    });
    await reportSpawnExit(name, "", "");
    const messages = peekUnread("codex:recorded-parent");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toContain("codex:recorded-thread exited with status 4");
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a spawn from a plain shell with --as @peer reports its exit to that peer's inbox (#333)", async () => {
  const saved = { state: Bun.env.XDG_STATE_HOME, config: Bun.env.XDG_CONFIG_HOME };
  const root = join(paneDir, "peer-parent");
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  const pi = join(root, "pi.sh");
  writeFileSync(pi, "#!/bin/sh\nsleep 0.2\necho peer work done\n", { mode: 0o755 });
  writeFileSync(join(root, "config", "kiln", "config.toml"), `[agents]\npi = [${JSON.stringify(pi)}]\n`);
  Bun.env.XDG_STATE_HOME = join(root, "state");
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  // A plain shell: no agent session is the caller.
  const caller = spyOn(messages, "callerIdentity").mockReturnValue(undefined);
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const printed = spyOn(console, "log").mockImplementation(() => {});
  let pane = "";
  try {
    await runMsgCli(["spawn", "pi", "--dir", root, "--as", "@nebula", "--json", "--", "do the work"]);
    const spawned = JSON.parse(String(printed.mock.calls[0]?.[0]));
    expect(spawned).toEqual({ name: expect.stringMatching(/^pi:/), directory: root, parent: "@nebula" });
    pane = `pi-${spawned.name
      .slice("pi:".length)
      .replaceAll(/[^A-Za-z0-9]/g, "")
      .slice(0, 20)}`;
    for (let waited = 0; !ended(pane) && exists(pane) && waited < 5_000; waited += 20) await Bun.sleep(20);
    // The hook or the watcher may have reported already; the report is posted once under its id either way.
    await reportSpawnExit(pane, spawned.name, "@nebula", String(spawnRecord(pane)?.startedAt ?? ""));
    printed.mockClear();
    await runMsgCli(["inbox", "--as", "@nebula", "--wait", "5", "--json"]);
    const inbox = JSON.parse(String(printed.mock.calls[0]?.[0]));
    expect(inbox).toHaveLength(1);
    expect(inbox[0].to).toBe("@nebula");
    expect(inbox[0].body).toContain(`${spawned.name}`);
    expect(inbox[0].body).toContain("peer work done");
    // A name that is not a peer is refused before anything starts.
    await expect(runMsgCli(["spawn", "pi", "--dir", root, "--as", "nebula", "--", "go"])).rejects.toThrow(
      "a peer is @",
    );
  } finally {
    caller.mockRestore();
    discovery.mockRestore();
    printed.mockRestore();
    if (pane) kill(pane);
    for (const [key, value] of [
      ["XDG_STATE_HOME", saved.state],
      ["XDG_CONFIG_HOME", saved.config],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  }
}, 40_000);

test("kiln's tmux server outlives its last session, so a start right after a reap cannot meet it shutting down", () => {
  const name = "server-keeper";
  try {
    expect(start(name, paneDir, ["sleep", "60"], "keeper")).toBe(true);
    const shown = Bun.spawnSync(["tmux", "-L", `kiln-spawn-${process.pid}`, "show-options", "-gv", "exit-empty"]);
    expect(shown.stdout.toString().trim()).toBe("off");
  } finally {
    kill(name);
  }
});

test("a resumed Claude child carries on its conversation in the directory it began in", () => {
  const config = mkdtempSync(join(tmpdir(), "kiln-spawn-config-"));
  const dir = mkdtempSync(join(tmpdir(), "kiln-spawn-"));
  const previous = Bun.env.CLAUDE_CONFIG_DIR;
  Bun.env.CLAUDE_CONFIG_DIR = config;
  try {
    const id = "0f9a28c0-019a-4c72-9821-825fd64311f6";
    mkdirSync(join(config, "projects", "-somewhere"), { recursive: true });
    writeFileSync(
      join(config, "projects", "-somewhere", `${id}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: dir, sessionId: id })}\n`,
    );
    const options = spawnOptions(["claude", "--resume", `claude:${id}`, "--", "carry on"], "/tmp");
    expect(options).toMatchObject({ agent: "claude", dir, resume: { id, codeMode: false } });
    expect(headlessCommand(["claude"], "claude", id, "carry on", undefined, undefined, options.resume)).toEqual([
      "env",
      "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0",
      "claude",
      "-p",
      "--allow-account-switch",
      "--resume",
      id,
      "carry on",
    ]);
    // Claude resumes a Code Mode conversation only with Code Mode on.
    expect(
      interactiveClaudeCommand(["claude"], id, "carry on", undefined, undefined, "/account", { id, codeMode: true }),
    ).toEqual([
      "env",
      "CLAUDE_CONFIG_DIR=/account",
      "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1",
      "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1",
      "claude",
      "--resume",
      id,
      "--",
      "carry on",
    ]);
    // Claude will not resume a Code Mode conversation with Remote Control on, even when the configured command has it.
    const codeMode = { id, codeMode: true };
    expect(headlessCommand(["claude", "--remote-control"], "claude", id, "go", undefined, undefined, codeMode)).toEqual(
      [
        "env",
        "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0",
        "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1",
        "claude",
        "-p",
        "--allow-account-switch",
        "--resume",
        id,
        "go",
      ],
    );
    expect(
      interactiveClaudeCommand(["claude", "--remote-control"], id, "go", undefined, undefined, "/account", codeMode),
    ).not.toContain("--remote-control");
    expect(
      interactiveClaudeCommand(["claude", "--remote-control"], id, "go", undefined, undefined, "/account", {
        id,
        codeMode: false,
      }),
    ).toContain("--remote-control");
    expect(() => spawnOptions(["claude", "--resume", "1c949e39", "--", "go"])).toThrow(
      "no Claude conversation 1c949e39",
    );
    expect(() => spawnOptions(["claude", "--resume", id, "--dir", dir, "--", "go"])).toThrow("drop --dir");
    expect(() => spawnOptions(["pi", "--resume", id, "--", "go"])).toThrow("claude only");
    // A Code Mode conversation resumes only in the interactive terminal, so a headless resume is refused up front.
    const coded = "5a1c0e22-3b0f-4a35-9c4e-1d5f0c0a9b11";
    writeFileSync(
      join(config, "projects", "-somewhere", `${coded}.jsonl`),
      `${JSON.stringify({ type: "user", cwd: dir, sessionId: coded })}\n${JSON.stringify({ type: "repl-mode", replMode: true })}\n`,
    );
    expect(() => spawnOptions(["claude", "--resume", coded, "--", "go"])).toThrow("--interactive");
    expect(spawnOptions(["claude", "--resume", coded, "--interactive", "--", "go"]).resume?.codeMode).toBe(true);
  } finally {
    if (previous === undefined) delete Bun.env.CLAUDE_CONFIG_DIR;
    else Bun.env.CLAUDE_CONFIG_DIR = previous;
    rmSync(config, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interactive Claude child runs its full terminal UI with the chosen id, title, model and config dir", () => {
  expect(interactiveClaudeCommand(["claude"], "id", "work", undefined, undefined, "/account").slice(0, 5)).toEqual([
    "env",
    "CLAUDE_CONFIG_DIR=/account",
    "claude",
    "--session-id",
    "id",
  ]);
  // Without a config dir the child uses the home default, not one kiln's tmux server inherited.
  expect(interactiveClaudeCommand(["mclaude", "--chrome"], "id", "-start the sweep", "sweep", "opus")).toEqual([
    "env",
    "-u",
    "CLAUDE_CONFIG_DIR",
    "mclaude",
    "--chrome",
    "--session-id",
    "id",
    "--name",
    "sweep",
    "--model",
    "opus",
    "--",
    "-start the sweep",
  ]);
  const dir = mkdtempSync(join(tmpdir(), "kiln-spawn-"));
  expect(spawnOptions(["claude", "--interactive", "--dir", dir, "--", "work"]).interactive).toBe(true);
  for (const agent of ["codex", "opencode", "pi", "muse", "agy"] as const)
    expect(spawnOptions([agent, "--interactive", "--dir", dir, "--", "work"]).interactive).toBe(true);
});

test("a spawned Codex run is named by the thread whose writer lock it holds", async () => {
  const thread = "01a1e476-5fbb-78d0-9ae0-1402282e804b";
  const locks = join(paneDir, "thread-writer-locks");
  mkdirSync(locks, { recursive: true });
  // Codex opens the lock a moment after it starts, once it has chosen the thread.
  const run = Bun.spawn(["sh", "-c", 'sleep 0.2; exec 3>"$1"; sleep 10', "sh", join(locks, `${thread}.lock`)]);
  try {
    expect(await spawnedConversation(run.pid, nativeSessions.codexThreadId)).toBe(thread);
  } finally {
    run.kill();
  }
  // A run that exits before it starts a thread has none, and the wait ends with it.
  const quit = Bun.spawn(["sh", "-c", "exit 1"]);
  await quit.exited;
  const started = Date.now();
  expect(await spawnedConversation(quit.pid, nativeSessions.codexThreadId, 10_000)).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(1_000);
});

test("an exit watcher relays what a sandboxed child left in its outbox, as from that child (#264)", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "outbox-state");
  const name = "outbox-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sleep", "60"], "outbox", true)).toBe(true);
    recordSpawn({ agent: "codex", id: "outbox-thread", cwd: paneDir, startedAt: Date.now(), pane: name });
    const watching = watchSpawnExit(name, "", "claude:outbox-parent", "", 20);
    mkdirSync(outboxPath(name), { recursive: true });
    writeOutbox(outboxPath(name), "claude:outbox-parent", "review done");
    writeOutbox(outboxPath(name), "reviewer", "lost?");
    writeOutbox(outboxPath(name), "codex:outbox-thread", "me");
    writeOutbox(outboxPath(name), "@nebula", "for the peer");
    mailbox.post("@pc1:claude:away", "claude:someone", "from pc1");
    writeOutbox(outboxPath(name), "@pc1", "for the computer");
    let messages: mailbox.Message[] = [];
    for (let waited = 0; !messages.length && waited < 2_000; waited += 20) {
      await Bun.sleep(20);
      messages = peekUnread("claude:outbox-parent");
    }
    expect(messages.map(({ from, body }) => ({ from, body }))).toEqual([
      { from: "codex:outbox-thread", body: "review done" },
    ]);
    // A peer is a mailbox, not a session, so it is posted as named rather than looked up.
    expect(peekUnread("@nebula").map(({ from, body }) => ({ from, body }))).toEqual([
      { from: "codex:outbox-thread", body: "for the peer" },
    ]);
    // A name that finds no one, or the child's own, comes back to the child with the reason, since it was told "queued".
    // Sends in one millisecond have no order between them, so these are compared sorted.
    const notices = peekUnread("codex:outbox-thread").map(({ from, body }) => ({ from, body }));
    expect(notices.sort((a, b) => a.body.localeCompare(b.body))).toEqual([
      {
        from: "kiln-spawn:codex:outbox-thread",
        body: "Your message to @pc1 was not delivered: @pc1 names a computer, not a session or peer, and nothing there reads it. Message one of its sessions that has written here: @pc1:claude:away\n\nfor the computer",
      },
      {
        from: "kiln-spawn:codex:outbox-thread",
        body: "Your message to codex:outbox-thread was not delivered: you cannot message yourself\n\nme",
      },
      {
        from: "kiln-spawn:codex:outbox-thread",
        body: "Your message to reviewer was not delivered: no running session is called reviewer; run kiln msg list\n\nlost?",
      },
    ]);
    // Codex's sandbox leaves an empty mount point for each name it protects; the exit report clears them and the outbox.
    mkdirSync(join(outboxPath(name), ".codex"));
    kill(name);
    await watching;
    expect(existsSync(outboxPath(name))).toBe(false);
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("an outbox full name that matches no session goes to the awaySender peer that last wrote from it", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "outbox-away-state");
  const name = "outbox-away-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sleep", "60"], "outbox-away", true)).toBe(true);
    recordSpawn({ agent: "codex", id: "outbox-away-thread", cwd: paneDir, startedAt: Date.now(), pane: name });
    const away = "@desk:claude:away-parent";
    mailbox.post(away, "claude:here", "earlier from the session away");
    mkdirSync(outboxPath(name), { recursive: true });
    writeOutbox(outboxPath(name), "claude:away-parent", "reply from the child");
    kill(name);
    await reportSpawnExit(name, "codex:outbox-away-thread", "claude:outbox-parent", "");
    expect(peekUnread(away).map(({ from, to, body }) => ({ from, to, body }))).toEqual([
      { from: "codex:outbox-away-thread", to: away, body: "reply from the child" },
    ]);
    expect(peekUnread("claude:away-parent")).toEqual([]);
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("an away sender's name goes to its address even while discovery is down", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "outbox-away-down-state");
  const name = "outbox-away-down-child";
  const discovery = spyOn(sessions, "listSessions").mockRejectedValue(new Error("Claude unavailable"));
  try {
    expect(start(name, paneDir, ["sleep", "60"], "outbox-away-down", true)).toBe(true);
    recordSpawn({ agent: "codex", id: "outbox-down-thread", cwd: paneDir, startedAt: Date.now(), pane: name });
    const away = "@desk:claude:down-parent";
    mailbox.post(away, "claude:here", "earlier from the session away");
    mkdirSync(outboxPath(name), { recursive: true });
    writeOutbox(outboxPath(name), "claude:down-parent", "reply from the child");
    kill(name);
    await reportSpawnExit(name, "codex:outbox-down-thread", "claude:outbox-parent", "");
    expect(peekUnread(away).map(({ body }) => body)).toEqual(["reply from the child"]);
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("the host relays one handoff receipt from its successor's outbox while the process is live", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  const outbox = Bun.env.KILN_OUTBOX;
  const authorized = Bun.env.KILN_HANDOFF_RECEIPT;
  Bun.env.XDG_STATE_HOME = join(paneDir, "handoff-receipt-state");
  const name = `codex-${crypto.randomUUID()}`;
  const peer = `@handoff:codex-${crypto.randomUUID()}`;
  const alias = "1234:5678";
  const body = "Scope: two tickets. First action: inspect CI.";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const printed = spyOn(console, "log").mockImplementation(() => {});
  let watching: Promise<void> | undefined;
  try {
    expect(start(name, paneDir, ["sleep", "60"], "handoff", true)).toBe(true);
    recordSpawn({ agent: "codex", id: alias, cwd: paneDir, startedAt: Date.now(), pane: name, handoffReceipt: peer });
    mailbox.post("codex:other", peer, "normal message");
    await runMsgCli(["handoff", peer, "--json"]);
    expect(printed.mock.calls.at(-1)?.[0]).toBe("null");
    Bun.env.KILN_HANDOFF_RECEIPT = `@handoff:${name}`;
    Bun.env.KILN_OUTBOX = outboxPath(name);
    await expect(runMsgCli(["send", peer, "wrong sender"])).rejects.toThrow("only the Codex successor");
    Bun.env.KILN_HANDOFF_RECEIPT = peer;
    mkdirSync(Bun.env.KILN_OUTBOX, { recursive: true });
    const forged = `@handoff:${name}`;
    mailbox.writeOutbox(Bun.env.KILN_OUTBOX, forged, "forged acknowledgment");
    await runMsgCli(["send", peer, body]);
    watching = watchSpawnExit(name, "codex:forged", "", "", 20);
    for (let waited = 0; !mailbox.handoffReceipt(peer) && waited < 2_000; waited += 20) await Bun.sleep(20);
    await runMsgCli(["handoff", peer, "--json"]);
    const receipt = JSON.parse(String(printed.mock.calls.at(-1)?.[0]));
    expect(receipt).toMatchObject({ from: `codex:${alias}`, to: peer, body });
    expect(mailbox.handoffReceipt(forged)).toBeUndefined();
  } finally {
    kill(name);
    await watching;
    discovery.mockRestore();
    printed.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    if (outbox === undefined) delete Bun.env.KILN_OUTBOX;
    else Bun.env.KILN_OUTBOX = outbox;
    if (authorized === undefined) delete Bun.env.KILN_HANDOFF_RECEIPT;
    else Bun.env.KILN_HANDOFF_RECEIPT = authorized;
  }
});

test.each(["missing", "unreadable"])(
  "a known child still relays ordinary mail when its spawn record is %s",
  async (stateKind) => {
    const state = Bun.env.XDG_STATE_HOME;
    Bun.env.XDG_STATE_HOME = join(paneDir, `outbox-${stateKind}-spawn-record`);
    const name = `known-child-${stateKind}`;
    const child = "claude:known-child";
    const run = "1";
    const box = outboxPath(`${name}.${run}`);
    const recipient = "@outbox-recipient";
    const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
    const read = spyOn(savedSessions, "storedSpawnRecord").mockImplementation(() => {
      if (stateKind === "unreadable") throw new Error("session state temporarily locked");
      return undefined;
    });
    let watching: Promise<void> | undefined;
    try {
      expect(start(name, paneDir, ["sleep", "60"], "ordinary outbox", true)).toBe(true);
      mkdirSync(box, { recursive: true });
      mailbox.writeOutbox(box, recipient, "finished the review");
      watching = watchSpawnExit(name, child, "", run, 20);
      for (let waited = 0; !peekUnread(recipient).length && waited < 1_000; waited += 20) await Bun.sleep(20);
      expect(peekUnread(recipient)).toMatchObject([{ from: child, body: "finished the review" }]);
    } finally {
      kill(name);
      await watching;
      read.mockRestore();
      discovery.mockRestore();
      if (state === undefined) delete Bun.env.XDG_STATE_HOME;
      else Bun.env.XDG_STATE_HOME = state;
    }
  },
);

test("a live relay leaves its receipt queued if the spawn record cannot be read", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "handoff-live-read-error");
  const name = `codex-${crypto.randomUUID()}`;
  const peer = `@handoff:codex-${crypto.randomUUID()}`;
  const box = outboxPath(name);
  const body = "Scope: two tickets. First action: inspect CI.";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const read = spyOn(savedSessions, "storedSpawnRecord").mockImplementationOnce(() => {
    throw new Error("session state temporarily locked");
  });
  let watching: Promise<void> | undefined;
  try {
    expect(start(name, paneDir, ["sleep", "60"], "handoff", true)).toBe(true);
    expect(
      recordSpawn({
        agent: "codex",
        id: "read-retry-thread",
        cwd: paneDir,
        startedAt: Date.now(),
        pane: name,
        handoffReceipt: peer,
      }),
    ).toBe(true);
    mkdirSync(box, { recursive: true });
    mailbox.writeOutbox(box, peer, body);
    watching = watchSpawnExit(name, "", "", "", 20);
    for (let waited = 0; !read.mock.calls.length && waited < 2_000; waited += 20) await Bun.sleep(20);
    expect(read.mock.calls).toHaveLength(1);
    expect(readdirSync(box).filter((file) => file.endsWith(".json"))).toHaveLength(1);
    expect(mailbox.handoffReceipt(peer)).toBeUndefined();

    kill(name);
    await watching;
    expect(mailbox.handoffReceipt(peer)).toMatchObject({ from: "codex:read-retry-thread", to: peer, body });
  } finally {
    read.mockRestore();
    kill(name);
    await watching;
    discovery.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a spawn carries its explicit account pin into its tmux launch", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  const config = Bun.env.XDG_CONFIG_HOME;
  const root = join(paneDir, "spawn-account-pin");
  Bun.env.XDG_STATE_HOME = join(root, "state");
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  writeFileSync(
    join(root, "config", "kiln", "config.toml"),
    `[agents]\nclaude = [${JSON.stringify(process.execPath)}]\n`,
  );
  const usage = spyOn(quota, "readQuota").mockResolvedValue([{ agent: "claude", windows: [], source: "none" }]);
  const pane = spyOn(tmux, "start").mockReturnValue(false);
  try {
    await expect(spawnAgent({ agent: "claude", dir: root, prompt: "continue", account: "default" })).rejects.toThrow(
      "could not start Claude",
    );
    expect(pane.mock.calls[0]?.[8]?.accountPinned).toBe(true);
  } finally {
    pane.mockRestore();
    usage.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    if (config === undefined) delete Bun.env.XDG_CONFIG_HOME;
    else Bun.env.XDG_CONFIG_HOME = config;
  }
});

test("a headless run explicitly pinned at launch records its refusal without restarting", async () => {
  const name = "pin-at-launch";
  const parent = "claude:pinned-child-parent";
  const previous = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "pinned-launch-state");
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const usage = spyOn(quota, "readQuota").mockResolvedValue([]);
  const limit = spyOn(limits, "detectLimit").mockReturnValue({});
  const route = spyOn(routing, "routeAfterLimit");
  try {
    expect(
      start(name, paneDir, ["sh", "-c", "exit 1"], "pinned", true, undefined, {}, undefined, { accountPinned: true }),
    ).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "codex",
      id: "account-pinned-id",
      account: "team",
      cwd: paneDir,
      pane: name,
      startedAt: Date.now(),
      brief: "continue the task",
    });
    await reportSpawnExit(name, "", parent);
    expect(route).not.toHaveBeenCalled();
    expect(
      takeUnread(parent)
        .map((message) => message.body)
        .join("\n"),
    ).toContain("pinned to codex account team");
  } finally {
    kill(name);
    route.mockRestore();
    limit.mockRestore();
    usage.mockRestore();
    discovery.mockRestore();
    if (previous === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = previous;
  }
});

test("a Codex account retry keeps the handoff receipt and tells the parent the new identity", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  const config = Bun.env.XDG_CONFIG_HOME;
  const root = join(paneDir, "handoff-codex-account-retry");
  Bun.env.XDG_STATE_HOME = join(root, "state");
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  const name = `codex-${crypto.randomUUID()}`;
  const peer = `@handoff:codex-${crypto.randomUUID()}`;
  const thread = "01a1e476-5fbb-78d0-9ae0-1402282e804b";
  const parent = "claude:handoff-parent";
  const args = join(root, "args");
  const codex = join(root, "codex.sh");
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  writeFileSync(
    codex,
    `#!/bin/sh
printf '%s\\n' "$KILN_HANDOFF_RECEIPT" "$KILN_OUTBOX" "$@" > "${args}.tmp"
mv "${args}.tmp" "${args}"
exec sleep 60
`,
    { mode: 0o755 },
  );
  writeFileSync(join(root, "config", "kiln", "config.toml"), `[agents]\ncodex = [${JSON.stringify(codex)}]\n`);

  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const usage = spyOn(quota, "readQuota").mockResolvedValue([]);
  const limit = spyOn(limits, "detectLimit").mockReturnValue({});
  const route = spyOn(routing, "routeAfterLimit").mockResolvedValue({
    agent: "codex",
    route: { name: "next", env: {} },
  });
  const identify = spyOn(nativeSessions, "codexThreadId").mockReturnValue(thread);
  try {
    expect(start(name, root, ["sh", "-c", "exit 1"], "handoff", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "codex",
      id: "old-thread",
      cwd: root,
      startedAt: Date.now(),
      pane: name,
      account: "previous",
      brief: `Acknowledge at ${peer}`,
      handoffReceipt: peer,
      replacedSessions: "claude:coordinator",
    });
    await reportSpawnExit(name, "", parent);
    for (let waited = 0; !existsSync(args) && waited < 2_000; waited += 20) await Bun.sleep(20);
    const [address, outbox, ...prompt] = readFileSync(args, "utf8").split("\n");
    expect(address).toBe(peer);
    expect(outbox).not.toBe(outboxPath(name));
    expect(spawnRecord(basename(outbox ?? ""))).toMatchObject({
      handoffReceipt: peer,
      replacedSessions: "claude:coordinator,codex:old-thread",
    });
    expect(prompt.join("\n")).toContain(`Acknowledge at ${peer}`);
    const notices = takeUnread(parent)
      .map(({ body }) => body)
      .join("\n");
    expect(notices).toContain(`as codex:${thread}`);
    expect(notices).toContain(`kiln msg handoff ${peer}`);
  } finally {
    if (existsSync(args)) {
      const outbox = readFileSync(args, "utf8").split("\n")[1];
      if (outbox) kill(basename(outbox));
    }
    kill(name);
    identify.mockRestore();
    route.mockRestore();
    limit.mockRestore();
    usage.mockRestore();
    discovery.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    if (config === undefined) delete Bun.env.XDG_CONFIG_HOME;
    else Bun.env.XDG_CONFIG_HOME = config;
  }
});

test("the exit hook retries a dead successor's receipt after a transient write failure", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "handoff-receipt-retry-state");
  const name = `codex-${crypto.randomUUID()}`;
  const peer = `@handoff:codex-${crypto.randomUUID()}`;
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const body = "Scope: two tickets. First action: inspect CI.";
  const read = spyOn(savedSessions, "storedSpawnRecord");
  const unavailable = () => {
    throw new Error("session state temporarily locked");
  };
  const writeReceipt = spyOn(mailbox, "recordHandoffReceipt").mockImplementationOnce(() => {
    throw new Error("mailbox temporarily locked");
  });
  try {
    expect(start(name, paneDir, ["sh", "-c", "exit 0"], "handoff", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "codex",
      id: "retry-thread",
      cwd: paneDir,
      startedAt: Date.now(),
      pane: name,
      handoffReceipt: peer,
    });
    mkdirSync(outboxPath(name), { recursive: true });
    mailbox.writeOutbox(outboxPath(name), peer, body);
    read.mockImplementationOnce(unavailable);
    expect(await reportSpawnExit(name, "codex:forged", "")).toBe("retry");
    const saved = spawnRecord(name);
    read.mockReturnValueOnce(saved).mockImplementationOnce(unavailable);
    expect(await reportSpawnExit(name, "codex:forged", "")).toBe("retry");
    expect(writeReceipt.mock.calls).toHaveLength(0);
    expect(await reportSpawnExit(name, "codex:forged", "")).toBe("retry");
    expect(exists(name)).toBe(true);
    expect(mailbox.handoffReceipt(peer)).toBeUndefined();

    writeReceipt.mockImplementationOnce(() => {
      throw new Error("mailbox temporarily locked again");
    });
    await runMsgCli(["exit", name, "codex:forged", ""]);
    expect(writeReceipt.mock.calls).toHaveLength(3);
    expect(exists(name)).toBe(false);
    expect(mailbox.handoffReceipt(peer)).toMatchObject({ from: "codex:retry-thread", to: peer, body });
  } finally {
    read.mockRestore();
    writeReceipt.mockRestore();
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a dead successor's watcher stops retrying and keeps its queued receipt after the deadline", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "handoff-receipt-retry-deadline");
  const name = `codex-${crypto.randomUUID()}`;
  const peer = `@handoff:codex-${crypto.randomUUID()}`;
  const box = outboxPath(name);
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  const now = Date.now();
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const writeReceipt = spyOn(mailbox, "recordHandoffReceipt").mockImplementation(() => {
    clock.mockReturnValue(60_000);
    throw new Error("mailbox permanently unavailable");
  });
  try {
    expect(start(name, paneDir, ["sh", "-c", "exit 0"], "handoff", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    expect(
      recordSpawn({
        agent: "codex",
        id: "deadline-thread",
        cwd: paneDir,
        startedAt: now,
        pane: name,
        handoffReceipt: peer,
      }),
    ).toBe(true);
    mkdirSync(box, { recursive: true });
    mailbox.writeOutbox(box, peer, "A receipt that could not be stored");

    await expect(watchSpawnExit(name, "", "")).rejects.toThrow("before the retry deadline");
    expect(writeReceipt.mock.calls).toHaveLength(1);
    expect(readdirSync(box).filter((file) => file.endsWith(".json"))).toHaveLength(1);
    expect(mailbox.handoffReceipt(peer)).toBeUndefined();
    expect(exists(name)).toBe(true);
  } finally {
    kill(name);
    writeReceipt.mockRestore();
    clock.mockRestore();
    discovery.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a child's message to a headless run is returned to it, even one posted while discovery was down (#400)", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "outbox-refused-state");
  const name = "outbox-refused";
  const child = "codex:refused-child";
  const run = {
    agent: "codex",
    id: "exec-run",
    pid: 41,
    startedAt: 1,
    activity: "working",
    codexExec: true,
    place: { kind: "job" },
  } as unknown as sessions.Session;
  const discovery = spyOn(sessions, "listSessions")
    .mockRejectedValueOnce(new Error("discovery down"))
    .mockResolvedValue([run]);
  const realNow = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(realNow);
  const toRun = () => mailbox.pending().filter((message) => message.to === "codex:exec-run");
  const notices = () => peekUnread(child).map(({ body }) => body);
  try {
    expect(start(name, paneDir, ["sleep", "60"], "outbox", true)).toBe(true);
    recordSpawn({ agent: "codex", id: "refused-child", cwd: paneDir, startedAt: realNow, pane: name });
    mkdirSync(outboxPath(name), { recursive: true });
    writeOutbox(outboxPath(name), "codex:exec-run", "first");
    const watching = watchSpawnExit(name, "", "", "", 20);
    // Without discovery a full name is posted as given, since kiln cannot tell what reads it.
    for (let waited = 0; !toRun().length && waited < 2_000; waited += 20) await Bun.sleep(20);
    expect(toRun().map(({ body }) => body)).toEqual(["first"]);
    // The watcher's retry finds the run, and one sent once it is listed is returned as it is relayed.
    writeOutbox(outboxPath(name), "codex:exec-run", "second");
    clock.mockReturnValue(realNow + 60_000);
    for (let waited = 0; notices().length < 2 && waited < 2_000; waited += 20) await Bun.sleep(20);
    const reason = "it is a headless codex exec run, which reads only its brief";
    expect(notices().sort()).toEqual([
      `Your message to codex:exec-run was not delivered: ${reason}\n\nfirst`,
      `Your message to codex:exec-run was not delivered: ${reason}\n\nsecond`,
    ]);
    expect(toRun()).toEqual([]);
    kill(name);
    await watching;
  } finally {
    clock.mockRestore();
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a Codex child's exit clears the mount points its sandbox left in granted git metadata, not in checkouts (#338)", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "mount-state");
  const name = "mount-child";
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kiln-mounts-")));
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(git("init", "-q", "main").exitCode).toBe(0);
    expect(
      git("-C", "main", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
        .exitCode,
    ).toBe(0);
    expect(git("-C", "main", "worktree", "add", "-q", join(root, "tree")).exitCode).toBe(0);
    const admin = join(root, "main", ".git", "worktrees", "tree");
    // Codex mounts the names it protects, empty, in each root; a checkout's directories are the user's, and a sibling
    // child may still have its own protection mounted there.
    for (const dir of [join(root, "tree", ".codex"), join(admin, ".git")]) mkdirSync(dir);
    expect(start(name, paneDir, ["sleep", "60"], "mount", true)).toBe(true);
    recordSpawn({ agent: "codex", id: "mount-thread", cwd: join(root, "main"), startedAt: Date.now(), pane: name });
    kill(name);
    await reportSpawnExit(name, "codex:mount-thread", "");
    expect(existsSync(join(admin, ".git"))).toBe(false);
    expect(existsSync(join(root, "tree", ".codex"))).toBe(true);
  } finally {
    discovery.mockRestore();
    kill(name);
    rmSync(root, { recursive: true, force: true });
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("an exit without discovery relays full names, and the resumed run relays the rest (#264)", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "outbox-offline-state");
  const name = "outbox-offline";
  const child = "claude:offline-child";
  const discovery = spyOn(sessions, "listSessions").mockRejectedValue(new Error("discovery down"));
  const first = { agent: "claude" as const, id: "offline-child", cwd: paneDir, pane: name, runBound: true };
  const box = (run: number) => outboxPath(`${name}.${run}`);
  try {
    expect(start(name, paneDir, ["sleep", "60"], "outbox", true)).toBe(true);
    recordSpawn({ ...first, startedAt: 1_000 });
    mkdirSync(box(1_000), { recursive: true });
    writeOutbox(box(1_000), "claude:offline-parent", "done");
    writeOutbox(box(1_000), "compute/pi:remote-child", "from the sandbox");
    writeOutbox(box(1_000), "reviewer", "later");
    writeOutbox(box(1_000), "@nebula", "peer");
    kill(name);
    await reportSpawnExit(name, child, "claude:offline-parent", "1000");
    expect(peekUnread("claude:offline-parent").map(({ from, body }) => ({ from, body }))[0]).toEqual({
      from: child,
      body: "done",
    });
    // A peer needs no discovery, so it is relayed too.
    expect(peekUnread("@nebula").map(({ body }) => body)).toEqual(["peer"]);
    expect(peekUnread("compute/pi:remote-child").map(({ from, body }) => ({ from, body }))).toEqual([
      { from: child, body: "from the sandbox" },
    ]);
    expect(readdirSync(box(1_000)).filter((file) => file.endsWith(".json"))).toHaveLength(1);

    // The resumed run has its own outbox, and relays what the first one left once discovery is back.
    discovery.mockResolvedValue([]);
    expect(start(name, paneDir, ["sleep", "60"], "outbox", true)).toBe(true);
    recordSpawn({ ...first, startedAt: 2_000 });
    mkdirSync(box(2_000), { recursive: true });
    kill(name);
    await reportSpawnExit(name, child, "claude:offline-parent", "2000");
    expect(peekUnread(child).map(({ body }) => body)).toEqual([
      "Your message to reviewer was not delivered: no running session is called reviewer; run kiln msg list\n\nlater",
    ]);
    expect(existsSync(box(1_000))).toBe(false);
    expect(existsSync(box(2_000))).toBe(false);
  } finally {
    discovery.mockRestore();
    kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});

test("a Codex child in a linked worktree may write that worktree's git metadata (#264)", () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-grants-"));
  try {
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(git("init", "-q", "main").exitCode).toBe(0);
    expect(
      git("-C", "main", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
        .exitCode,
    ).toBe(0);
    expect(git("-C", "main", "worktree", "add", "-q", join(root, "tree")).exitCode).toBe(0);
    const common = join(realpathSync(root), "main", ".git");
    // Only the subdirectories a commit writes are granted, never the common dir itself: its config and hooks
    // would run unsandboxed later. A linked worktree is granted its own admin dir; the main checkout is
    // granted the linked worktrees' checkouts and admin dirs, because git add, commit and fetch in the main checkout
    // write root files of the common dir (index, FETCH_HEAD) that a directory grant cannot name (#338).
    const shared = ["objects", "refs", "logs"].map((part) => join(common, part));
    expect(spawnGrants("codex", join(root, "tree"), "/outbox")).toEqual([
      "/outbox",
      join(common, "worktrees", "tree"),
      ...shared,
    ]);
    expect(spawnGrants("codex", join(root, "main"), "/outbox")).toEqual([
      "/outbox",
      join(realpathSync(root), "tree"),
      join(common, "worktrees", "tree"),
      ...shared,
    ]);
    expect(spawnGrants("claude", join(root, "tree"), "/outbox")).toEqual(["/outbox"]);
    expect(headlessCommand(["codex"], "codex", "", "go", undefined, undefined, undefined, ["/a", "/b"])).toEqual([
      "codex",
      "exec",
      "--skip-git-repo-check",
      "--add-dir",
      "/a",
      "--add-dir",
      "/b",
      "go",
    ]);
    // Claude grants its sandbox the outbox: --add-dir would first ask whether to trust it, and hold the child there.
    const grant = (allowWrite: string[], more = {}) =>
      JSON.stringify({ ...more, sandbox: { filesystem: { allowWrite } } });
    expect(claudeGrants(["claude"], root, ["/outbox"])).toEqual(["claude", "--settings", grant(["/outbox"])]);
    // Claude reads only the last --settings, so the one the configured command passes carries the grant.
    const inline = JSON.stringify({ model: "opus", sandbox: { filesystem: { allowWrite: ["/mine"] } } });
    expect(claudeGrants(["claude", "--settings", "{}", "--settings", inline, "--chrome"], root, ["/outbox"])).toEqual([
      "claude",
      "--settings",
      "{}",
      "--settings",
      grant(["/mine", "/outbox"], { model: "opus" }),
      "--chrome",
    ]);
    writeFileSync(join(root, "team.json"), JSON.stringify({ env: { A: "1" } }));
    expect(claudeGrants(["claude", "--settings=team.json"], root, ["/outbox"])).toEqual([
      "claude",
      "--settings",
      grant(["/outbox"], { env: { A: "1" } }),
    ]);
    expect(() => claudeGrants(["claude", "--settings", '{"sandbox": []}'], root, ["/outbox"])).toThrow(
      "is not a JSON object",
    );
    const interactive = interactiveClaudeCommand(claudeGrants(["claude"], root, ["/outbox"]), "id", "go");
    expect(interactive).not.toContain("--add-dir");
    expect(interactive).toContain(grant(["/outbox"]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Codex child at a main checkout may work in each of its linked worktrees (#338)", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kiln-grants-")));
  try {
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    expect(git("init", "-q", "main").exitCode).toBe(0);
    // A repository without a linked worktree has nothing to grant, and neither does a directory outside one.
    expect(spawnGrants("codex", join(root, "main"), "/outbox")).toEqual(["/outbox"]);
    expect(spawnGrants("codex", root, "/outbox")).toEqual(["/outbox"]);
    expect(
      git("-C", "main", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
        .exitCode,
    ).toBe(0);
    for (const name of ["b", "a", "gone"])
      expect(git("-C", "main", "worktree", "add", "-q", join(root, name)).exitCode).toBe(0);
    rmSync(join(root, "gone"), { recursive: true });
    mkdirSync(join(root, "main", "sub"));
    const common = join(root, "main", ".git");
    const shared = ["objects", "refs", "logs"].map((part) => join(common, part));
    // Each live worktree gets its checkout and admin dir, in name order; one whose checkout is gone is left for
    // `git worktree prune`. A directory below the main checkout is the same repository.
    const expected = [
      "/outbox",
      join(root, "a"),
      join(root, "b"),
      join(common, "worktrees", "a"),
      join(common, "worktrees", "b"),
      ...shared,
    ];
    expect(spawnGrants("codex", join(root, "main"), "/outbox")).toEqual(expected);
    expect(spawnGrants("codex", join(root, "main", "sub"), "/outbox")).toEqual(expected);
    // Never the common dir, whose config and hooks run later, nor the worktrees dir that holds every admin dir.
    expect(expected).not.toContain(common);
    expect(expected).not.toContain(join(common, "worktrees"));
    // A child may write the admin dir it was granted, so a `gitdir` file that does not lead to a checkout pointing
    // back at that admin dir grants nothing: empty, the common dir, a directory outside the repository, an
    // unrelated checkout.
    const gitdir = (name: string) => join(common, "worktrees", name, "gitdir");
    const stray = join(root, "stray");
    mkdirSync(stray);
    writeFileSync(join(stray, ".git"), `gitdir: ${join(common, "worktrees", "a")}\n`);
    writeFileSync(gitdir("a"), "\n");
    writeFileSync(gitdir("b"), join(stray, ".git"));
    expect(spawnGrants("codex", join(root, "main"), "/outbox")).toEqual(["/outbox"]);
    writeFileSync(gitdir("a"), join(common, "x"));
    expect(spawnGrants("codex", join(root, "main"), "/outbox")).toEqual(["/outbox"]);
    // A relative `gitdir`, as git writes with worktree.useRelativePaths, is read from the admin dir.
    writeFileSync(gitdir("a"), "../../../../a/.git");
    expect(spawnGrants("codex", join(root, "main"), "/outbox")).toEqual([
      "/outbox",
      join(root, "a"),
      join(common, "worktrees", "a"),
      ...shared,
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("claudeRunHome resolves the home a run actually used", () => {
  const saved = Bun.env.CLAUDE_CONFIG_DIR;
  try {
    const accounts = [{ agent: "claude" as const, name: "jenny", home: "/tmp/jenny-home" }];
    expect(claudeRunHome("jenny", accounts)).toBe("/tmp/jenny-home");
    // A named account no longer in settings is unknown: nothing may be marked against another home.
    expect(claudeRunHome("gone", accounts)).toBeUndefined();
    // With no named accounts the run used the config dir kiln's own environment names.
    Bun.env.CLAUDE_CONFIG_DIR = "/tmp/env-home";
    expect(claudeRunHome(undefined, [])).toBe("/tmp/env-home");
    expect(claudeRunHome("default", [])).toBe("/tmp/env-home");
    // An unnamed run is the env route spawnAgent used, even when named accounts exist: a quota
    // read that failed leaves the route unnamed, and it runs in CLAUDE_CONFIG_DIR, not ~/.claude.
    expect(claudeRunHome(undefined, accounts)).toBe("/tmp/env-home");
  } finally {
    if (saved === undefined) delete Bun.env.CLAUDE_CONFIG_DIR;
    else Bun.env.CLAUDE_CONFIG_DIR = saved;
  }
});

test("a Claude child that dies on an expired login marks its account and is not restarted without a usable one (#337)", async () => {
  const saved = {
    state: Bun.env.XDG_STATE_HOME,
    config: Bun.env.XDG_CONFIG_HOME,
    home: Bun.env.HOME,
  };
  const root = join(paneDir, "auth-failure");
  const jenny = join(root, "jenny");
  mkdirSync(jenny, { recursive: true });
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  mkdirSync(join(root, "fakehome"), { recursive: true });
  // The CLI's structured answer for this home: not logged in.
  const auth = spyOn(claudeUsage, "askClaude").mockResolvedValue(false);
  writeFileSync(
    join(jenny, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "token", expiresAt: Date.now() + 3_600_000 } }),
  );
  writeFileSync(
    join(root, "config", "kiln", "config.toml"),
    `[agents]\nclaude = ["claude"]\n\n[[accounts]]\nagent = "claude"\nname = "jenny"\nhome = ${JSON.stringify(jenny)}\n\n[[accounts]]\nagent = "claude"\nname = "default"\ndisabled = true\n`,
  );
  Bun.env.XDG_STATE_HOME = join(root, "state");
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  Bun.env.HOME = join(root, "fakehome");
  const name = "auth-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(
      start(
        name,
        paneDir,
        ["sh", "-c", "echo 'Failed to authenticate: OAuth session expired and could not be refreshed'; exit 1"],
        "auth",
        true,
      ),
    ).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "claude",
      id: "auth-conversation",
      cwd: paneDir,
      title: "auth",
      startedAt: Date.now(),
      pane: name,
      account: "jenny",
      brief: "do the work",
    });
    await reportSpawnExit(name, "", "claude:parent");
    // The account had no quota windows, yet kiln no longer calls it usable.
    expect(claudeNeedsLogin(Date.now(), jenny)).toBe(true);
    const messages = takeUnread("claude:parent");
    expect(messages.map((message) => message.body).join("\n")).toContain("jenny");
    expect(messages.map((message) => message.body).join("\n")).toContain("kiln login claude jenny");
  } finally {
    auth.mockRestore();
    discovery.mockRestore();
    kill(name);
    for (const [key, value] of [
      ["XDG_STATE_HOME", saved.state],
      ["XDG_CONFIG_HOME", saved.config],
      ["HOME", saved.home],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  }
});

test("a login completed while Claude Code is asked is not recorded as failed (#337)", async () => {
  const saved = {
    state: Bun.env.XDG_STATE_HOME,
    config: Bun.env.XDG_CONFIG_HOME,
    home: Bun.env.HOME,
  };
  const root = join(paneDir, "auth-race");
  const jenny = join(root, "jenny");
  mkdirSync(jenny, { recursive: true });
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  mkdirSync(join(root, "fakehome"), { recursive: true });
  writeFileSync(
    join(jenny, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "old-token", expiresAt: Date.now() + 3_600_000 } }),
  );
  // The answer is for the old login; signing in again completes while the ask is in flight, so a
  // later ask (the quota read below) finds the fresh login signed in.
  let asks = 0;
  const auth = spyOn(claudeUsage, "askClaude").mockImplementation(async () => {
    if (asks++ > 0) return true;
    writeFileSync(
      join(jenny, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "fresh-token", expiresAt: Date.now() + 3_600_000 } }),
    );
    return false;
  });
  writeFileSync(
    join(root, "config", "kiln", "config.toml"),
    `[agents]\nclaude = ["claude"]\n\n[[accounts]]\nagent = "claude"\nname = "jenny"\nhome = ${JSON.stringify(jenny)}\n`,
  );
  Bun.env.XDG_STATE_HOME = join(root, "state");
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  Bun.env.HOME = join(root, "fakehome");
  const name = "auth-race-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sh", "-c", "exit 1"], "auth race", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "claude",
      id: "auth-race-conversation",
      cwd: paneDir,
      title: "auth race",
      startedAt: Date.now(),
      pane: name,
      account: "jenny",
      brief: "do the work",
    });
    await reportSpawnExit(name, "", "claude:parent");
    expect(claudeNeedsLogin(Date.now(), jenny)).toBe(false);
    const bodies = takeUnread("claude:parent")
      .map((message) => message.body)
      .join("\n");
    expect(bodies).not.toContain("login has ended");
  } finally {
    auth.mockRestore();
    discovery.mockRestore();
    kill(name);
    for (const [key, value] of [
      ["XDG_STATE_HOME", saved.state],
      ["XDG_CONFIG_HOME", saved.config],
      ["HOME", saved.home],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  }
});

test("an exit reporter marks the home recorded at spawn, not its own environment (#337)", async () => {
  const saved = {
    state: Bun.env.XDG_STATE_HOME,
    config: Bun.env.XDG_CONFIG_HOME,
    home: Bun.env.HOME,
    claudeConfig: Bun.env.CLAUDE_CONFIG_DIR,
  };
  const root = join(paneDir, "auth-recorded-home");
  const jenny = join(root, "jenny");
  const decoy = join(root, "decoy");
  mkdirSync(jenny, { recursive: true });
  mkdirSync(decoy, { recursive: true });
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  mkdirSync(join(root, "fakehome"), { recursive: true });
  const auth = spyOn(claudeUsage, "askClaude").mockResolvedValue(false);
  for (const [home, token] of [
    [jenny, "token"],
    [decoy, "decoy-token"],
  ] as const)
    writeFileSync(
      join(home, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: Date.now() + 3_600_000 } }),
    );
  writeFileSync(
    join(root, "config", "kiln", "config.toml"),
    `[agents]\nclaude = ["claude"]\n\n[[accounts]]\nagent = "claude"\nname = "jenny"\nhome = ${JSON.stringify(jenny)}\n\n[[accounts]]\nagent = "claude"\nname = "default"\ndisabled = true\n`,
  );
  Bun.env.XDG_STATE_HOME = join(root, "state");
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  Bun.env.HOME = join(root, "fakehome");
  // The reporter (tmux hook or watcher) runs in another environment than the spawner did.
  Bun.env.CLAUDE_CONFIG_DIR = decoy;
  const name = "auth-recorded-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(start(name, paneDir, ["sh", "-c", "exit 1"], "auth recorded", true)).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "claude",
      id: "auth-recorded-conversation",
      cwd: paneDir,
      title: "auth recorded",
      startedAt: Date.now(),
      pane: name,
      brief: "do the work",
      claudeHome: jenny,
    });
    await reportSpawnExit(name, "", "claude:parent");
    expect(claudeNeedsLogin(Date.now(), jenny)).toBe(true);
    expect(claudeNeedsLogin(Date.now(), decoy)).toBe(false);
  } finally {
    auth.mockRestore();
    discovery.mockRestore();
    kill(name);
    for (const [key, value] of [
      ["XDG_STATE_HOME", saved.state],
      ["XDG_CONFIG_HOME", saved.config],
      ["HOME", saved.home],
      ["CLAUDE_CONFIG_DIR", saved.claudeConfig],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  }
});

test("task output mentioning authentication failed does not mark a logged-in account (#337)", async () => {
  const saved = {
    state: Bun.env.XDG_STATE_HOME,
    config: Bun.env.XDG_CONFIG_HOME,
    home: Bun.env.HOME,
  };
  const root = join(paneDir, "auth-mention");
  const jenny = join(root, "jenny");
  mkdirSync(jenny, { recursive: true });
  mkdirSync(join(root, "config", "kiln"), { recursive: true });
  mkdirSync(join(root, "fakehome"), { recursive: true });
  // The CLI's structured answer for this home: still logged in, whatever the pane text said.
  const auth = spyOn(claudeUsage, "askClaude").mockResolvedValue(true);
  writeFileSync(
    join(jenny, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "token", expiresAt: Date.now() + 3_600_000 } }),
  );
  writeFileSync(
    join(root, "config", "kiln", "config.toml"),
    `[agents]\nclaude = ["claude"]\n\n[[accounts]]\nagent = "claude"\nname = "jenny"\nhome = ${JSON.stringify(jenny)}\n`,
  );
  Bun.env.XDG_STATE_HOME = join(root, "state");
  Bun.env.XDG_CONFIG_HOME = join(root, "config");
  Bun.env.HOME = join(root, "fakehome");
  const name = "auth-mention-child";
  const discovery = spyOn(sessions, "listSessions").mockResolvedValue([]);
  try {
    expect(
      start(name, paneDir, ["sh", "-c", "echo 'the API said authentication failed'; exit 1"], "auth mention", true),
    ).toBe(true);
    for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    recordSpawn({
      agent: "claude",
      id: "auth-mention-conversation",
      cwd: paneDir,
      title: "auth mention",
      startedAt: Date.now(),
      pane: name,
      account: "jenny",
      brief: "do the work",
    });
    await reportSpawnExit(name, "", "claude:parent");
    // Auth status says logged in, so the account stays usable and no login failover is reported.
    expect(claudeNeedsLogin(Date.now(), jenny)).toBe(false);
    const bodies = takeUnread("claude:parent")
      .map((message) => message.body)
      .join("\n");
    expect(bodies).not.toContain("login has ended");
    expect(bodies).toContain("exited with status 1");
  } finally {
    auth.mockRestore();
    discovery.mockRestore();
    kill(name);
    for (const [key, value] of [
      ["XDG_STATE_HOME", saved.state],
      ["XDG_CONFIG_HOME", saved.config],
      ["HOME", saved.home],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
  }
});

test("a hook's run is read back as exitReporter wrote it, and a hook that is not an exit report has none", () => {
  const hook = (...args: string[]) => `pane-died[0] ${exitHook(["env", "kiln", "msg", "exit", ...args])}`;
  expect(hookRun(hook("muse-a", "muse:a", "claude:lead", "1796042542606"))).toBe("1796042542606");
  expect(hookRun(hook("codex-a", "", "claude:lead"))).toBe("");
  expect(hookRun('pane-died[0] run-shell -b "echo done"')).toBeUndefined();
  expect(hookRun("")).toBeUndefined();
});

test.each(["exit", "watch"])(
  "any child's %s reporter sweeps an orphaned dead spawn pane, so headless use needs no list open to reap it (#399)",
  async (reporter) => {
    const state = Bun.env.XDG_STATE_HOME;
    Bun.env.XDG_STATE_HOME = join(paneDir, `${reporter}-sweep-state`);
    // A hook that does nothing stands for a reporter that found no record to claim the pane with.
    const onExit = exitHook(["true", "msg", "exit", "sweep-orphan", "", "claude:lead"]);
    const now = Date.now();
    const clock = spyOn(Date, "now");
    try {
      expect(start("sweep-orphan", paneDir, ["sh", "-c", "exit 0"], "sweep-orphan", false, onExit)).toBe(true);
      // Another child's record makes the state file the sweep reads to tell a pane with no record from one it misread.
      recordSpawn({
        agent: "claude",
        id: "other",
        cwd: paneDir,
        startedAt: 7_000,
        pane: "sweep-other",
        runBound: true,
      });
      for (let waited = 0; !ended("sweep-orphan") && waited < 2_000; waited += 20) await Bun.sleep(20);
      await runMsgCli([reporter, "sweep-other", "", ""]);
      expect(exists("sweep-orphan")).toBe(true);
      clock.mockReturnValue(now + 10 * 60_000);
      await runMsgCli([reporter, "sweep-other", "", ""]);
      expect(exists("sweep-orphan")).toBe(false);
    } finally {
      clock.mockRestore();
      kill("sweep-orphan");
      if (state === undefined) delete Bun.env.XDG_STATE_HOME;
      else Bun.env.XDG_STATE_HOME = state;
    }
  },
);

test("a dead spawn pane no reporter can claim is closed; a claimed, recent or hookless one is left", async () => {
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(paneDir, "reap-state");
  // A hook that does nothing, so the panes wait for the sweep rather than for a reporter.
  const hook = (name: string, run = "") =>
    exitHook(["true", "msg", "exit", name, "", "claude:lead", ...(run ? [run] : [])]);
  const panes = {
    "reap-orphan": hook("reap-orphan"),
    "reap-claimed": hook("reap-claimed", "7000"),
    "reap-rerun": hook("reap-rerun", "7000"),
  };
  try {
    for (const [name, onExit] of Object.entries(panes))
      expect(start(name, paneDir, ["sh", "-c", "exit 0"], name, false, onExit)).toBe(true);
    expect(start("reap-hookless", paneDir, ["sh", "-c", "exit 0"], "reap-hookless", true)).toBe(true);
    recordSpawn({
      agent: "claude",
      id: "claimed",
      cwd: paneDir,
      startedAt: 7_000,
      pane: "reap-claimed",
      runBound: true,
    });
    // A later run took this pane's record, so the hook bound to the first run has nothing to report.
    recordSpawn({ agent: "claude", id: "rerun", cwd: paneDir, startedAt: 7_001, pane: "reap-rerun", runBound: true });
    for (const name of [...Object.keys(panes), "reap-hookless"])
      for (let waited = 0; !ended(name) && waited < 2_000; waited += 20) await Bun.sleep(20);
    expect(await reapUnclaimed()).toBe(0);
    expect(await reapUnclaimed(Date.now() + 60_000)).toBe(0);
    expect(await reapUnclaimed(Date.now() + 10 * 60_000)).toBe(2);
    expect([...Object.keys(panes), "reap-hookless"].filter(exists)).toEqual(["reap-claimed", "reap-hookless"]);
  } finally {
    for (const name of [...Object.keys(panes), "reap-hookless"]) kill(name);
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
  }
});
