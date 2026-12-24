import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentCommand,
  closeSession,
  codexReconnectCommand,
  createSession,
  openSession,
  reconnectCodex,
  resumeStopped,
  sessionAction,
  startFromPhone,
} from "./launcher";
import { resumedCodexThread } from "./native-sessions";
import * as quota from "./quota";
import type { Remote } from "./remotes";
import { restartStopped } from "./saved-sessions";
import { localComputerName } from "./session-list";
import type { Session } from "./sessions";
import { defaults } from "./settings";
import * as tmux from "./tmux";
import { kill, kiln, start } from "./tmux";
import { killServer } from "./tmux-server";

/** The agent's own command line in a tmux call: the `exec` line of the launch file its pane would run, which it removes. */
function agentLine(command: string[] = []): string | undefined {
  const file = String(command[command.indexOf("/bin/sh") + 1]);
  const line = readFileSync(file, "utf8").trimEnd().split("\n").at(-1);
  rmSync(file);
  return line;
}

test("fresh Claude starts launch the provider with quota and a phone keeps its prompt", async () => {
  const windows = (percent: number) => [{ label: "wk", percent }];
  const usage = spyOn(quota, "readQuota").mockResolvedValue([
    { agent: "claude", windows: windows(100), source: "claude-usage" },
    { agent: "codex", windows: windows(10), source: "codex-daemon" },
    { agent: "muse", windows: windows(10), source: "muse-usage" },
  ]);
  const which = spyOn(Bun, "which").mockReturnValue("/usr/bin/codex");
  const pane = spyOn(tmux, "start").mockReturnValue(true);
  const remote = spyOn(Bun, "spawn").mockImplementation((() => ({
    stderr: new Response("").body,
    exited: Promise.resolve(0),
  })) as unknown as typeof Bun.spawn);
  try {
    const settings = { ...defaults, remoteControl: false, zoxide: false };
    const cwd = process.cwd();
    expect(await createSession("claude", cwd, settings)).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^codex-/),
    });
    expect(await startFromPhone("claude", cwd, "continue this task", settings)).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^codex-/),
    });
    expect(pane.mock.calls.at(-1)?.slice(1, 4)).toEqual([
      cwd,
      [...settings.agents.codex, "--", "continue this task"],
      `codex · ${cwd}`,
    ]);
    expect(remote.mock.calls).toHaveLength(1);
    expect(remote.mock.calls[0]?.[0]).toEqual(["codex", "remote-control", "start"]);

    usage.mockResolvedValue([
      { agent: "claude", windows: windows(100), source: "claude-usage" },
      { agent: "codex", windows: windows(100), source: "codex-daemon" },
      { agent: "muse", windows: windows(10), source: "muse-usage" },
    ]);
    expect(await startFromPhone("claude", cwd, "continue this task", settings)).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^muse-/),
    });
    expect(pane).toHaveBeenCalledTimes(3);
  } finally {
    remote.mockRestore();
    pane.mockRestore();
    which.mockRestore();
    usage.mockRestore();
  }
});

test("a failed fallback preflight tries Muse, while an ambiguous tmux error keeps a single launch", async () => {
  const usage = spyOn(quota, "readQuota").mockResolvedValue([
    { agent: "claude", windows: [{ label: "wk", percent: 100 }], source: "claude-usage" },
    { agent: "codex", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
    { agent: "muse", windows: [{ label: "wk", percent: 10 }], source: "muse-usage" },
  ]);
  const which = spyOn(Bun, "which").mockReturnValue("/usr/bin/codex");
  const pane = spyOn(tmux, "start").mockReturnValue(true);
  const remote = spyOn(Bun, "spawn").mockImplementation(() => {
    throw new Error("could not launch Codex Remote Control");
  });
  try {
    const settings = { ...defaults, remoteControl: true, zoxide: false };
    const cwd = process.cwd();
    expect(await createSession("claude", cwd, settings)).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^muse-/),
    });
    expect(pane.mock.calls.map((call) => call[3])).toEqual([`muse · ${cwd}`]);

    pane.mockClear().mockReturnValue(false);
    expect(await createSession("claude", cwd, { ...settings, remoteControl: false })).toHaveProperty("kind", "notice");
    expect(pane.mock.calls.map((call) => call[3])).toEqual([`codex · ${cwd}`]);
  } finally {
    remote.mockRestore();
    pane.mockRestore();
    which.mockRestore();
    usage.mockRestore();
  }
});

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
    // A private run can outlive the shared service's successful archive.
    const child = { ...session, pid: process.pid, parentSessionId: "parent" };
    expect(await closeSession(child)).toContain("still running");
    expect(await closeSession({ ...child, processStart: -1 })).toBe(true);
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

