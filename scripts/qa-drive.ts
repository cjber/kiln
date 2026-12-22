/**
 * For exploratory QA (Bugpatrol): run the list on seeded sessions in a private tmux server, press keys, print the
 * screen. `bun scripts/qa-drive.ts COLS ROWS SEED [key...]`. SEED is `empty`, `short` or `many`. Each key is a tmux key
 * name (`Down`, `Tab`, `Escape`, `C-c`) or literal text (`/`, `j`, `fix`). Nothing reaches a real agent or the
 * user's state.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { children } from "../src/claude-trust";
import { killServer } from "../src/tmux-server";
import { seeds } from "./qa-sessions";

function processInfo(pid: number): { state: string; start: number } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: fields[0] ?? "", start: Number(fields[19]) };
  } catch {
    return undefined;
  }
}

function serverPanePids(servers: readonly string[]): number[] {
  const pids = new Set<number>();
  for (const server of servers) {
    const result = Bun.spawnSync(["tmux", "-L", server, "list-panes", "-a", "-F", "#{pane_pid}"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (result.exitCode !== 0) continue;
    for (const line of result.stdout.toString().split("\n")) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 1) pids.add(pid);
    }
  }
  return [...pids];
}

function ownedProcesses(servers: readonly string[]): Map<number, number> {
  const tree = children();
  const owned = new Map<number, number>();
  const visit = (pid: number) => {
    if (owned.has(pid)) return;
    const info = processInfo(pid);
    if (info) owned.set(pid, info.start);
    for (const child of tree.get(pid) ?? []) visit(child);
  };
  for (const root of serverPanePids(servers)) visit(root);
  return owned;
}

function stillOwned(pid: number, start: number): boolean {
  const info = processInfo(pid);
  return info !== undefined && info.start === start && info.state !== "Z" && info.state !== "X";
}

async function reapOwned(owned: ReadonlyMap<number, number>, waitMs = 2_000): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && [...owned].some(([pid, start]) => stillOwned(pid, start))) await Bun.sleep(25);
  for (const [pid, start] of owned) {
    if (!stillOwned(pid, start)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // It exited meanwhile.
    }
  }
}

/**
 * Stop the named private tmux servers and reap the pane processes they held. Pane processes and their descendants
 * are recorded before the servers go, since a process that ignores SIGHUP or SIGTERM outlives its server and can be
 * reparented; only those recorded processes are signalled.
 */
export async function stopServerProcesses(servers: readonly string[]): Promise<void> {
  const owned = ownedProcesses(servers);
  for (const server of servers) killServer(server);
  await reapOwned(owned);
}

if (import.meta.main) {
  const [cols = "80", rows = "24", seed = "short", ...keys] = Bun.argv.slice(2);
  const sessions = seeds[seed];
  if (!sessions) throw new Error(`unknown seed ${seed}; use empty, short or many`);

  const scratch = mkdtempSync(join(tmpdir(), "kiln-qa-"));
  const server = `kiln-qa-${process.pid}`;
  const servers = [server, `${server}-agents`];
  const tmux = (...args: string[]) =>
    Bun.spawnSync(["tmux", "-L", server, "-f", "/dev/null", ...args], { stderr: "pipe" });
  const pause = (ms: number) => Bun.sleep(ms);
  let cleaning: Promise<void> | undefined;
  const cleanup = () =>
    (cleaning ??= (async () => {
      await stopServerProcesses(servers);
      rmSync(scratch, { recursive: true, force: true });
    })());
  const onSignal = (code: number) => {
    void cleanup().finally(() => process.exit(code));
  };
  const onInterrupt = () => onSignal(130);
  const onTerminate = () => onSignal(143);
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  try {
    const state = join(scratch, "sessions.json");
    await Bun.write(state, JSON.stringify(sessions));
    const fixture = resolve(import.meta.dir, "list-tui-fixture.ts");
    const environment = Object.entries({
      KILN_E2E_SESSIONS: state,
      XDG_CONFIG_HOME: join(scratch, "config"),
      XDG_STATE_HOME: join(scratch, "state"),
      XDG_DATA_HOME: join(scratch, "data"),
      KILN_TMUX_SERVER: `${server}-agents`,
    }).flatMap(([name, value]) => ["-e", `${name}=${value}`]);
    tmux("new-session", "-d", "-s", "qa", "-x", cols, "-y", rows, ...environment, "bun", fixture);
    await pause(2500);
    for (const key of keys) {
      const named = /^([A-Z][A-Za-z0-9]*|[CM]-.)$/.test(key) && key.length > 1;
      tmux("send-keys", "-t", "qa", ...(named ? [key] : ["-l", key]));
      await pause(250);
    }
    await pause(500);
    const screen = tmux("capture-pane", "-p", "-t", "qa").stdout.toString();
    console.log(screen.replace(/\s+$/, ""));
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    await cleanup();
  }
}
