import { closeSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { accountOf } from "./accounts";
import { agyProcesses } from "./agy";
import {
  type ClaudeRecord,
  claudeBackgroundAgentRunning,
  claudeInbox,
  claudeRecord,
  claudeShellRunning,
  claudeTranscript,
} from "./claude-inbox";
import { type CodexThread, codexThreads } from "./codex";
import { kittyWindows } from "./kitty";
import { callerIdentity } from "./messages";
import { museProcesses } from "./muse";
import {
  archiveOpencodeSession,
  type HeadlessProcess,
  isOpencodeService,
  matchHeadlessProcesses,
  type OpencodeListing,
  opencodeInvocation,
  opencodeSessions,
  opencodeWorkdir,
} from "./opencode";
import { piParents, piStatus } from "./pi-status";
import { attachParents, rememberParents, restartStopped } from "./saved-sessions";
import {
  type Activity,
  agents,
  gitBranch,
  type Lifecycle,
  type Missing,
  type Place,
  processStartedAt,
  processStartTicks,
  type Session,
  SessionDiscoveryUnavailable,
  sessionIdentity,
  sessionParents,
} from "./sessions";
import { loadSettings } from "./settings";
import { panes, screen, sessionsHidden } from "./tmux";
import { readTranscript, type TranscriptDetails, type TranscriptMode, transcriptReader } from "./transcript";

/**
 * A listed session's status. `claude agents` reports `shell` (a turn that ended with background shells running) as
 * `busy`, so a busy session's own record tells them apart. Claude writes a print-mode (`claude -p`, entrypoint
 * `sdk-cli`) record only as the process starts, so there the transcript says when a turn has ended, and the process then
 * waits on its background shells or in-process background agents (`shell`) or, with none running, only on a wakeup or a message (`idle`). A failed
 * listing has no status, and stays unknown.
 *
 * An interactive Claude can stay `busy` with no turn running, as it does while it compacts an idle conversation. Its
 * pane says whether a turn runs (`turnShown`), so a session whose transcript ended its turn and whose pane shows none
 * running is idle, or `shell` while background agents or workflows run; with no pane to read, Claude's own status stands.
 */
export function claudeStatus(
  listed: string | undefined,
  record: ClaudeRecord,
  turnEnded: boolean | undefined,
  shellRunning: () => boolean,
  turnShown: () => boolean | undefined = () => undefined,
  agentRunning: () => boolean = () => false,
): string | undefined {
  if (listed !== "busy") return listed;
  if (record.entrypoint !== "sdk-cli") {
    if (record.status === "shell") return "shell";
    if (turnEnded && turnShown() === false) return agentRunning() ? "shell" : "idle";
    return "busy";
  }
  if (!turnEnded) return "busy";
  return shellRunning() || agentRunning() ? "shell" : "idle";
}

/**
 * Whether a Claude pane shows a turn running: the last row of Claude's footer reads `esc to interrupt` for as long as
 * a turn runs, and never at a prompt waiting for input. A footer cut short with `…` may have lost those words, so it
 * says nothing.
 */
export function claudeTurnShown(text: string): boolean | undefined {
  const footer = text
    .split("\n")
    .map((row) => row.trimEnd())
    .findLast(Boolean);
  if (footer === undefined) return undefined;
  if (footer.includes("esc to interrupt")) return true;
  return footer.endsWith("…") ? undefined : false;
}

/**
 * Claude's own statuses, grouped as its agent view groups them; anything newer than this list shows as
 * unknown rather than guessed. `shell` is a turn that has ended while a background shell or agent it
 * started keeps running, which Claude itself counts as working.
 */
export function claudeActivity(status: string | undefined): Activity | undefined {
  switch (status) {
    case "busy":
    case "shell":
      return "working";
    case "waiting":
    case "needs_input":
    case "requires_action":
    case "blocked":
      return "waiting";
    case "idle":
      return "idle";
    default:
      return undefined;
  }
}

/** Claude's end states for a background job; any other state is not treated as finished. */
function claudeLifecycle(state: string | undefined): Lifecycle | undefined {
  switch (state) {
    case "done":
      return "completed";
    case "stopped":
    // A job that crashed has ended without finishing; it can still be attached to read why.
    case "crashed":
      return "stopped";
    default:
      return undefined;
  }
}

type AgentProcess = Omit<Session, "place" | "branch"> & { pid: number; background?: Place };

type ClaudeAgent = {
  name?: string;
  sessionId?: string;
  pid?: number;
  cwd: string;
  startedAt?: number;
  status?: string;
  state?: string;
  kind?: string;
  id?: string;
  /** The start of the process `pid` named when this row was listed, so a cached row never takes a later owner's. */
  processStart?: number;
};

/** When a process started, ms; 0 once it is gone. */
const startedAt = (pid: number): number => processStartedAt(pid) ?? 0;

/** Whether a process is stopped by a signal, as SIGSTOP or a job-control stop leaves it until it is continued. */
export function processStopped(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The state follows the parenthesised command name: T is stopped by a signal. A tracer's stop, t, is left out: a
    // debugger or strace holds a running process there for moments at a time.
    return stat[stat.lastIndexOf(")") + 2] === "T";
  } catch {
    return false;
  }
}

