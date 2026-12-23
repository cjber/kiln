import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import configText from "../tmux.conf" with { type: "text" };

import { withoutFaint } from "./prompt";
import type { Settings } from "./settings";

/** This kiln's own executable: tmux's status bar calls it for `kiln status`, and messages name it for replies. */
export const kiln = import.meta.dir.startsWith("/$bunfs/")
  ? process.execPath
  : join(import.meta.dir, "..", "bin", "kiln");
/** The tmux server kiln runs its sessions on, read on each call, so a test can point kiln at a server of its own. */
export const tmuxServer = () => process.env.KILN_TMUX_SERVER || "kiln";
const tmux = () => ["tmux", "-L", tmuxServer()];
/** The socket of the tmux server `-L name`, where tmux puts it: `$TMUX_TMPDIR/tmux-<uid>/`, `/tmp` when unset. */
export const tmuxSocket = (name = tmuxServer()) =>
  join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid?.()}`, name);

/** The kernel's own process namespace, `PROC_PID_INIT_INO`; a sandboxed process or a WSL distribution is in another. */
const hostPidNamespace = "pid:[4026531836]";

function pidNamespace(): string | undefined {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    // Outside Linux there is no namespace to be isolated in.
    return undefined;
  }
}

/**
 * Whether this process is in a WSL distribution rather than a sandbox: WSL gives each one a process namespace of its
 * own, with systemd or WSL's `init(<name>)` first, and its sessions live in there too. `NSpid` lists one id per
 * namespace below the one `/proc` shows, so a second id means that first process is outside a sandbox.
 */
export function inWslSystem(
  kernel = procText("/proc/sys/kernel/osrelease"),
  init = procText("/proc/1/comm"),
  status = procText("/proc/self/status"),
): boolean {
  return /microsoft/i.test(kernel) && /^(systemd\n?$|init\()/.test(init) && /^NSpid:\s+\d+$/m.test(status);
}

function procText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * Why connecting to a tmux server's socket fails, as an errno code, or undefined when a server takes the connection or
 * neither takes nor refuses it within a second, as a server with a full listen backlog can.
 */
function connectError(socket: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const connection = createConnection(socket);
    const settle = (code: string | undefined) => {
      clearTimeout(timeout);
      connection.destroy();
      resolve(code);
    };
    const timeout = setTimeout(() => settle(undefined), 1_000);
    connection.once("connect", () => settle(undefined));
    connection.once("error", (error: NodeJS.ErrnoException) => settle(error.code ?? "unknown"));
  });
}

/**
 * Why this process cannot see the sessions kiln runs, or undefined when it can. A sandbox can put a command in a process
 * namespace of its own, where no session's process is visible, and can refuse it kiln's tmux socket; either way
 * discovery would find nothing and report each session as gone.
 */
export async function sessionsHidden(
  namespace = pidNamespace(),
  socket = tmuxSocket(),
  wsl = inWslSystem(),
): Promise<string | undefined> {
  if (namespace !== undefined && namespace !== hostPidNamespace && !wsl)
    return "kiln runs in a process namespace of its own (sandboxed?), so it cannot see the sessions running outside it";
  const code = await connectError(socket);
  // No socket, or none listening, is a kiln with no sessions; a refusal is a kiln this process may not reach.
  if (code === "EACCES" || code === "EPERM")
    return `cannot reach kiln's tmux server at ${socket}: permission denied (${code}, sandboxed?)`;
  return undefined;
}
let config: string | undefined;

/** tmux reads a real file, including when the configuration is embedded in a standalone executable. */
function configPath(): string {
  if (!config) {
    const directory = mkdtempSync(join(tmpdir(), "kiln-"));
    config = join(directory, "tmux.conf");
    writeFileSync(config, configText, { mode: 0o600 });
    process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  }
  return config;
}

/**
 * A line of a tmux format whose fields are separated by spaces, split at the first. tmux prints a tab as `_` (3.4) or
 * `\t` (3.8) to a client without a UTF-8 locale, such as a hook run by a server started without one, so formats
 * separate their fields with spaces and put a session name, which can hold spaces, last.
 */
function byFirstSpace(line: string): [string, string] {
  const space = line.indexOf(" ");
  return space < 0 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
}

let failure = "";