test("starts and session actions cross the transport with their original arguments", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-device-"));
  const transport = join(root, "transport.ts");
  const calls = join(root, "calls");
  const broken = join(root, "broken");
  const config = join(root, "kiln");
  const server = `kiln-device-${process.pid}`;
  const previous = Bun.env.KILN_TMUX_SERVER;
  Bun.env.KILN_TMUX_SERVER = server;
  try {
    mkdirSync(config);
    writeFileSync(
      transport,
      `import { appendFileSync, existsSync } from "node:fs";
const args = Bun.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (existsSync(${JSON.stringify(broken)})) {
  console.error("device offline");
  process.exit(9);
}
if (args[3] === "start" || args[3] === "resume") console.log(JSON.stringify({ terminal: "pi-child" }));
if (args[3] === "msg") console.log(JSON.stringify({ name: "pi:child" }));
if (args[0] === "--tty" && args[4] === "attach") await Bun.sleep(30_000);
`,
    );
    const remote = {
      name: "compute",
      device: "my-device",
      paths: [root],
      remoteRoot: "/root/cloud work",
      transport: [process.execPath, transport],
    };
    const settings = { ...defaults, remotes: [remote] };
    writeFileSync(
      join(config, "config.toml"),
      `[[remotes]]
name = "${remote.name}"
device = "${remote.device}"
paths = ${JSON.stringify(remote.paths)}
remote_root = "${remote.remoteRoot}"
transport = ${JSON.stringify(remote.transport)}
`,
    );
    const cwd = join(root, "repo's checkout");
    const prompt = "--read 'my notes'\nthen answer";
    const startArgs = ["start", "pi", "--dir=/root/cloud work/repo's checkout", "--json"];
    const row: Session = {
      agent: "pi",
      place: { kind: "remote" },
      cwd,
      startedAt: 1,
      remote: { device: remote, name: "pi:older", repository: "/root/cloud work/repo's checkout" },
    };
    const logged = () =>
      readFileSync(calls, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
    const command = (...args: string[]) => [remote.device, "--", "kiln", ...args];
    const attachCommand = (...args: string[]) => ["--tty", ...command("attach", ...args)];
    const waitFor = async (args: string[]) => {
      for (let i = 0; i < 100; i++) {
        if (logged().some((entry) => JSON.stringify(entry) === JSON.stringify(args))) return;
        await Bun.sleep(20);
      }
      expect(logged()).toContainEqual(args);
    };
    expect(await createSession("pi", cwd, settings)).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^remote-/),
    });
    await waitFor(attachCommand("--pane", "pi-child"));
    expect(await startFromPhone("pi", cwd, prompt, settings, "team")).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^remote-/),
    });
    expect(await openSession(row, settings)).toMatchObject({ kind: "attach", name: expect.stringMatching(/^remote-/) });
    await waitFor(attachCommand("pi:older"));
    expect(await closeSession(row)).toBe(true);
    expect(await resumeStopped({ ...row, lifecycle: "stopped" }, settings, prompt)).toMatchObject({
      name: expect.stringMatching(/^remote-/),
    });
    const spawn = () =>
      Bun.spawn([kiln, "msg", "spawn", "pi", "--dir", cwd, "--as", "@tester", "--json", "--", prompt], {
        env: { ...Bun.env, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root },
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
    const child = spawn();
    expect(await child.exited).toBe(0);
    expect(await child.stdout.json()).toEqual({ name: "compute/pi:child", directory: cwd, parent: "@tester" });
    expect(logged()).toEqual([
      command(...startArgs),
      attachCommand("--pane", "pi-child"),
      command(...startArgs, "--account=team", `--prompt=${prompt}`, "--phone"),
      attachCommand("pi:older"),
      command("close", "pi:older"),
      command("resume", "--json", `--prompt=${prompt}`, "--", "pi:older"),
      command("msg", "spawn", "pi", "--json", "--dir=/root/cloud work/repo's checkout", "--as=@tester", "--", prompt),
    ]);
    writeFileSync(broken, "");
    expect(existsSync(cwd)).toBe(false);
    expect(await createSession("pi", cwd, settings)).toEqual({ kind: "notice", text: "compute: device offline" });
    const failed = spawn();
    expect(await failed.exited).toBe(2);
    expect(await failed.stderr.text()).toContain("compute: device offline");
    expect(await failed.stdout.text()).toBe("");
  } finally {
    killServer(server);
    if (previous === undefined) delete Bun.env.KILN_TMUX_SERVER;
    else Bun.env.KILN_TMUX_SERVER = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a new session balances to the ready device with the most memory and stays local otherwise", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-balance-"));
  const transport = join(root, "transport.ts");
  const calls = join(root, "calls");
  const repo = join(root, "repo");
  const plain = join(root, "plain");
  const which = spyOn(Bun, "which").mockReturnValue("/usr/bin/pi");
  const pane = spyOn(tmux, "start").mockReturnValue(true);
  const usage = spyOn(quota, "readQuota").mockResolvedValue([]);
  try {
    mkdirSync(repo);
    mkdirSync(plain);
    writeFileSync(calls, "");
    writeFileSync(
      transport,
      `import { appendFileSync } from "node:fs";
const args = Bun.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const [device, , , command] = args;
if (command === "room") {
  if (device === "broken") {
    console.error("device offline");
    process.exit(1);
  }
  const available = device === "far" ? 8000000000000000 : device === "near" ? 4000000000000000 : 9000000000000000;
  console.log(JSON.stringify({ available, ready: device !== "unready" }));
}
if (command === "start")
  console.log(JSON.stringify(device === "refusing" ? { refused: "pi is not on PATH" } : { terminal: "pi-" + device }));
`,
    );
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "a@b");
    git("config", "user.name", "a");
    writeFileSync(join(repo, "file.txt"), "one\n");
    git("add", "file.txt");
    git("commit", "-q", "-m", "one");
    const head = git("rev-parse", "HEAD");
    const balance = (name: string): Remote => ({
      name,
      device: name,
      paths: [],
      remoteRoot: "",
      transport: [process.execPath, transport],
      balance: true,
    });
    const settings = (...remotes: Remote[]) => ({ ...defaults, remoteControl: false, zoxide: false, remotes });
    const logged = () =>
      readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);

    writeFileSync(calls, "");
    expect(await startFromPhone("pi", repo, "go", settings(balance("near"), balance("far")))).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^remote-/),
    });
    const entries = logged();
    const rooms = entries.filter((args) => args[3] === "room");
    expect(rooms).toHaveLength(2);
    for (const args of rooms)
      expect(args).toEqual([expect.any(String), "--", "kiln", "room", "--json", `--dir=${repo}`, "--branch=main"]);
    expect(entries.filter((args) => args[3] === "start")).toEqual([
      [
        "far",
        "--",
        "kiln",
        "start",
        "pi",
        `--dir=${repo}`,
        "--json",
        "--prompt=go",
        "--phone",
        "--branch=main",
        `--at=${head}`,
      ],
    ]);

    writeFileSync(calls, "");
    expect(await startFromPhone("pi", repo, "go", settings(balance("refusing")))).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^pi-/),
    });
    expect(logged().map((args) => args[3])).toEqual(["room", "start"]);

    writeFileSync(calls, "");
    const pins = [{ dir: root, agent: "pi" as const, account: "default" }];
    expect(await startFromPhone("pi", repo, "go", { ...settings(balance("far")), pins })).toMatchObject({
      kind: "notice",
      text: expect.stringContaining("is pinned to it"),
    });
    expect(logged()).toEqual([]);

    writeFileSync(calls, "");
    expect(await startFromPhone("pi", plain, "go", settings(balance("far")))).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^pi-/),
    });
    expect(logged()).toEqual([]);

    writeFileSync(join(repo, "dirty.txt"), "uncommitted\n");
    writeFileSync(calls, "");
    expect(await startFromPhone("pi", repo, "go", settings(balance("far")))).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^pi-/),
    });
    expect(logged()).toEqual([]);
    rmSync(join(repo, "dirty.txt"));

    writeFileSync(calls, "");
    expect(await startFromPhone("pi", repo, "go", settings(balance("unready")))).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^pi-/),
    });
    expect(logged().map((args) => args[3])).toEqual(["room"]);

    writeFileSync(calls, "");
    expect(await startFromPhone("pi", repo, "go", settings(balance("broken")))).toMatchObject({
      kind: "attach",
      name: expect.stringMatching(/^pi-/),
    });
    expect(logged().map((args) => args[3])).toEqual(["room"]);
  } finally {
    usage.mockRestore();
    pane.mockRestore();
    which.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

/** A clean checkout, and remotes whose transport logs each call and answers a start as its name says. */
async function withPickedComputer(
  run: (fixture: {
    root: string;
    repo: string;
    checkout: string[];
    remote: (name: string, extra?: Partial<Remote>) => Remote;
    calls: () => string[][];
    pane: ReturnType<typeof spyOn<typeof tmux, "start">>;
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "kiln-pick-pc-"));
  const transport = join(root, "transport.ts");
  const log = join(root, "calls");
  const repo = join(root, "repo");
  const which = spyOn(Bun, "which").mockReturnValue("/usr/bin/pi");
  const pane = spyOn(tmux, "start").mockReturnValue(true);
  const usage = spyOn(quota, "readQuota").mockResolvedValue([]);
  try {
    mkdirSync(repo);
    writeFileSync(
      transport,
      `import { appendFileSync } from "node:fs";
const [device, , , ...args] = Bun.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify([device, ...args]) + "\\n");
if (device === "gone") {
  console.error("device offline");
  process.exit(9);
}
if (args[0] === "room") {
  console.log(JSON.stringify(
    device === "old" ? { available: 1, ready: false } : { available: 1, directory: device !== "nodir", ready: false },
  ));
} else {
  const branched = args.some((arg) => arg.startsWith("--branch="));
  console.log(JSON.stringify(
    device === "refusing"
      ? { refused: "not here" }
      : device === "busy" && branched
        ? { refused: "on other work", checkout: true }
        : { terminal: "pi-" + device },
  ));
}
`,
    );
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "-q", "-b", "main");
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "one");
    await run({
      root,
      repo,
      checkout: ["--branch=main", `--at=${git("rev-parse", "HEAD")}`],
      remote: (name, extra = {}) => ({
        name,
        device: name,
        paths: [],
        remoteRoot: "",
        transport: [process.execPath, transport],
        balance: true,
        ...extra,
      }),
      calls: () => {
        const lines = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
        rmSync(log, { force: true });
        return lines.map((line) => JSON.parse(line) as string[]);
      },
      pane,
    });
  } finally {
    usage.mockRestore();
    pane.mockRestore();
    which.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
}