function parentPid(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name is parenthesised and may contain spaces; ppid is the second field after it.
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return parent > 1 ? parent : undefined;
  } catch {
    return undefined;
  }
}

/** Process names and terminal paths explain provenance without exposing command arguments. */
function processSource(pid: number): string {
  const details = [`pid ${pid}`];
  try {
    const terminal = readlinkSync(`/proc/${pid}/fd/0`);
    if (terminal.startsWith("/dev/")) details.push(terminal);
  } catch {
    // A process can exit while the list refreshes.
  }
  let immediateParent: string | undefined;
  for (let parent = parentPid(pid); parent; parent = parentPid(parent)) {
    try {
      const name = readFileSync(`/proc/${parent}/comm`, "utf8").trim();
      immediateParent ??= `parent ${name} (${parent})`;
      if (agents.some((agent) => agent === name)) {
        details.push(`spawned by ${name} (${parent})`);
        return details.join(" · ");
      }
    } catch {
      break;
    }
  }
  if (immediateParent) details.push(immediateParent);
  return details.join(" · ");
}

function processCwd(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return undefined;
  }
}

/**
 * The systemd unit supervising a process. `claude-rc` keeps a Remote Control
 * server per repo, each reporting itself as interactive; a service unit is what
 * separates that daemon from an agent a person started in a terminal `.scope`.
 */
function isDaemon(pid: number): boolean {
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().endsWith(".service");
  } catch {
    return false;
  }
}

