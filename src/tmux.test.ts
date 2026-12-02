import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { panes, sessionsHidden, tmuxSocket, zombieStatus } from "./tmux";
import { killServer } from "./tmux-server";

const host = "pid:[4026531836]";

test("a process in a namespace of its own cannot see the sessions, and says so", async () => {
  expect(await sessionsHidden("pid:[4026533802]", "/nonexistent/kiln")).toContain("process namespace of its own");
});

test("a refused tmux socket is reported, and a missing or listening one is a kiln it can reach", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-tmux-"));
  const server = createServer();
  try {
    expect(await sessionsHidden(host, join(root, "missing"))).toBeUndefined();
    const socket = join(root, "open", "kiln");
    mkdirSync(join(root, "open"));
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    expect(await sessionsHidden(host, socket)).toBeUndefined();
    chmodSync(join(root, "open"), 0);
    expect(await sessionsHidden(host, socket)).toBe(
      `cannot reach kiln's tmux server at ${socket}: permission denied (EACCES, sandboxed?)`,
    );
  } finally {
    chmodSync(join(root, "open"), 0o700);
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a session started from inside another tmux pane keeps its own exit options, not the caller's", () => {
  // An agent in kiln's tmux spawning a child runs with $TMUX_PANE set to its own pane, which tmux would otherwise
  // take as the target of every command after new-session, so the child lost its exit hook and its exit status.
  const server = `kiln-start-${process.pid}`;
  const show = (...args: string[]) =>
    Bun.spawnSync(["tmux", "-L", server, ...args], { stdout: "pipe", stderr: "pipe" })
      .stdout.toString()
      .trim();
  const startFrom = (pane: string, ...args: string[]) =>
    Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { start } from ${JSON.stringify(join(import.meta.dir, "tmux"))};
        const [name, keep, hook] = process.argv.slice(-3);
        process.exit(start(name, "/", ["sleep", "60"], name, keep === "keep", hook || undefined) ? 0 : 1);`,
        ...args,
      ],
      {
        env: {
          ...Bun.env,
          KILN_TMUX_SERVER: server,
          TMUX: `${tmuxSocket(server)},1,0`,
          TMUX_PANE: pane,
        },
      },
    ).exitCode;
  try {
    expect(startFrom("", "caller", "", "")).toBe(0);
    const caller = show("display-message", "-p", "-t", "=caller:", "#{pane_id}");
    expect(startFrom(caller, "child", "", 'run-shell -b "true"')).toBe(0);
    expect(startFrom(caller, "kept", "keep", "")).toBe(0);
    expect(show("show-hooks", "-w", "-t", "=child:", "pane-died")).toBe("pane-died[0] run-shell -b true");
    for (const name of ["child", "kept"])
      expect(show("show-options", "-w", "-t", `=${name}:`, "remain-on-exit")).toBe("remain-on-exit on");
    expect(show("show-hooks", "-w", "-t", "=caller:", "pane-died")).toBe("");
    expect(show("show-options", "-w", "-t", "=caller:", "remain-on-exit")).toBe("");
  } finally {
    killServer(server);
  }
});

test("an exited process its parent has not reaped yet has its status read from the kernel", async () => {
  // The shell starts each child in the background, prints its pid and becomes `sleep`, which never reaps it. A child
  // waits for that exec before it exits: the shell reaps a child that exits earlier, and its status is then gone.
  const untilSleep = 'until [ "$(cat /proc/$PPID/comm)" = sleep ]; do kill -0 $PPID 2>/dev/null || exit 1; done';
  const parent = Bun.spawn(
    ["sh", "-c", `sh -c '${untilSleep}; exit 7' & echo $!; sh -c '${untilSleep}; kill -9 $$' & echo $!; exec sleep 5`],
    { stdout: "pipe" },
  );
  try {
    const reader = parent.stdout.getReader();
    let text = "";
    while (text.split("\n").length < 3) text += new TextDecoder().decode((await reader.read()).value);
    const [exited, killed] = text.trim().split("\n").map(Number);
    let statuses: (number | undefined)[] = [];
    for (const deadline = Date.now() + 2_000; Date.now() < deadline; await Bun.sleep(10)) {
      statuses = [zombieStatus(exited), zombieStatus(killed)];
      if (statuses.every((status) => status !== undefined)) break;
    }
    expect(statuses).toEqual([7, 137]);
    expect(zombieStatus(parent.pid)).toBeUndefined();
  } finally {
    parent.kill();
    await parent.exited;
  }
});

test("a server that does not answer leaves the panes unknown, and no server has none", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-tmux-"));
  const saved = { dir: Bun.env.TMUX_TMPDIR, server: Bun.env.KILN_TMUX_SERVER };
  Bun.env.TMUX_TMPDIR = root;
  Bun.env.KILN_TMUX_SERVER = "silent";
  const server = createServer();
  try {
    expect(await panes()).toEqual([]);
    mkdirSync(join(root, `tmux-${process.getuid?.()}`), { mode: 0o700 });
    // A socket that takes the connection and never replies, as a server too loaded to answer in time does.
    await new Promise<void>((resolve) => server.listen(tmuxSocket(), resolve));
    expect(await panes()).toBeUndefined();
  } finally {
    server.close();
    for (const [key, value] of [
      ["TMUX_TMPDIR", saved.dir],
      ["KILN_TMUX_SERVER", saved.server],
    ] as const) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);

test("a start tmux refuses says which tmux call failed and why", () => {
  const server = `kiln-fail-${process.pid}`;
  const run = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { start, tmuxFailure } from ${JSON.stringify(join(import.meta.dir, "tmux"))};
      start("twice", "/", ["sleep", "60"], "t");
      process.stdout.write(start("twice", "/", ["sleep", "60"], "t") ? "started" : tmuxFailure());`,
    ],
    { env: { ...Bun.env, KILN_TMUX_SERVER: server, TMUX: "", TMUX_PANE: "" }, stdout: "pipe" },
  );
  try {
    expect(run.stdout.toString()).toBe("tmux new-session exited 1: duplicate session: twice");
  } finally {
    killServer(server);
  }
});