const picking = (...remotes: Remote[]) => ({ ...defaults, remoteControl: false, zoxide: false, remotes });

test("choosing a computer starts there, and this computer starts here despite remotes", () =>
  withPickedComputer(async ({ repo, checkout, remote, calls, pane }) => {
    const remotes = picking(remote("near"), remote("far"));
    expect(await startFromPhone("pi", repo, "go", remotes, undefined, "far")).toMatchObject({ kind: "attach" });
    expect(calls()).toEqual([["far", "start", "pi", `--dir=${repo}`, "--json", "--prompt=go", "--phone", ...checkout]]);
    expect(pane).not.toHaveBeenCalled();

    const mapped = picking(remote("mapped", { paths: [repo], remoteRoot: "/srv/remote" }));
    expect(await createSession("pi", repo, mapped, localComputerName())).toMatchObject({ kind: "attach" });
    expect(calls()).toEqual([]);
    expect(pane).toHaveBeenCalledTimes(1);
  }));

test("a chosen remote that cannot start is a notice, and nothing starts here", () =>
  withPickedComputer(async ({ root, repo, checkout, remote, calls, pane }) => {
    const start = (name: string, cwd = repo) => createSession("pi", cwd, picking(remote(name)), name);
    expect(await start("gone")).toEqual({ kind: "notice", text: "gone: device offline" });
    expect(calls()).toHaveLength(1);
    expect(await start("refusing")).toEqual({ kind: "notice", text: "refusing: not here" });
    // It may have launched the agent before it refused, so it is asked once.
    expect(calls()).toHaveLength(1);
    const unmapped = picking(remote("mapped", { paths: [repo], remoteRoot: "/srv/remote", balance: false }));
    expect(await createSession("pi", root, unmapped, "mapped")).toEqual({
      kind: "notice",
      text: `mapped has no copy of ${root}`,
    });
    expect(await createSession("pi", repo, unmapped, "nowhere")).toEqual({
      kind: "notice",
      text: "unknown computer nowhere",
    });
    expect(calls()).toEqual([]);
    expect(pane).not.toHaveBeenCalled();

    // Its checkout is on other work, so it starts from that rather than not at all.
    expect(await start("busy")).toMatchObject({ kind: "attach" });
    expect(calls()).toEqual([
      ["busy", "start", "pi", `--dir=${repo}`, "--json", ...checkout],
      ["busy", "start", "pi", `--dir=${repo}`, "--json"],
    ]);
  }));