function claudeTranscriptActivity(item: ClaudeAgent): number | undefined {
  const path = claudeTranscript(item.cwd, item.sessionId);
  try {
    return path ? statSync(path).mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

/** A finished job has no process; `claude attach` reopens it by its short job id. */
export function finishedClaudeJobs(
  listed: readonly ClaudeAgent[],
  readClaudeTranscript: (path: string) => TranscriptDetails = readTranscript,
): Session[] {
  return listed.flatMap((item) => {
    const lifecycle = claudeLifecycle(item.state);
    if (
      item.kind !== "background" ||
      item.pid !== undefined ||
      !lifecycle ||
      typeof item.id !== "string" ||
      !/^[a-f0-9]{8}$/.test(item.id) ||
      typeof item.cwd !== "string" ||
      !item.cwd.startsWith("/")
    )
      return [];
    const transcript = claudeTranscript(item.cwd, item.sessionId);
    const { title, forkedFromId, workdir } = transcript ? readClaudeTranscript(transcript) : {};
    return [
      {
        agent: "claude" as const,
        id: item.sessionId,
        forkedFromId,
        title: title ?? item.name,
        cwd: item.cwd,
        workdir,
        startedAt: item.startedAt ?? 0,
        lastActiveAt: claudeTranscriptActivity(item),
        lifecycle,
        branch: gitBranch(workdir ?? item.cwd),
        place: { kind: "job" as const, id: item.id, attach: ["claude", "attach", item.id] },
      },
    ];
  });
}

let lastClaude: ClaudeAgent[] = [];

/**
 * A listing that timed out or failed keeps the last rows with their status unknown, rather than emptying the list.
 * Each process is stamped with its start when it is listed, and a kept row keeps that stamp. `kept` says the rows are
 * those last ones, none at all in a process's first listing, so a Claude running now may be absent from them.
 */
export function claudeListing(
  source: string | undefined,
  start = processStartTicks,
): { agents: ClaudeAgent[]; kept: boolean } {
  try {
    const listed: unknown = source === undefined ? undefined : JSON.parse(source);
    if (Array.isArray(listed)) {
      lastClaude = (listed as ClaudeAgent[]).map((item) =>
        typeof item.pid === "number" ? { ...item, processStart: start(item.pid) } : item,
      );
      return { agents: lastClaude, kept: false };
    }
  } catch {
    // Output cut short by the timeout is a failed listing.
  }
  lastClaude = lastClaude.map(({ status, ...item }) => item);
  return { agents: lastClaude, kept: true };
}

async function claudeSessions(
  owned: Promise<{ name: string; pid: number }[]>,
  readClaudeTranscript: (path: string) => TranscriptDetails = readTranscript,
): Promise<{ processes: AgentProcess[]; finished: Session[]; kept: boolean }> {
  if (!Bun.which("claude")) return { processes: [], finished: [], kept: false };
  const process = Bun.spawn(["claude", "agents", "--json", "--all"], { stdout: "pipe", stderr: "ignore" });
  const timeout = setTimeout(() => process.kill(), 2_000);
  const [source, code] = await Promise.all([new Response(process.stdout).text(), process.exited]);
  clearTimeout(timeout);
  const { agents: listed, kept } = claudeListing(code ? undefined : source);
  const kilnPanes = new Map((await owned).map((pane) => [pane.pid, pane.name]));
  const claudePids = new Set(listed.map((item) => item.pid));
  // The kiln pane a Claude runs in, as its own process or under a wrapper; never the pane of another session above it.
  const paneOf = (pid: number) => {
    for (let current: number | undefined = pid; current; current = parentPid(current)) {
      const name = kilnPanes.get(current);
      if (name !== undefined) return name;
      if (current !== pid && claudePids.has(current)) return undefined;
    }
    return undefined;
  };
  const processes = listed
    .flatMap((item) =>
      typeof item.pid === "number" && typeof item.cwd === "string" ? [{ ...item, pid: item.pid }] : [],
    )
    // A kept row's pid can belong to another process by now; only the process it was listed with is this session.
    .filter(
      (item) =>
        item.processStart !== undefined && processStartTicks(item.pid) === item.processStart && !isDaemon(item.pid),
    )
    .flatMap((item) => {
      const transcript = claudeTranscript(item.cwd, item.sessionId);
      const { title, forkedFromId, workdir, turnEnded, limited } = transcript ? readClaudeTranscript(transcript) : {};
      const status = claudeStatus(
        item.status,
        claudeRecord(item.pid),
        turnEnded,
        () => claudeShellRunning(item.pid),
        () => {
          const pane = paneOf(item.pid);
          const shown = pane === undefined ? undefined : screen(pane);
          return shown && claudeTurnShown(shown.text);
        },
        () => transcript !== undefined && claudeBackgroundAgentRunning(transcript, item.startedAt ?? 0),
      );
      const session = {
        pid: item.pid,
        processStart: item.processStart,
        id: item.sessionId,
        forkedFromId,
        title: title ?? item.name,
        agent: "claude" as const,
        cwd: processCwd(item.pid) ?? item.cwd,
        workdir,
        startedAt: item.startedAt ?? startedAt(item.pid),
        lastActiveAt: claudeTranscriptActivity(item),
        activity: claudeActivity(status),
        turnEnded: status === "shell" || undefined,
        claudeInbox: claudeInbox(item.pid) !== undefined || undefined,
        limited,
      };
      switch (item.kind ?? "interactive") {
        case "interactive":
          return [session];
        // `claude --bg` and agent view run a session with no terminal; `claude attach` gives it one.
        case "background":
          // `attach` and `stop` take the short job id, not the sessionId.
          if (!item.id) return [];
          return [
            {
              ...session,
              background: {
                kind: "job" as const,
                id: item.id,
                attach: ["claude", "attach", item.id],
                stop: ["claude", "stop", item.id],
              },
            },
          ];
        default:
          return [];
      }
    });
  // A job resumed in a terminal is listed once, as the live session.
  const live = new Set(processes.map((session) => session.id));
  return {
    processes,
    kept,
    finished: finishedClaudeJobs(listed, readClaudeTranscript).filter((job) => !job.id || !live.has(job.id)),
  };
}

/** A quoted prompt that begins with a subcommand's name is one argument. */
function codexCommand(args: readonly string[]): string | undefined {
  for (let index = 1; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === "--") return undefined;
    if (!arg.startsWith("-")) return arg;
    // `-c key=value app-server`: the value of an option is not the subcommand.
    if (codexValueOptions.has(arg)) index++;
  }
}

export function isInteractiveCodex(args: readonly string[]): boolean {
  const word = codexCommand(args);
  return !word || !["exec", "e", "review", "agents", "app-server", "exec-server", "mcp", "cloud"].includes(word);
}

export function isCodexExec(args: readonly string[]): boolean {
  const word = codexCommand(args);
  return word === "exec" || word === "e";
}

/** Codex's global options that take their value as the next argument, from `codex --help`. */
const codexValueOptions = new Set(
  "-c --config --enable --disable --remote --remote-auth-token-env --env -i --image -m --model --local-provider -p --profile -s --sandbox -C --cd --add-dir -a --ask-for-approval".split(
    " ",
  ),
);

async function pidsNamed(name: string): Promise<number[]> {
  const listed = Bun.spawn(["pgrep", "-x", name], { stdout: "pipe", stderr: "ignore" });
  const timeout = setTimeout(() => listed.kill(), 2_000);
  const [source, code] = await Promise.all([new Response(listed.stdout).text(), listed.exited]);
  clearTimeout(timeout);
  return code === 0 ? source.split("\n").filter(Boolean).map(Number) : [];
}

/** Codex has no scriptable session listing, so its live terminal sessions are found by process. */
async function codexProcesses(): Promise<AgentProcess[]> {
  return (await pidsNamed("codex")).flatMap((pid) => {
    const cwd = processCwd(pid);
    const args = processArgs(pid);
    if (!cwd || !args || !isInteractiveCodex(args) || isDaemon(pid)) return [];
    return [{ pid, agent: "codex" as const, cwd, startedAt: startedAt(pid) }];
  });
}

/** `codex exec` is headless and names its thread only after it starts, so its process is its identity. */
async function codexExecProcesses(): Promise<AgentProcess[]> {
  return (await pidsNamed("codex")).flatMap((pid) => {
    const cwd = processCwd(pid);
    const args = processArgs(pid);
    if (!cwd || !args || !isCodexExec(args) || isDaemon(pid)) return [];
    return [codexExecProcess(pid, cwd, startedAt(pid), openFiles(pid))];
  });
}

/**
 * A running `codex exec` process. It runs a single turn non-interactively, with nobody to ask anything, and exits as
 * that turn ends: while the process runs, it is working. It runs on its own app server, not Codex's shared daemon.
 */
export function codexExecProcess(pid: number, cwd: string, started: number, files: readonly string[]): AgentProcess {
  const thread = codexExecThread(files);
  return {
    pid,
    agent: "codex",
    id: thread?.id,
    forkedFromId: thread?.forkedFrom,
    cwd,
    startedAt: started,
    activity: "working",
    codexExec: true,
  };
}

function openFiles(pid: number): string[] {
  try {
    return readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
      try {
        return [readlinkSync(`/proc/${pid}/fd/${fd}`)];
      } catch {
        // File descriptors can close during discovery.
        return [];
      }
    });
  } catch {
    // The process may have exited.
    return [];
  }
}