/** Run tmux; a failing call leaves its subcommand, exit code and stderr for `tmuxFailure` to name. */
function ran(args: string[], env?: Record<string, string | undefined>, wrapper: string[] = []): boolean {
  const done = Bun.spawnSync([...wrapper, ...tmux(), ...args], { stdout: "pipe", stderr: "pipe", env });
  if (done.exitCode === 0) return true;
  const said = (done.stderr?.toString() ?? "").trim().split("\n")[0]?.slice(0, 200);
  failure = `tmux ${args.find((arg) => /^[a-z]+(-[a-z]+)+$/.test(arg)) ?? "call"} exited ${done.exitCode}${said ? `: ${said}` : ""}`;
  return false;
}

/** Why the last tmux call that failed did, for an error whose `start` gave only false. */
export function tmuxFailure(): string {
  return failure || "tmux gave no reason";
}

function run(...args: string[]): boolean {
  return ran(args);
}

/**
 * Run a tmux call whose commands after `new-session` act on that new session. tmux takes the target of a command that
 * names none from `$TMUX_PANE` before the session the call just made, so a call from inside a tmux pane, as a spawn
 * from an agent in kiln's tmux is, would set the new session's options and hooks on the caller's own window instead.
 */
function runNew(...args: string[]): boolean {
  const { TMUX: _client, TMUX_PANE: _pane, ...env } = process.env;
  return ran(args, env, serverScope());
}

/**
 * What to run the call that starts kiln's tmux server under. The server otherwise joins the systemd scope of the
 * terminal window it was first started from, and systemd stops it, with every session, when that scope is stopped.
 * Empty when the server already runs, and where there is no systemd user manager to ask for a scope.
 */
function serverScope(): string[] {
  if (process.platform !== "linux" || !Bun.which("systemd-run")) return [];
  const quiet = { stdout: "ignore", stderr: "ignore" } as const;
  if (Bun.spawnSync([...tmux(), "list-sessions"], quiet).exitCode === 0) return [];
  const scope = ["systemd-run", "--user", "--scope", "--quiet", "--collect", "--slice-inherit", "--"];
  return Bun.spawnSync([...scope, "true"], quiet).exitCode === 0 ? scope : [];
}

/** One shell word, quoted so a prompt or a path cannot split into another command. */
function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

export function shellCommand(argv: readonly string[]): string {
  return argv.map(quote).join(" ");
}

/** Where a server's launch files wait for the panes that run them: beside its socket, which caller and server both reach. */
export const launchDir = (name = tmuxServer()) => `${tmuxSocket(name)}.launch`;

/**
 * Start a pane command that runs `argv`. A tmux client sends its whole command line to the server as one message of at
 * most 16 KiB and refuses a longer one as "command too long", while a pane's command has no such bound: a prompt, or a
 * Codex child spawned in a main checkout, granted every linked worktree. So `started` gives tmux only the path of a
 * launch file, which removes itself and execs the command. A pane killed before its shell reads the file leaves it in
 * the launch directory, where only a `killServer` or the system's own temporary-file cleanup removes it.
 */