test("a chosen remote uses its mapped directory and the named account, not a pin here", () =>
  withPickedComputer(async ({ root, repo, remote, calls }) => {
    const settings = {
      ...picking(remote("compute", { paths: [root], remoteRoot: "/remote root", balance: false })),
      pins: [{ dir: root, agent: "pi" as const, account: "default" }],
    };
    expect(await startFromPhone("pi", repo, "go", settings, "team", "compute")).toMatchObject({ kind: "attach" });
    expect(calls()).toEqual([
      ["compute", "start", "pi", "--dir=/remote root/repo", "--json", "--account=team", "--prompt=go", "--phone"],
    ]);
  }));

test("a preferred remote starts new sessions there with a dirty checkout or a non-git directory", () =>
  withPickedComputer(async ({ root, repo, checkout, remote, calls, pane }) => {
    const settings = picking(remote("first", { balance: "prefer" }));
    expect(await startFromPhone("pi", repo, "go", settings)).toMatchObject({ kind: "attach" });
    expect(calls()).toEqual([
      ["first", "room", "--json", `--dir=${repo}`],
      ["first", "start", "pi", `--dir=${repo}`, "--json", "--prompt=go", "--phone", ...checkout],
    ]);

    writeFileSync(join(repo, "dirty.txt"), "uncommitted\n");
    expect(await startFromPhone("pi", repo, "go", settings)).toMatchObject({ kind: "attach" });
    expect(calls()).toEqual([
      ["first", "room", "--json", `--dir=${repo}`],
      ["first", "start", "pi", `--dir=${repo}`, "--json", "--prompt=go", "--phone"],
    ]);

    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(await startFromPhone("pi", plain, "go", settings)).toMatchObject({ kind: "attach" });
    expect(calls()).toEqual([
      ["first", "room", "--json", `--dir=${plain}`],
      ["first", "start", "pi", `--dir=${plain}`, "--json", "--prompt=go", "--phone"],
    ]);
    expect(pane).not.toHaveBeenCalled();
  }));