/** The first line of a file, read in pieces: a rollout grows to megabytes and only its opening record is wanted. */
function firstLine(path: string): string | undefined {
  try {
    const file = openSync(path, "r");
    try {
      const chunk = Buffer.alloc(65_536);
      const pieces: Buffer[] = [];
      for (;;) {
        const read = readSync(file, chunk, 0, chunk.length, null);
        if (!read) return undefined;
        const end = chunk.subarray(0, read).indexOf(10);
        pieces.push(Buffer.from(chunk.subarray(0, end === -1 ? read : end)));
        if (end !== -1) return Buffer.concat(pieces).toString("utf8");
      }
    } finally {
      closeSync(file);
    }
  } catch {
    return undefined;
  }
}

type RolloutThread = { id: string; parent?: string; forkedFrom?: string };

/** A rollout's opening record never changes, so each file is read once. */
const rolloutThreads = new Map<string, RolloutThread | undefined>();
const rolloutPath = /\/sessions\/.*\/rollout-[^/]+\.jsonl$/;

function rolloutThread(path: string): RolloutThread | undefined {
  if (rolloutThreads.has(path)) return rolloutThreads.get(path);
  const line = firstLine(path);
  // The record is written after the file is opened, so an empty rollout is read again on the next pass.
  if (line === undefined) return undefined;
  let thread: RolloutThread | undefined;
  try {
    const record = JSON.parse(line) as {
      type?: unknown;
      payload?: {
        id?: unknown;
        parent_thread_id?: unknown;
        forked_from_id?: unknown;
        source?: { subagent?: { thread_spawn?: { parent_thread_id?: unknown } } };
      };
    };
    if (record.type === "session_meta" && typeof record.payload?.id === "string") {
      const { id, parent_thread_id: legacyParent, forked_from_id: forkedFromId, source } = record.payload;
      const parent = source?.subagent?.thread_spawn?.parent_thread_id;
      thread = {
        id,
        parent: typeof parent === "string" ? parent : typeof legacyParent === "string" ? legacyParent : undefined,
        forkedFrom: typeof forkedFromId === "string" ? forkedFromId : undefined,
      };
    }
  } catch {
    // Not a rollout this version of kiln can read.
  }
  rolloutThreads.set(path, thread);
  return thread;
}

/** The thread a rollout file names, when the process holds several. */
export function codexRollout(
  files: readonly string[],
  threadId: string,
  read: (path: string) => RolloutThread | undefined = rolloutThread,
): RolloutThread | undefined {
  for (const path of files) {
    if (!rolloutPath.test(path)) continue;
    const thread = read(path);
    if (thread?.id === threadId) return thread;
  }
  return undefined;
}

/**
 * The thread a `codex exec` run answers as, which is the id its commands see in `CODEX_THREAD_ID`. The process
 * holds a rollout for it and one for each sub-agent it starts; every sub-agent's rollout names the thread that
 * started it, so the run's own thread is the one with no sub-agent parent. A fork keeps its source as its parent
 * when both rollouts are held, while a forked run without its source held still answers as its own fork thread.
 */
export function codexExecThread(
  files: readonly string[],
  read: (path: string) => RolloutThread | undefined = rolloutThread,
): RolloutThread | undefined {
  const threads = new Map<string, RolloutThread>();
  for (const file of files) {
    if (!rolloutPath.test(file)) continue;
    const thread = read(file);
    if (thread) threads.set(thread.id, thread);
  }
  const roots = [...threads.values()].filter(
    (thread) => !thread.parent && (!thread.forkedFrom || !threads.has(thread.forkedFrom)),
  );
  return roots.length === 1 ? roots[0] : undefined;
}

function hasTerminal(pid: number): boolean {
  try {
    return /^\/dev\/(pts\/|tty)/.test(readlinkSync(`/proc/${pid}/fd/0`));
  } catch {
    return false;
  }
}

/**
 * Pi replaces its argv with its name, so a terminal on stdin is what separates its TUI from the print
 * and RPC modes other programs drive. Only a Pi that kiln started reports its identity and activity.
 */
async function piProcesses(): Promise<AgentProcess[]> {
  return piParents(
    (await pidsNamed("pi")).flatMap((pid) => {
      const cwd = processCwd(pid);
      if (!cwd || !hasTerminal(pid) || isDaemon(pid)) return [];
      const started = startedAt(pid);
      return [{ pid, agent: "pi" as const, cwd, startedAt: started, ...piStatus(pid, started) }];
    }),
  );
}

