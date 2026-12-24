import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { availableMemory, cleanCheckout } from "./room";
import { localComputerName } from "./session-list";
import { isFullName } from "./sessions";
import type { Settings } from "./settings";
import { shellCommand } from "./tmux";

export type Remote = {
  name: string;
  device: string;
  paths: string[];
  remoteRoot: string;
  /** A command that takes `[--tty] DEVICE -- kiln ARG...`, or "ssh" for kiln's own connection to the SSH host `device`. */
  transport: string[] | "ssh";
  /** An SSH config file to use in place of the user's own. */
  sshConfig?: string;
  /** `true` takes new sessions while it has the most available memory, `"prefer"` whenever it has the directory. */
  balance?: boolean | "prefer";
};

export const nebulaTransport = ["nebula-ai", "devices", "ssh"];

export function isRemoteName(name: string): boolean {
  const slash = name.indexOf("/");
  return slash > 0 && /^[\w.-]+$/.test(name.slice(0, slash)) && isFullName(name.slice(slash + 1));
}

/** The computers a new session can start on: this computer first, then each remote, and none without remotes. */
export function startComputers(settings: Settings, local = localComputerName()): string[] {
  return settings.remotes.length ? [local, ...settings.remotes.map((remote) => remote.name)] : [];
}

function mappedDirectory(remote: Remote, cwd: string): { cwd: string; length: number } | undefined {
  let match: { cwd: string; length: number } | undefined;
  for (const prefix of remote.paths) {
    const suffix = relative(prefix, cwd);
    if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`)) continue;
    if (!match || prefix.length > match.length) match = { cwd: join(remote.remoteRoot, suffix), length: prefix.length };
  }
  return match;
}

/** The mapped directory for one remote when its own `paths` contain `directory`. */
export function remoteDirectoryFor(remote: Remote, directory: string): string | undefined {
  return mappedDirectory(remote, resolve(directory))?.cwd;
}

export function remoteDirectory(settings: Settings, directory: string): { remote: Remote; cwd: string } | undefined {
  const cwd = resolve(directory);
  let match: { remote: Remote; cwd: string; length: number } | undefined;
  for (const remote of settings.remotes) {
    const mapped = mappedDirectory(remote, cwd);
    if (mapped && (!match || mapped.length > match.length)) match = { remote, ...mapped };
  }
  if (match) return { remote: match.remote, cwd: match.cwd };
}

/** The balancing device with the most available memory, when it has more than this computer and a clean checkout of the same branch. */
export async function balancedDirectory(
  settings: Settings,
  directory: string,
): Promise<{ remote: Remote; cwd: string; checkout: { branch: string; head: string } } | undefined> {
  const balancing = settings.remotes.filter((remote) => remote.balance === true);
  if (!balancing.length) return undefined;
  const cwd = resolve(directory);
  const checkout = cleanCheckout(cwd);
  if (!checkout) return undefined;
  const args = ["room", "--json", `--dir=${cwd}`, `--branch=${checkout.branch}`];
  const answers = await Promise.all(
    balancing.map(async (remote) => {
      try {
        const output = await runRemote(remote, args, { timeout: 5_000 });
        const { available, ready } = JSON.parse(output);
        return ready === true && typeof available === "number" ? { remote, available } : undefined;
      } catch {
        // An unreachable device, or one with an older kiln, takes no sessions.
        return undefined;
      }
    }),
  );
  let best: { remote: Remote; available: number } | undefined;
  for (const answer of answers) {
    if (answer && (!best || answer.available > best.available)) best = answer;
  }
  return best && best.available > availableMemory() ? { remote: best.remote, cwd, checkout } : undefined;
}

/** The preferred device, when it answers that it has `directory`. */
export async function preferredRemote(settings: Settings, directory: string): Promise<Remote | undefined> {
  const preferred = settings.remotes.find((remote) => remote.balance === "prefer");
  if (!preferred) return undefined;
  try {
    // Long enough for a busy computer: one that is off fails to connect well before this.
    const output = await runRemote(preferred, ["room", "--json", `--dir=${directory}`], { timeout: 30_000 });
    return JSON.parse(output).directory === true ? preferred : undefined;
  } catch {
    // An unreachable device, or one with an older kiln, does not have the directory.
    return undefined;
  }
}

export function remoteCommand(remote: Remote, args: readonly string[], tty = false): string[] {
  if (remote.transport === "ssh") {
    // Machine commands share one connection, so a refresh every few seconds does not sign in each time. The fallback
    // directory is private too: another user could listen on a socket whose name they can guess in /tmp.
    const socket = `${process.env.XDG_RUNTIME_DIR || "~/.ssh"}/kiln-%C`;
    const machine = ["BatchMode=yes", "ConnectTimeout=10", "ServerAliveInterval=15"].concat(
      "ControlMaster=auto",
      `ControlPath=${socket}`,
      "ControlPersist=1h",
    );
    return [
      "ssh",
      ...(remote.sshConfig ? ["-F", remote.sshConfig] : []),
      ...(tty ? ["-tt"] : ["-T", ...machine.flatMap((option) => ["-o", option])]),
      remote.device,
      shellCommand(["kiln", ...args]),
    ];
  }
  return [...remote.transport, ...(tty ? ["--tty"] : []), remote.device, "--", "kiln", ...args];
}

const running = new Set<Bun.Subprocess>();
// A command that stopped waiting for a slow device exits before its transport's timeout, which then never fires.
process.once("exit", () => {
  for (const child of running) child.kill();
});

/** The transport could not connect to the remote computer. One stopped by its timeout may only be slow to answer. */
export class Unreachable extends Error {}

export async function runRemote(
  remote: Remote,
  args: readonly string[],
  { timeout = 60_000, input }: { timeout?: number; input?: string } = {},
): Promise<string> {
  const child = Bun.spawn(remoteCommand(remote, args), {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  running.add(child);
  const code = await child.exited;
  running.delete(child);
  // A transport's own child can hold the pipes open after the timeout has killed the transport.
  if (child.signalCode) throw new Error(`${remote.name}: no answer, transport stopped by ${child.signalCode}`);
  const [stdout, stderr] = await output;
  if (code !== 0) {
    const message = `${remote.name}: ${stderr.trim() || `transport exited ${code}`}`;
    // ssh exits 255 when the connection itself failed; a command that ran on the device passes its own code through.
    if (code === 255) throw new Unreachable(message);
    throw new Error(message);
  }
  return stdout;
}