test("an unreachable preferred remote or one without the directory starts here", () =>
  withPickedComputer(async ({ repo, remote, calls, pane }) => {
    for (const [name, expectedPane] of [
      ["gone", 1],
      ["nodir", 2],
      ["old", 3],
    ] as const) {
      const settings = picking(remote(name, { balance: "prefer" }));
      expect(await startFromPhone("pi", repo, "go", settings)).toMatchObject({
        kind: "attach",
        name: expect.stringMatching(/^pi-/),
      });
      expect(calls()).toEqual([[name, "room", "--json", `--dir=${repo}`]]);
      expect(pane).toHaveBeenCalledTimes(expectedPane);
    }
  }));

test("a pin still starts here when a remote is preferred", () =>
  withPickedComputer(async ({ root, repo, remote, calls, pane }) => {
    const settings = {
      ...picking(remote("first", { balance: "prefer" })),
      pins: [{ dir: root, agent: "pi" as const, account: "default" }],
    };
    expect(await startFromPhone("pi", repo, "go", settings)).toMatchObject({
      kind: "notice",
      text: expect.stringContaining("is pinned to it"),
    });
    expect(calls()).toEqual([]);
    expect(pane).not.toHaveBeenCalled();
  }));

test("a preferred remote that refuses is a notice and does not start here", () =>
  withPickedComputer(async ({ repo, checkout, remote, calls, pane }) => {
    const settings = picking(remote("refusing", { balance: "prefer" }));
    expect(await startFromPhone("pi", repo, "go", settings)).toEqual({
      kind: "notice",
      text: "refusing: not here",
    });
    expect(calls()).toEqual([
      ["refusing", "room", "--json", `--dir=${repo}`],
      ["refusing", "start", "pi", `--dir=${repo}`, "--json", "--prompt=go", "--phone", ...checkout],
    ]);
    expect(pane).not.toHaveBeenCalled();
  }));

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