/**
 * A list refresh only asks a service that is running, since its recorded address outlives it. A terminal
 * started outside kiln names no session in argv and stays unknown.
 */
async function readOpencode() {
  const found = (await pidsNamed("opencode")).map((pid) => ({ pid, args: processArgs(pid) ?? [] }));
  const processes = found
    .flatMap(({ pid, args }) => {
      const invocation = opencodeInvocation(args);
      const cwd = processCwd(pid);
      if (!invocation || invocation.headless || !cwd || !hasTerminal(pid) || isDaemon(pid)) return [];
      return [{ pid, agent: "opencode" as const, cwd, startedAt: startedAt(pid), ...invocation }];
    })
    .map(stamped);
  // `opencode run` has no terminal. Its process is what carries the parent agent when kiln did not start it.
  const headless = found.flatMap(({ pid, args }) => {
    const invocation = opencodeInvocation(args);
    const cwd = processCwd(pid);
    if (!invocation?.headless || !cwd || isDaemon(pid)) return [];
    return [{ pid, id: invocation.id, cwd, startedAt: startedAt(pid) }];
  });
  const running = found.some(({ args }) => isOpencodeService(args));
  // Every conversation a live process names in argv, even when the capped list leaves it out.
  const runs = headless.flatMap((run) => (run.id ? [run.id] : []));
  const held = [
    ...new Set([...processes.flatMap((process) => (process.shared && process.id ? [process.id] : [])), ...runs]),
  ];
  const listing = running ? await opencodeSessions(held, runs) : { sessions: [], live: false };
  // Only the sessions the list shows: a terminal's own, ones a run names, and ones the service is running.
  const shown = new Set(held);
  const workdirs = new Map<string, string>();
  await Promise.all(
    listing.sessions
      .filter((session) => session.running || shown.has(session.id))
      .map(async (session) => {
        const workdir = await opencodeWorkdir(session);
        if (workdir) workdirs.set(session.id, workdir);
      }),
  );
  return withOpencodeSessions(
    processes,
    listing,
    workdirs,
    matchHeadlessProcesses(headless, listing.sessions),
    headless,
  );
}

function processArgs(pid: number): string[] | undefined {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
  } catch {
    // The process may have exited.
    return undefined;
  }
}

/** Open transcript files establish recent activity without reading conversation contents. */
function transcriptActivity(pid: number): number | undefined {
  let latest: number | undefined;
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      try {
        const path = readlinkSync(`/proc/${pid}/fd/${fd}`);
        if (path.endsWith(".jsonl") && (path.includes("/projects/") || path.includes("/sessions/")))
          latest = latestActivity(latest, statSync(path).mtimeMs);
      } catch {
        // File descriptors can close during discovery.
      }
    }
  } catch {
    // The process may have exited.
  }
  return latest;
}

function latestActivity(...times: (number | undefined)[]): number | undefined {
  const valid = times.filter((time): time is number => time !== undefined && Number.isFinite(time) && time > 0);
  return valid.length ? Math.max(...valid) : undefined;
}