function launched(
  argv: readonly string[],
  started: (command: string[]) => boolean,
  privateEnv: Record<string, string> = {},
): boolean {
  const dir = launchDir();
  const file = join(dir, `${crypto.randomUUID()}.sh`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const exports = Object.entries(privateEnv)
        .map(([key, value]) => `export ${key}=${quote(value)}\n`)
        .join("");
      writeFileSync(file, `rm -f -- ${quote(file)}\n${exports}exec ${shellCommand(argv)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
    } catch (error) {
      // A write that ran out of space can leave part of the file.
      rmSync(file, { force: true });
      throw error;
    }
  } catch (error) {
    failure = `could not write the launch file ${file}: ${error instanceof Error ? error.message : String(error)}`;
    return false;
  }
  if (started(["/bin/sh", file])) return true;
  rmSync(file, { force: true });
  return false;
}

/** `-e` options that set `env` for a pane command; on `new-session` they also stay in the session's environment. */
const environment = (env: Record<string, string>) =>
  Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);

/** The PID of a session's pane command, when tmux can say. */
export async function panePid(name: string): Promise<number | undefined> {
  const shown = Bun.spawnSync([...tmux(), "display-message", "-p", "-t", `=${name}:`, "#{pane_pid}"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (shown.exitCode !== 0) return undefined;
  const pid = Number(shown.stdout.toString().trim());
  return Number.isInteger(pid) && pid > 1 ? pid : undefined;
}

/** The pid of the tmux server that holds the session `name`, and tmux's id for its pane. */
export function paneIdentity(name: string): { server: number; paneId: string } | undefined {
  const shown = Bun.spawnSync([...tmux(), "display-message", "-p", "-t", `=${name}:`, "#{pid} #{pane_id}"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (shown.exitCode !== 0) return undefined;
  const [pid, paneId = ""] = shown.stdout.toString().trim().split(" ");
  const server = Number(pid);
  return Number.isInteger(server) && server > 1 && paneId ? { server, paneId } : undefined;
}

/**
 * Every pane on kiln's server, dead ones included. Undefined when the server is there but did not answer, as a loaded
 * machine can keep it past the timeout: that says nothing about which sessions are in a pane, unlike no server at all.
 * `server` is the pid of the tmux server itself and `id` tmux's id for the pane, which a respawn keeps.
 */
export async function panes(): Promise<{ name: string; pid: number; server: number; id: string }[] | undefined> {
  const format = "#{pid} #{pane_id} #{pane_pid} #{session_name}";
  const process = Bun.spawn([...tmux(), "list-panes", "-a", "-F", format], { stdout: "pipe", stderr: "ignore" });
  const timeout = setTimeout(() => process.kill(), 2_000);
  const [source, code] = await Promise.all([new Response(process.stdout).text(), process.exited]);
  clearTimeout(timeout);
  if (code) {
    // Only no socket, or none listening, is no server; any other failure says nothing about its panes.
    const refused = await connectError(tmuxSocket());
    return refused === "ENOENT" || refused === "ECONNREFUSED" ? [] : undefined;
  }
  return source
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [server, afterServer] = byFirstSpace(line);
      const [id, afterId] = byFirstSpace(afterServer);
      const [pid, name] = byFirstSpace(afterId);
      return { name, pid: Number(pid), server: Number(server), id };
    });
}

/**
 * When the person last looked at each session, in milliseconds: the later of its last attach and the last key a
 * client attached to it sent. tmux keeps both to the second.
 */
export async function lastSeen(): Promise<Map<string, number>> {
  const read = async (args: string[]) => {
    try {
      const process = Bun.spawn([...tmux(), ...args], { stdout: "pipe", stderr: "ignore" });
      const timeout = setTimeout(() => process.kill(), 2_000);
      const [source, code] = await Promise.all([new Response(process.stdout).text(), process.exited]);
      clearTimeout(timeout);
      return code ? [] : source.split("\n").filter(Boolean);
    } catch {
      // Without tmux nothing has been looked at, and the sessions still list.
      return [];
    }
  };
  const lines = (
    await Promise.all([
      read(["list-sessions", "-F", "#{session_last_attached} #{session_name}"]),
      read(["list-clients", "-F", "#{client_activity} #{session_name}"]),
    ])
  ).flat();
  const seen = new Map<string, number>();
  for (const line of lines) {
    const [seconds, name] = byFirstSpace(line);
    const at = Number(seconds) * 1000;
    if (name && at > (seen.get(name) ?? 0)) seen.set(name, at);
  }
  return seen;
}

/**
 * Paste text into a session's pane as one bracketed paste, then press Enter, as if it were typed. A paste keeps
 * newlines from submitting early; the pause lets the agent's TUI take the paste before the key that sends it.
 */
export async function submitText(name: string, text: string): Promise<void> {
  const buffer = `kiln-${crypto.randomUUID()}`;
  const target = `=${name}:`;
  if (!run("set-buffer", "-b", buffer, "--", text) || !run("paste-buffer", "-p", "-d", "-b", buffer, "-t", target)) {
    run("delete-buffer", "-b", buffer);
    throw new Error(`could not type into ${name}`);
  }
  await sleep(300);
  if (!run("send-keys", "-t", target, "Enter")) throw new Error(`could not type into ${name}`);
}

/** What a session's pane shows now, wrapped lines joined, with the pane's width in columns. */
export function screen(name: string): { text: string; width: number } | undefined {
  const shown = Bun.spawnSync(
    [
      ...tmux(),
      "display-message",
      "-p",
      "-t",
      `=${name}:`,
      "#{pane_width}",
      ";",
      "capture-pane",
      "-p",
      "-J",
      "-t",
      `=${name}:`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (shown.exitCode !== 0) return undefined;
  const [width = "0", ...text] = shown.stdout.toString().split("\n");
  return { text: text.join("\n"), width: Number(width) };
}

/**
 * Press keys in a session's pane, then paste text if there is some, then press Enter: how a menu option is picked,
 * with what it asks for typed into it.
 */
export async function pick(name: string, keys: string[], text?: string): Promise<void> {
  const target = `=${name}:`;
  if (keys.length && !run("send-keys", "-t", target, ...keys)) throw new Error(`could not type into ${name}`);
  if (text) {
    const buffer = `kiln-${crypto.randomUUID()}`;
    await sleep(150);
    if (!run("set-buffer", "-b", buffer, "--", text) || !run("paste-buffer", "-p", "-d", "-b", buffer, "-t", target)) {
      run("delete-buffer", "-b", buffer);
      throw new Error(`could not type into ${name}`);
    }
  }
  await sleep(300);
  if (!run("send-keys", "-t", target, "Enter")) throw new Error(`could not type into ${name}`);
}

/** Press a key in a session's pane, as tmux names it (`Escape`, `Enter`, `C-c`). */
export function sendKey(name: string, key: string): boolean {
  return run("send-keys", "-t", `=${name}:`, key);
}

/** The rows a session's pane shows, unjoined so they line up with the cursor and without faint text, and the cursor's row. */
export function rowsAndCursor(name: string): { rows: string[]; cursorY: number } | undefined {
  const shown = Bun.spawnSync(
    [
      ...tmux(),
      "display-message",
      "-p",
      "-t",
      `=${name}:`,
      "#{cursor_y}",
      ";",
      "capture-pane",
      "-e",
      "-p",
      "-t",
      `=${name}:`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (shown.exitCode !== 0) return undefined;
  const [cursorY = "", ...rows] = shown.stdout.toString().split("\n");
  return { rows: rows.map(withoutFaint), cursorY: Number(cursorY) };
}

/** How many terminals have the session open; none when it has closed. */
export function attachedClients(name: string): number | undefined {
  if (!exists(name)) return undefined;
  const shown = Bun.spawnSync([...tmux(), "display-message", "-p", "-t", `=${name}:`, "#{session_attached}"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return shown.exitCode === 0 ? Number(shown.stdout.toString().trim()) : undefined;
}

export function exists(name: string): boolean {
  // `=` matches the name exactly rather than as a prefix.
  return run("has-session", "-t", `=${name}`);
}

/**
 * Start a detached session. With `keep`, its pane stays after the command exits, so `survives` can read why an agent
 * quit at launch; the option is set in the same tmux call that creates the session, before the command can exit.
 * `onExit` is a tmux hook command run from the kept pane after it dies, which is how a spawned child reports itself.
 * `env` is set over what kiln's tmux server has; without `onExit` it stays in the session's environment for later respawns.
 * `privateEnv` goes only into the mode-0600 launch file and the agent process, never to tmux as arguments.
 * `onClose` is a tmux hook command run when a pane of the server exits without `onExit`, as when a person quits the
 * agent. It is a global hook: tmux before 3.8 runs no window or session `pane-exited` hook for a pane that closes, and
 * none at all for the pane of the server's last session.
 */
export function start(
  name: string,
  cwd: string,
  argv: string[],
  title: string,
  keep = false,
  onExit?: string,
  env: Record<string, string> = {},
  onClose?: string,
  { privateEnv, accountPinned }: { privateEnv?: Record<string, string>; accountPinned?: boolean } = {},
): boolean {
  const pin = accountPinned ? [";", "set-option", "-p", "@kiln_account_pinned", "1"] : [];
  const generation = crypto.randomUUID();
  // Commands after `new-session` in one call act on the new session; `=name` does not resolve it there yet.
  if (onExit) {
    // The hook has to exist before the command can exit, so start a placeholder, set it up, then replace the command.
    if (
      !runNew(
        "-f",
        configPath(),
        "new-session",
        "-d",
        "-s",
        name,
        "-c",
        cwd,
        "sleep",
        "60",
        ";",
        "set-option",
        "-w",
        "remain-on-exit",
        "on",
        ";",
        "set-option",
        "-p",
        "@kiln_generation",
        generation,
        ...pin,
        ";",
        "set-hook",
        "-w",
        "pane-died",
        onExit,
        ";",
        "set-option",
        "@kiln_title",
        title,
      )
    )
      return false;
    if (
      launched(
        argv,
        (command) => run("respawn-pane", "-k", "-t", `=${name}:`, "-c", cwd, ...environment(env), "--", ...command),
        privateEnv,
      )
    )
      return true;
    // The placeholder must not report an exit for an agent that never started.
    run("set-hook", "-u", "-w", "-t", `=${name}:`, "pane-died");
    kill(name);
    return false;
  }
  const kept = keep ? [";", "set-option", "-w", "remain-on-exit", "on"] : [];
  const closed = onClose ? [";", "set-hook", "-g", "pane-exited", onClose] : [];
  return launched(
    argv,
    (command) =>
      runNew(
        "-f",
        configPath(),
        "new-session",
        "-d",
        "-s",
        name,
        "-c",
        cwd,
        ...environment(env),
        ...command,
        ...kept,
        ...closed,
        ";",
        "set-option",
        "-p",
        "@kiln_generation",
        generation,
        ...pin,
        ";",
        "set-option",
        "@kiln_title",
        title,
      ),
    privateEnv,
  );
}

/**
 * Replace a live pane command in place, preserving its tmux session and scrollback. The pane's exit hook is dropped
 * with the command it was for, unless `onExit` gives the new command one.
 */
export function respawn(
  name: string,
  cwd: string,
  argv: string[],
  onExit?: string,
  env: Record<string, string> = {},
): boolean {
  return launched(argv, (command) =>
    run(
      "set-option",
      "-p",
      "-t",
      `=${name}:`,
      "@kiln_generation",
      crypto.randomUUID(),
      ";",
      "set-hook",
      ...(onExit ? [] : ["-u"]),
      "-w",
      "-t",
      `=${name}:`,
      "pane-died",
      ...(onExit ? [onExit] : []),
      ";",
      "set-option",
      "-w",
      "-t",
      `=${name}:`,
      "remain-on-exit",
      "on",
      ";",
      "respawn-pane",
      "-k",
      "-t",
      `=${name}:`,
      "-c",
      cwd,
      ...environment(env),
      "--",
      ...command,
    ),
  );
}

/** The pane a read saw: its id and the generation `start` or `respawn` gave it, which a respawn replaces. */
export type Pane = { pane: string; generation: string; accountPinned?: true };

/** How a kept pane of a session started with `start` ended: its exit status and the output still on screen. */
export type PaneExit = Pane & { status: number; output: string };

/**
 * Read a kept pane's exit, or say its command still runs or its session is gone. tmux marks a pane dead once its terminal
 * closes, which can come before the command exits, so a pane counts as ended only once tmux has its exit status. A dead
 * pane whose command runs on is `closed`. A command killed by a signal has the status a shell gives it, 128 plus the
 * signal number.
 *
 * A tmux built with libutempter, as Debian and Ubuntu ship it, runs a helper when a pane's terminal closes and resets
 * SIGCHLD to its default while it waits for it, so a command that exits meanwhile is never reaped and its status never
 * read. A dead pane without a status sends tmux the SIGCHLD it may have lost; tmux then reaps every exited child, and a
 * command that has exited, `exiting` until then, has its status on the next read. A command whose process cannot be
 * inspected is `unknown`.
 */
function readExit(name: string): PaneExit | Watched | "gone" {
  const target = `=${name}:`;
  const shown = Bun.spawnSync(
    [
      ...tmux(),
      "display-message",
      "-p",
      "-t",
      target,
      "#{pane_dead} #{pane_dead_status} #{pane_dead_signal} #{pane_id} #{@kiln_generation} #{pid} #{pane_pid} #{@kiln_account_pinned}",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (shown.exitCode !== 0) return "gone";
  const [dead, status = "", signal = "", pane = "", generation = "", server = "", command = "", pinned = ""] =
    shown.stdout.toString().trimEnd().split(" ");
  // tmux 3.8 exits 0 with empty formats for a session that is not there; every pane has an id.
  if (!pane) return "gone";
  const identity: Pane = { pane, generation, ...(pinned === "1" ? { accountPinned: true } : {}) };
  if (dead !== "1") return { waiting: "running", ...identity };
  if (!status && !signal) {
    try {
      if (Number(server) > 0) process.kill(Number(server), "SIGCHLD");
    } catch {
      // The server can exit after the read; the next read then finds the session gone.
    }
    // A command that exited keeps its status in the kernel until it is reaped, so it is read there rather than waiting
    // on tmux, which a loaded machine or a lost SIGCHLD can hold back for seconds or for good.
    const zombie = zombieStatus(Number(command));
    if (zombie !== undefined) return { status: zombie, output: paneOutput(target), ...identity };
    const exited = hasExited(Number(command));
    return { waiting: exited === undefined ? "unknown" : exited ? "exiting" : "closed", ...identity };
  }
  return { status: status ? Number(status) : 128 + signalNumber(signal), output: paneOutput(target), ...identity };
}

/** The last lines a pane printed, `target` naming it as tmux does. */
export function paneOutput(target: string): string {
  const captured = Bun.spawnSync([...tmux(), "capture-pane", "-p", "-J", "-S", "-", "-t", target], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return lastLines(captured.stdout.toString());
}

/**
 * The status of a process that has exited but is not yet reaped, in a shell's terms: its exit code, or 128 plus the
 * signal that killed it. Undefined while it runs or once it is gone. Linux keeps a zombie's wait status in field 52 of
 * `/proc/<pid>/stat` (proc(5), since Linux 3.5).
 */
export function zombieStatus(pid: number): number | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  // Fields after the parenthesised command name, which may contain spaces, start at field 3 (the state).
  const fields = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trimEnd()
    .split(" ");
  if (fields[0] !== "Z") return undefined;
  const wait = Number(fields[52 - 3]);
  if (!Number.isInteger(wait)) return undefined;
  const signal = wait & 0x7f;
  return signal === 0 ? (wait >> 8) & 0xff : 128 + signal;
}

/** Whether a process has exited, including one its parent has not reaped yet; undefined when its state cannot be read. */
export function hasExited(pid: number): boolean | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The state follows the parenthesised command name, which may contain spaces.
    return stat[stat.lastIndexOf(")") + 2] === "Z";
  } catch {
    return undefined;
  }
}

/** tmux names a signal by number on Linux and by name, such as `term`, where the system has signal names. */
function signalNumber(signal: string): number {
  const number = Number(signal);
  if (Number.isInteger(number)) return number;
  return constants.signals[`SIG${signal.toUpperCase()}` as keyof typeof constants.signals] ?? 0;
}

export function endedPane(name: string): PaneExit | undefined {
  const exit = readExit(name);
  return exit === "gone" || "waiting" in exit ? undefined : exit;
}

/**
 * Read a kept pane's state: its exit, why it has none yet, or `gone` once its session is no longer there. A watcher that
 * must tell a running pane from one whose session has closed reads this, where `endedPane` answers only an exit.
 */
export function paneState(name: string): PaneExit | Watched | "gone" {
  return readExit(name);
}

/** Read an exit without exposing tmux's process-generation fields to callers. */
export function ended(name: string): { status: number; output: string } | undefined {
  const exit = endedPane(name);
  return exit ? { status: exit.status, output: exit.output } : undefined;
}

/** What a tmux call printed, or undefined when it failed or outlasted the timeout a loaded machine can push it past. */
async function output(args: string[]): Promise<string | undefined> {
  const child = Bun.spawn([...tmux(), ...args], { stdout: "pipe", stderr: "ignore" });
  const timeout = setTimeout(() => child.kill(), 2_000);
  const [printed, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  clearTimeout(timeout);
  return code ? undefined : printed;
}

/** A dead pane that `start` kept, the `pane-died` hook it holds (empty for none), and when it died, ms. */
export type DeadPane = PaneExit & { name: string; diedAt: number; hook: string };

/** Every dead pane on kiln's server that `start` kept, which only a reporter or a person closes. */
export async function deadPanes(): Promise<DeadPane[]> {
  const listed = await output([
    "list-panes",
    "-a",
    "-F",
    "#{pane_dead} #{remain-on-exit} #{pane_dead_time} #{pane_pid} #{pane_id} #{@kiln_generation} #{session_name}",
  ]);
  const dead: DeadPane[] = [];
  for (const line of listed?.split("\n") ?? []) {
    const [isDead, kept, died, pid, pane = "", generation = "", ...name] = line.split(" ");
    const diedAt = Number(died) * 1_000;
    // A pane with no time of death, or whose command still runs after its terminal closed, has not ended yet. tmux
    // clears the pid of a command it has reaped; a zombie one has ended too, as tmux built with libutempter can miss
    // its SIGCHLD and leave it unreaped.
    if (
      isDead !== "1" ||
      kept !== "on" ||
      !generation ||
      !(diedAt > 0) ||
      (pid !== "" && hasExited(Number(pid)) === false)
    )
      continue;
    const hook = (await output(["show-hooks", "-w", "-t", pane, "pane-died"])) ?? "";
    dead.push({ name: name.join(" "), pane, generation, status: -1, output: "", diedAt, hook });
  }
  return dead;
}

/** Close the pane of an exit already reported, unless a respawn has replaced it since it was read. */
export function reapEnded(exit: PaneExit): boolean {
  return /^[0-9a-f-]{36}$/.test(exit.generation) && onObserved(exit, "#{pane_dead}", `kill-pane -t ${exit.pane}`).acted;
}

/**
 * What `onObserved` did: `acted` when it ran its commands, with what they printed, and `replaced` when a respawn gave
 * the pane a new command since it was read.
 */
type Observed = { acted: true; printed: string } | { acted: false; replaced: boolean };

/**
 * Run tmux `commands` on the pane a read saw, checked inside tmux so a respawn between the read and the action is left
 * alone: only while that pane still has the generation read and `condition`, a tmux format, holds. A pane that is gone
 * counts as not replaced.
 */
function onObserved(seen: Pane, condition: string, commands: string): Observed {
  if (!/^%\d+$/.test(seen.pane) || !/^[0-9a-f-]*$/.test(seen.generation)) return { acted: false, replaced: false };
  const same = `#{==:#{@kiln_generation},${seen.generation}}`;
  const result = Bun.spawnSync(
    [
      ...tmux(),
      "if-shell",
      "-F",
      "-t",
      seen.pane,
      `#{&&:${same},${condition}}`,
      `${commands} ; display-message -p acted`,
      `display-message -p -t ${seen.pane} '#{?${same},kept,replaced}'`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const printed = result.exitCode === 0 ? result.stdout.toString().trimEnd() : "";
  const said = printed.slice(printed.lastIndexOf("\n") + 1);
  if (said === "acted") return { acted: true, printed: printed.slice(0, printed.length - said.length) };
  return { acted: false, replaced: said === "replaced" };
}

/** Why a session's command quit, read from its kept pane. */
type EarlyExit = { status: number; output: string };

/** Why a kept pane has no exit to read yet: its command runs, or its pane is dead without a status, as `readExit` says. */
export type Waiting = "running" | "closed" | "exiting" | "unknown";

/** A kept pane read without an exit, and why. */
export type Watched = Pane & { waiting: Waiting };

/**
 * Watch a session started by `start` with `keep` for `graceMs`. A command still running then is left to close its session as
 * usual when it exits; one that quit is reported with its last output, and its session is closed. One whose exit tmux has
 * not collected by then is reported with status -1. A pane that a respawn gives a new command meanwhile belongs to
 * whoever respawned it: it is left alone and the session counts as running.
 */
export async function survives(name: string, graceMs: number, pollMs = 250): Promise<true | EarlyExit> {
  const deadline = Date.now() + graceMs;
  for (;;) {
    const exit = quit(name);
    if (exit === true || "status" in exit) return exit;
    // A command that quit just now is read on the next poll, as is one tmux is still collecting, until the deadline.
    if (Date.now() >= deadline) {
      if (exit.waiting === "exiting") return abandon(exit);
      if (release(exit)) return true;
    }
    await sleep(pollMs);
  }
}

/**
 * Watch a session started by `start` with `keep` until `started` says its agent is running, or it quits, which is
 * reported as by `survives`. `timeoutMs` only bounds a launch that hangs, such as one waiting on a question: its
 * session is closed and reported with what it shows.
 */
export async function awaitStart(
  name: string,
  started: () => Promise<boolean>,
  timeoutMs: number,
  pollMs = 250,
): Promise<true | EarlyExit | { hung: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const exit = quit(name);
    if (exit === true || "status" in exit) return exit;
    // The agent can quit while `started` awaits; its kept pane is then read on the next poll.
    if (exit.waiting !== "exiting" && (await started()) && release(exit)) return true;
    if (Date.now() >= deadline) {
      if (exit.waiting === "exiting") return abandon(exit);
      const closed = onObserved(exit, "1", `${capture(exit.pane)} ; kill-session -t ${exit.pane}`);
      if (!closed.acted && closed.replaced) return true;
      return { hung: closed.acted ? lastLines(closed.printed) : "" };
    }
    await sleep(pollMs);
  }
}

/** The last lines a pane printed, without blank lines or tmux's own "Pane is dead" line below them. */
function lastLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => line.trim() && !line.startsWith("Pane is dead"))
    .slice(-20)
    .join("\n");
}

/** The tmux command that prints a pane's whole history. */
function capture(pane: string): string {
  return `capture-pane -p -J -S - -t ${pane}`;
}

/**
 * How a kept pane's command quit, closing its session, or why it has not, as `readExit` says. A session that is gone has
 * status -1, and true says a respawn replaced the pane after it was read.
 */
function quit(name: string): EarlyExit | Watched | true {
  const exit = readExit(name);
  if (exit === "gone") return { status: -1, output: "" };
  if ("waiting" in exit) return exit;
  const closed = onObserved(exit, "#{pane_dead}", `kill-session -t ${exit.pane}`);
  if (!closed.acted && closed.replaced) return true;
  return { status: exit.status, output: exit.output };
}

/**
 * Close the session of a command that exited without tmux collecting its status by the deadline, which the nudge in
 * `readExit` should prevent. It is reported with what it printed and status -1, as kiln reports any exit it cannot read.
 * A pane respawned since it was read is left alone, and true says so.
 */
function abandon(seen: Watched): EarlyExit | true {
  const closed = onObserved(seen, "#{pane_dead}", `${capture(seen.pane)} ; kill-session -t ${seen.pane}`);
  if (!closed.acted && closed.replaced) return true;
  return { status: -1, output: closed.acted ? lastLines(closed.printed) : "" };
}

/**
 * Stop keeping a pane whose command still runs, so its session closes as usual when it exits. A pane already dead is
 * kept, checked inside tmux so the command cannot die in between, and false says to read its exit instead. A pane that
 * is already dead without a status, `closed` or `unknown`, is released unless tmux has its status by then: its
 * terminal is already closed, so tmux collects its exit as usual. A pane respawned since it was read is left alone, its
 * new command watched by whoever respawned it, and counts as released.
 */
function release(seen: Watched): boolean {
  const condition = seen.waiting === "running" ? "#{?pane_dead,0,1}" : "#{==:#{pane_dead_status}#{pane_dead_signal},}";
  const released = onObserved(seen, condition, `set-option -w -t ${seen.pane} remain-on-exit off`);
  return released.acted || released.replaced;
}

/** The commands that rebind the way back, dropping whichever key held it before so a changed setting leaves no stray binding. */
function bindDetach(key: string): string[][] {
  const listed = Bun.spawnSync([...tmux(), "list-keys", "-T", "root"], {
    stdout: "pipe",
    stderr: "ignore",
  }).stdout.toString();
  const unbind = listed.split("\n").flatMap((line) => {
    const match = line.match(/^bind-key\s+(?:-r\s+)?-T root\s+(\S+)\s+detach-client$/);
    return match?.[1] ? [["unbind-key", "-q", "-n", match[1]]] : [];
  });
  return [...unbind, ["bind-key", "-n", key, "detach-client"]];
}

function applySettings(settings: Settings): boolean {
  // One tmux invocation for the lot; `;` separates its commands. `-f` only applies when the server
  // starts, so the file is re-read for a server that predates an edit.
  const commands = [
    ["source-file", configPath()],
    ...bindDetach(settings.detachKey),
    ["set-option", "-g", "status", settings.statusBar ? "on" : "off"],
    [
      "set-option",
      "-g",
      "status-right",
      `#('${kiln.replaceAll("'", "'\\''")}' status)  #[fg=#777777]${settings.detachKey} back `,
    ],
  ];
  return run(...commands.flatMap((command, index) => (index ? [";", ...command] : command)));
}

/**
 * Hand the terminal to the session until it is detached. stdout is discarded because tmux prints
 * "[detached ...]" there as it leaves, which flashes over the list; the list resumes without
 * the detach banner.
 */
export async function attach(name: string, settings: Settings): Promise<void> {
  if (!applySettings(settings)) throw new Error("could not configure kiln's tmux server");
  // Kiln's server is separate from any tmux kiln itself runs in, so the nesting guard does not apply.
  const { TMUX: _outer, ...env } = process.env;
  const client = Bun.spawn([...tmux(), "attach-session", "-t", name], {
    stdin: "inherit",
    stdout: "ignore",
    stderr: "pipe",
    env,
  });
  const [problem, code] = await Promise.all([new Response(client.stderr).text(), client.exited]);
  if (code) throw new Error(problem.trim() || `tmux attach-session exited with status ${code}`);
}
export function kill(name: string): boolean {
  // A vanished session must never resolve to another session by prefix.
  return run("kill-session", "-t", `=${name}`);
}