/** Only Codex's execution environment establishes a daemon-owned conversation parent. */
export function inheritedCodexParent(environment: string): string | undefined {
  const entries = new Map(
    environment.split("\0").map((entry) => {
      const separator = entry.indexOf("=");
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );
  const id = entries.get("CODEX_THREAD_ID") ?? entries.get("CODEX_SESSION_ID");
  return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : undefined;
}

function daemonParentThread(lineage: readonly number[]): string | undefined {
  try {
    const daemon = lineage.slice(1).some((pid) => {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      return args[0]?.split("/").pop() === "codex" && args[1] === "app-server";
    });
    return daemon ? inheritedCodexParent(readFileSync(`/proc/${lineage[0]}/environ`, "utf8")) : undefined;
  } catch {
    return undefined;
  }
}

/** A resumed terminal reports its identity in argv even when the daemon owns its lock. */
export function resumedCodexThread(args: readonly string[]): string | undefined {
  const id = args[2];
  return args[1] === "resume" && id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)
    ? id
    : undefined;
}

/**
 * The thread a Codex process works in, from the writer lock it holds for that thread while it runs. Older Codex TUIs
 * hold a local thread lock; they must not borrow a daemon thread's status.
 */
function codexThreadIdFrom(pid: number, files: readonly string[]): string | undefined {
  try {
    const resumed = resumedCodexThread(readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"));
    if (resumed) return resumed;
  } catch {
    // The process may have exited.
    return undefined;
  }
  for (const path of files) {
    const match = path.match(/\/thread-writer-locks\/([0-9a-f-]+)\.lock$/);
    if (match) return match[1];
  }
  return undefined;
}

export function codexThreadId(pid: number): string | undefined {
  return codexThreadIdFrom(pid, openFiles(pid));
}

/** A task is a thread, not a terminal client; never guess ownership from its directory. */
export function withCodexThreads(
  processes: (AgentProcess & { threadId?: string })[],
  threads: CodexThread[],
): { processes: AgentProcess[]; headless: Session[] } {
  const unpaired = [...threads];
  const paired = processes.flatMap(({ threadId, ...process }) => {
    if (!threadId) return threads.length ? [] : [process];
    const thread = threads.find((thread) => thread.id === threadId);
    if (thread && unpaired.includes(thread)) unpaired.splice(unpaired.indexOf(thread), 1);
    return [
      {
        ...process,
        id: threadId,
        title: thread?.title,
        cwd: thread?.cwd ?? process.cwd,
        activity: thread?.activity,
        lastActiveAt: thread?.updatedAt,
        forkedFromId: thread?.forkedFromId ?? process.forkedFromId,
        parentSessionId: thread?.parentThreadId ?? process.parentSessionId,
      },
    ];
  });
  // Unmatched daemon threads remain attachable even when their terminal ownership is uncertain.
  const headless = unpaired
    .filter((thread) => thread.activity !== undefined)
    .map((thread) => ({
      agent: "codex" as const,
      id: thread.id,
      parentSessionId: thread.parentThreadId,
      forkedFromId: thread.forkedFromId,
      title: thread.title,
      cwd: thread.cwd,
      startedAt: thread.createdAt,
      lastActiveAt: thread.updatedAt,
      activity: thread.activity,
      branch: gitBranch(thread.cwd),
      place: {
        kind: "thread" as const,
        id: thread.id,
        attach: ["codex", "resume", thread.id, "--remote", "unix://"],
      },
    }));
  return { processes: paired, headless };
}

/** A terminal pairs by the id in its argv only; a private server's sessions are not the shared service's. */
export function withOpencodeSessions(
  processes: (AgentProcess & { shared: boolean })[],
  { sessions }: OpencodeListing,
  workdirs: ReadonlyMap<string, string> = new Map(),
  headlessPids: ReadonlyMap<string, number> = new Map(),
  runs: readonly HeadlessProcess[] = [],
): { processes: AgentProcess[]; headless: Session[] } {
  const paired = new Set<string>();
  const located = processes.map(({ shared, ...process }) => {
    if (!shared || !process.id) return process;
    paired.add(process.id);
    const session = sessions.find((session) => session.id === process.id);
    return {
      ...process,
      title: session?.title,
      cwd: session?.cwd ?? process.cwd,
      workdir: workdirs.get(process.id),
      // A session with no prompt yet is not stored, so what it is doing is unknown rather than idle.
      activity: session?.activity,
      question: session?.question,
      lastActiveAt: session?.updatedAt,
      parentSessionId: session?.parentId,
      opencodeService: session !== undefined,
    };
  });
  // Stopped sessions are history, but one running after its terminal left, or a headless run, can be attached to.
  // A run carries the PID that connects it to the agent whose shell started it.
  const headless = sessions
    .filter((session) => !paired.has(session.id))
    .map((session) => ({
      agent: "opencode" as const,
      id: session.id,
      pid: headlessPids.get(session.id),
      parentSessionId: session.parentId,
      title: session.title,
      cwd: session.cwd,
      workdir: workdirs.get(session.id),
      startedAt: session.createdAt,
      lastActiveAt: session.updatedAt,
      activity: session.activity,
      question: session.question,
      opencodeService: true,
      branch: gitBranch(workdirs.get(session.id) ?? session.cwd),
      place: {
        kind: "thread" as const,
        id: session.id,
        attach: ["opencode", "--session", session.id],
      },
    }));
  // A run names its conversation in argv even when the service's page leaves it out or no service is running.
  // Its process, directory and start are exact; what it is doing is not known, so the row carries no activity.
  const known = new Set([
    ...processes.flatMap((process) => (process.id ? [process.id] : [])),
    ...sessions.map((session) => session.id),
  ]);
  const orphaned = new Map<string, HeadlessProcess>();
  for (const run of runs) {
    if (!run.id || known.has(run.id)) continue;
    known.add(run.id);
    orphaned.set(run.id, run);
  }
  return {
    processes: located,
    headless: [
      ...headless,
      ...[...orphaned.values()].map((run) => {
        const id = run.id as string;
        return {
          agent: "opencode" as const,
          id,
          pid: run.pid,
          cwd: run.cwd,
          startedAt: run.startedAt,
          branch: gitBranch(run.cwd),
          place: {
            kind: "thread" as const,
            id,
            attach: ["opencode", "--session", id],
          },
        };
      }),
    ],
  };
}

/**
 * A process with its start read as soon as its provider lists it, before the other providers answer, so a pid the
 * kernel hands to another process meanwhile is not taken for it.
 */
function stamped<Process extends { pid: number }>(process: Process): Process & { processStart?: number } {
  return { ...process, processStart: processStartTicks(process.pid) };
}

/**
 * `kitty: false` skips the window lookup, for callers that only count sessions. A state file that cannot be used costs
 * only the stopped rows, and says why in `problem`.
 */
export async function listNativeSessions({
  kitty = true,
  transcripts = "full",
}: {
  kitty?: boolean;
  transcripts?: TranscriptMode;
} = {}): Promise<{
  sessions: Session[];
  problem: string;
  missing?: Missing;
}> {
  const readCodex = async () => {
    const processes = (await codexProcesses()).map(stamped).map((process) => {
      const files = openFiles(process.pid);
      const threadId = codexThreadIdFrom(process.pid, files);
      const rollout = threadId ? codexRollout(files, threadId) : undefined;
      return {
        ...process,
        threadId,
        parentSessionId: rollout?.parent,
        forkedFromId: rollout?.forkedFrom,
      };
    });
    const threads = await codexThreads(processes.flatMap((process) => (process.threadId ? [process.threadId] : [])));
    return withCodexThreads(processes, threads);
  };
  // A sandbox can reach tmux without seeing the host processes referenced by saved sessions.
  const hidden = await sessionsHidden();
  if (hidden) throw new SessionDiscoveryUnavailable(hidden);
  const ownedPanes = panes();
  const [claude, owned, windows, codex, codexExec, pi, opencode, muse, agy] = await Promise.all([
    claudeSessions(
      ownedPanes.then((found) => found ?? []),
      transcriptReader(transcripts),
    ),
    ownedPanes,
    kitty ? kittyWindows() : [],
    readCodex(),
    codexExecProcesses().then((processes) => processes.map(stamped)),
    piProcesses().then((processes) => processes.map(stamped)),
    readOpencode(),
    museProcesses().then((processes) => processes.map(stamped)),
    agyProcesses().then((processes) => processes.map(stamped)),
  ]);
  const running = [
    ...claude.processes,
    ...codex.processes,
    ...codexExec,
    ...opencode.processes,
    ...pi,
    ...muse,
    ...agy,
  ];
  const headless = [...codex.headless, ...opencode.headless, ...claude.finished];

  const { places, paneIds } = terminalPlaces(windows, owned ?? []);
  // The tmux pane each process in a kiln pane runs in, by its pid: a split window holds several panes in one session.
  const paneOf = new Map<number, string>();

  const runningPids = new Set([
    ...running.map((process) => process.pid),
    ...headless.flatMap((session) => (session.pid === undefined ? [] : [session.pid])),
  ]);
  const located = running.map(({ background, ...process }) => {
    const lineage: number[] = [];
    for (let pid: number | undefined = process.pid; pid; pid = parentPid(pid)) lineage.push(pid);
    const { ancestorSessionPid, place: found } = sessionLocation(lineage, places, runningPids);
    const inheritedParent =
      process.parentSessionId === undefined && ancestorSessionPid === undefined
        ? daemonParentThread(lineage)
        : undefined;
    const place = background ?? found ?? { kind: "elsewhere" as const, source: processSource(process.pid) };
    const paneId = found && place === found ? paneIds.get(found) : undefined;
    if (paneId !== undefined) paneOf.set(process.pid, paneId);
    return {
      ...process,
      lastActiveAt: process.lastActiveAt ?? transcriptActivity(process.pid),
      ancestorSessionPid,
      parentSessionId: process.parentSessionId ?? inheritedParent,
      parentSessionAgent: inheritedParent ? ("codex" as const) : process.parentSessionAgent,
      branch: gitBranch(process.workdir ?? process.cwd),
      place,
    };
  });
  const sessions = deduplicateSessions(
    located.map(({ ancestorSessionPid, ...session }) => ({
      ...session,
      parentSessionPid: ancestorSessionPid,
    })),
  );
  // A headless process keeps the ancestry of the agent whose Bash call started it, when kiln did not start it.
  const nested = headless.map((row) => {
    if (row.pid === undefined) return row;
    const session = stamped({ ...row, pid: row.pid });
    const lineage: number[] = [];
    for (let pid: number | undefined = session.pid; pid; pid = parentPid(pid)) lineage.push(pid);
    const { ancestorSessionPid } = sessionLocation(lineage, places, runningPids);
    if (ancestorSessionPid !== undefined) return { ...session, parentSessionPid: ancestorSessionPid };
    // A run started with `nohup ... &` outlives the shell that started it, so its ancestry ends at init. It still
    // carries the session id its agent gives every command it runs.
    const inherited = environParent(session.pid);
    return inherited && inherited !== sessionIdentity(session) ? { ...session, spawnParent: inherited } : session;
  });
  // A stopped process does nothing until it is continued, so what its agent last reported is not what it is doing.
  const listed = [...sessions, ...nested].map((session) =>
    session.pid !== undefined && processStopped(session.pid)
      ? { ...session, paused: true, activity: undefined, turnEnded: undefined }
      : session,
  );
  // Name accounts from each process before saving rows, so a stopped session resumes in the account it ran on.
  const accounted = withEnvironment(listed);
  let stopped: Session[] = [];
  let problem = "";
  try {
    const server = owned?.[0]?.server;
    stopped = restartStopped(
      accounted,
      owned && new Set(owned.map((pane) => pane.name)),
      undefined,
      server === undefined ? undefined : { server, paneIds: paneOf },
    );
  } catch (error) {
    problem = `Stopped sessions unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  const found = attachParents([...accounted, ...stopped]);
  rememberParents(found);
  const missing = claude.kept ? { reason: "claude agents failed or timed out", agent: "claude" as const } : undefined;
  return { sessions: await closeFinishedChildren(ownNebulaRuns(found)), problem, missing };
}

/** Name the account and the Nebula run each running session was started for, read from its process's environment. */
function withEnvironment(sessions: Session[]): Session[] {
  let accounts: ReturnType<typeof loadSettings>["accounts"] = [];
  try {
    accounts = loadSettings().accounts;
  } catch {
    // A settings file that does not load is reported by the list itself; sessions just show no account.
  }
  return sessions.map((session) => {
    if (session.pid === undefined) return session;
    try {
      const environment = Object.fromEntries(
        readFileSync(`/proc/${session.pid}/environ`, "utf8")
          .split("\0")
          .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
      );
      const account = accountOf(session.agent, environment, accounts);
      const nebulaRun = environment.NEBULA_RUN_ID;
      return { ...session, ...(account ? { account } : {}), ...(nebulaRun ? { nebulaRun } : {}) };
    } catch {
      // The process is gone or not ours to read: no account to show.
      return session;
    }
  });
}

/** An agent a Nebula run starts inherits the run's id with the rest of its environment, but is not the run. */
export function ownNebulaRuns(sessions: Session[]): Session[] {
  const parents = sessionParents(sessions);
  return sessions.map((session) => {
    if (session.nebulaRun === undefined) return session;
    for (let parent = parents.get(session); parent; parent = parents.get(parent))
      if (parent.nebulaRun === session.nebulaRun) return { ...session, nebulaRun: undefined };
    return session;
  });
}

/**
 * An OpenCode sub-session is done once no run process holds it and its last turn ended without needing anyone.
 * One that failed or asks something reports `waiting` and stays.
 */
export function finishedOpencodeChildren(sessions: readonly Session[]): Session[] {
  return sessions.filter(
    (session) =>
      session.agent === "opencode" &&
      session.place.kind === "thread" &&
      session.pid === undefined &&
      session.activity === "idle" &&
      (session.spawnParent !== undefined || session.parentSessionId !== undefined),
  );
}

/** Archive finished sub-sessions so they leave the list; one whose archive fails stays listed. */
async function closeFinishedChildren(sessions: Session[]): Promise<Session[]> {
  const done = new Set(finishedOpencodeChildren(sessions));
  await Promise.all(
    [...done].map(async (session) => {
      if (session.place.kind !== "thread") return;
      try {
        await archiveOpencodeSession(session.place.id);
      } catch {
        done.delete(session);
      }
    }),
  );
  return sessions.filter((session) => !done.has(session));
}

/** The agent session a process was started from, by the session variable it inherited; none when unclear. */
export function environParent(pid: number, read = (path: string) => readFileSync(path, "utf8")): string | undefined {
  try {
    const environment = Object.fromEntries(
      read(`/proc/${pid}/environ`)
        .split("\0")
        .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
    );
    // With no nearest agent, only an unambiguous single session variable names the parent.
    return callerIdentity(environment, null);
  } catch {
    return undefined;
  }
}

/** Keep one client per confirmed daemon conversation, preferring a terminal kiln can open. */
export function deduplicateSessions(sessions: readonly Session[]): Session[] {
  const result: Session[] = [];
  const indices = new Map<string, number>();
  for (const session of sessions) {
    if ((session.agent !== "codex" && session.agent !== "opencode") || session.id === undefined) {
      result.push(session);
      continue;
    }
    const index = indices.get(`${session.agent}:${session.id}`);
    if (index === undefined) {
      indices.set(`${session.agent}:${session.id}`, result.length);
      result.push(session);
    } else if (result[index]?.place.kind === "elsewhere" && session.place.kind !== "elsewhere") {
      result[index] = session;
    }
  }
  const byPid = new Map(
    sessions.filter((session) => session.pid !== undefined).map((session) => [session.pid, session]),
  );
  return result.map((session) => {
    const parent = byPid.get(session.parentSessionPid);
    if (session.parentSessionId !== undefined || !parent?.id) return session;
    return { ...session, parentSessionId: parent.id, parentSessionAgent: parent.agent };
  });
}

/**
 * The terminal each process that holds one sits in, by pid, and the tmux pane id behind each kiln place. A kiln pane wins
 * over a kitty window: the window only holds the tmux client, never the agent.
 */
export function terminalPlaces(
  windows: readonly { socket: string; id: number; pids: readonly number[] }[],
  panes: readonly { name: string; pid: number; id: string }[],
): { places: Map<number, Place>; paneIds: Map<Place, string> } {
  const places = new Map<number, Place>();
  const paneIds = new Map<Place, string>();
  for (const window of windows) {
    for (const pid of window.pids) places.set(pid, { kind: "kitty", socket: window.socket, windowId: window.id });
  }
  for (const pane of panes) {
    const place: Place = { kind: "kiln", name: pane.name };
    places.set(pane.pid, place);
    paneIds.set(place, pane.id);
  }
  return { places, paneIds };
}

/** A child can own a terminal, but cannot inherit one through another live agent. */
export function sessionLocation(
  lineage: readonly number[],
  places: ReadonlyMap<number, Place>,
  runningPids: ReadonlySet<number>,
): { ancestorSessionPid?: number; place?: Place } {
  let place: Place | undefined;
  for (const [index, pid] of lineage.entries()) {
    if (index > 0 && runningPids.has(pid)) return { ancestorSessionPid: pid, place };
    place ??= places.get(pid);
  }
  return { place };
}
