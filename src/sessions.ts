import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Routing } from "./accounts";
import { claudeCloudSnapshot } from "./claude-cloud";
import { nebulaRunsSnapshot, withoutListedRuns } from "./nebula-runs";
import type { Question } from "./opencode";
import { type RemoteSession, remoteSources } from "./remote-sessions";
import type { Remote } from "./remotes";
import type { Limited, TranscriptMode } from "./transcript";

/** `nebula` is Nebula's own engine, or a harness kiln has no name for. Kiln lists it and never starts it. */
export type Agent = "claude" | "codex" | "opencode" | "pi" | "muse" | "agy" | "nebula";

/** The agents kiln starts and discovers itself. */
export const agents: readonly Agent[] = ["claude", "codex", "opencode", "pi", "muse", "agy"];

/** Whether a name is a session's full kiln id, `agent:id`, which needs no discovery to address. */
export const isFullName = (name: string) => agents.some((agent) => name.startsWith(`${agent}:`));

const agentNames: Record<Agent, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  muse: "Muse",
  agy: "Agy",
  nebula: "Nebula",
};

/** The name shown to people; ids stay lowercase for matching, filtering and sorting. */
export function agentName(agent: Agent): string {
  return agentNames[agent];
}

/** What a session is doing, as far as anyone can tell: `waiting` means it stopped to ask you something. */
export type Activity = "working" | "waiting" | "idle";

/** How a session ended: a background job that finished, or a terminal session a restart cut off. It reports no activity. */
export type Lifecycle = "completed" | "stopped";

export type Place =
  | { kind: "kiln"; name: string }
  | { kind: "kitty"; socket: string; windowId: number }
  /** A Claude background job, running or finished; `attach` gives it a terminal. */
  | { kind: "job"; id: string; attach: string[]; stop?: string[] }
  /** A conversation on the Codex daemon or OpenCode service with no terminal of its own. */
  | { kind: "thread"; id: string; attach: string[] }
  | { kind: "elsewhere"; source?: string }
  /** A terminal session a restart stopped; opening it resumes the conversation in a new kiln session. */
  | { kind: "saved" }
  | { kind: "remote" }
  /** A read-only row from a provider's API, which opens in the browser. `nebula` is set on a Nebula run. */
  | { kind: "cloud"; id: string; title: string; url?: string; nebula?: NebulaRun };

/** A Nebula run can be on any computer, so unlike a cloud task it says which, and what it is doing. */
export type NebulaRun = {
  /** The id the daemon gives a run on a device; a cloud run has none. */
  deviceRunId?: string;
  computer: string;
  /** Its Channel, or its workspace outside one, which the list groups by. */
  group: string;
  /** Its Nebula agent and that agent's current step. */
  doing: string;
};

export type Session = {
  /** Provider identity and display name, when reported. */
  id?: string;
  title?: string;
  /** The agent's process; a daemon thread has none of its own. */
  pid?: number;
  /** When that process started, read as it was observed, so a later process given the same pid is not taken for it. */
  processStart?: number;
  /** The live session whose agent spawned this process. */
  parentSessionPid?: number;
  /** Independent history source, used only to draw the tree. */
  forkedFromId?: string;
  parentSessionId?: string;
  parentSessionAgent?: Agent;
  /** The kiln id `kiln msg spawn` recorded for the session that started this one; it outranks process ancestry. */
  spawnParent?: string;
  agent: Agent;
  remote?: RemoteSession;
  /** Where the agent started; resuming a conversation needs it. */
  cwd: string;
  /** The checkout the agent last edited or `cd`'d into, which is often a worktree rather than `cwd`. */
  workdir?: string;
  startedAt: number;
  /** Last provider or transcript update, when available. */
  lastActiveAt?: number;
  /** Agent-reported status; terminal output never establishes activity. */
  activity?: Activity;
  /** What a waiting session asked, when its agent says; only OpenCode does. */
  question?: Question;
  /** Working only through a background shell or subagent: the agent's own turn has ended, so it takes a prompt. */
  turnEnded?: boolean;
  /** The agent's process is stopped by a signal, such as SIGSTOP, and does nothing until it is continued. */
  paused?: boolean;
  lifecycle?: Lifecycle;
  /** Claude opened an inbox for this session, so a message reaches it without typing into its terminal. */
  claudeInbox?: boolean;
  /** A headless `codex exec` run: its own process holds the turn, so Codex's shared daemon cannot reach it. */
  codexExec?: boolean;
  /** A headless `muse exec` run: it holds no live session host, so Muse's session messaging cannot reach it. */
  museExec?: boolean;
  /** A headless `agy -p` run: it takes no further input, and its process holds the one turn. */
  agyExec?: boolean;
  /** The OpenCode background service holds this conversation, so its web UI can open it. */
  opencodeService?: boolean;
  /** The agent account this session runs on, when its agent has more than one. */
  account?: string;
  /** The usage-limit refusal a Claude conversation stopped on, while nothing has been said to it since. */
  limited?: Limited;
  /** The Nebula run this session carries out, when Nebula started it; a session it starts in turn has none. */
  nebulaRun?: string;
  /** The branch checked out in the session's directory, or a short commit when HEAD is detached. */
  branch?: string;
  place: Place;
};

/**
 * One name for a session everywhere: the list cursor, phone rows and notifications. Provider identity
 * outlives the process; a session without one is known by its process and start time.
 */
export function sessionIdentity(session: Session): string {
  if (session.remote) return remoteIdentity(session.remote.device.name, session.remote.name);
  return session.place.kind === "cloud"
    ? `${session.agent}:${session.place.id}`
    : session.id !== undefined
      ? `${session.agent}:${session.id}`
      : processIdentity(session);
}

export const remoteIdentity = (remote: string, name: string) => `${remote}/${name}`;

/**
 * A session named by its process. It is the only name a session has before its provider gives it an id, and the
 * one `kiln msg spawn` returns for a Codex run that ended or hung before starting its thread, so it keeps naming that run
 * once the id is known.
 */
export function processIdentity(session: Pick<Session, "agent" | "pid" | "startedAt">): string {
  return `${session.agent}:${session.pid}:${session.startedAt}`;
}

/**
 * When a process started, in clock ticks after boot: field 22 of its stat. With the pid it names one process, since a
 * pid the kernel hands out again belongs to a process that started later. Undefined once the process is gone.
 */
export function processStartTicks(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name is parenthesised and may contain spaces; the start time is the 20th field after it.
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  } catch {
    return undefined;
  }
}

/**
 * When a process started, in ms since the epoch, from its start in clock ticks after boot. The mtime of `/proc/<pid>` is
 * not its start: it is when the kernel last made that directory's inode, which it drops and makes again under memory
 * pressure, so it moves. The kernel counts these ticks in USER_HZ, 100 a second on every Linux ABI, after the boot time
 * in the `btime` line of /proc/stat. That is read on each call rather than kept, as a step of the wall clock moves it, so
 * every process computes the same start for a pid at the same moment. Undefined once the process is gone.
 */
export function processStartedAt(pid: number): number | undefined {
  const ticks = processStartTicks(pid);
  if (ticks === undefined || Number.isNaN(ticks)) return undefined;
  let booted: number;
  try {
    booted = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
  } catch {
    return undefined;
  }
  return Number.isFinite(booted) ? booted * 1_000 + ticks * 10 : undefined;
}

/** Alternate names that remain valid after a provider assigns its own session id. */
export function sessionAliases(session: Session): string[] {
  if (session.remote) {
    const { aliases, device } = session.remote;
    return aliases?.map((alias) => remoteIdentity(device.name, alias)) ?? [];
  }
  const process = session.pid === undefined ? undefined : processIdentity(session);
  return process && process !== sessionIdentity(session) ? [process] : [];
}

/** Whether `name` names this session: its identity, or the process name it went by before its id was known. */
export function answersTo(session: Session, name: string): boolean {
  return sessionIdentity(session) === name || sessionAliases(session).includes(name);
}

/** Where the agent works, for display and grouping; opening and resuming use `cwd`. */
export function sessionDirectory(session: Session): string {
  return session.workdir ?? session.cwd;
}

/** Resolved repositories by directory, rechecked after `repositoryTtlMs` so a new repository or worktree is picked up. */
const repositories = new Map<string, { repository: string; at: number }>();
const repositoryNames = new Map<string, { name: string; at: number }>();
const repositoryTtlMs = 30_000;

/**
 * The main repository a session works in, for project groups: a linked worktree resolves to the checkout
 * that owns it. A directory outside git is its own project.
 */
export function sessionRepository(session: Session): string {
  if (session.remote) return session.remote.repository;
  const now = Date.now();
  const directory = sessionDirectory(session);
  const cached = repositories.get(directory);
  if (cached && now - cached.at < repositoryTtlMs) return cached.repository;
  const repository = mainCheckout(directory) ?? directory;
  repositories.set(directory, { repository, at: now });
  return repository;
}

/** Use the Git remote name when available. Paths reported by other computers belong to their filesystems. */
export function sessionRepositoryLabel(session: Session): string {
  const repository = sessionRepository(session);
  const fallback = basename(repository) || repository;
  if (session.remote) return fallback;
  const now = Date.now();
  const directory = sessionDirectory(session);
  const cached = repositoryNames.get(directory);
  if (cached && now - cached.at < repositoryTtlMs) return cached.name;
  const name = remoteRepositoryName(directory) ?? fallback;
  repositoryNames.set(directory, { name, at: now });
  return name;
}

/** The checkout holding `cwd` and its git directory; a linked worktree's `.git` is a file pointing at it. */
function gitCheckout(cwd: string): { dir: string; gitDir: string } | undefined {
  for (let dir = cwd; dir !== dirname(dir); dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    if (!existsSync(dotGit)) continue;
    if (!statSync(dotGit).isFile()) return { dir, gitDir: dotGit };
    return {
      dir,
      gitDir: resolve(
        dir,
        readFileSync(dotGit, "utf8")
          .replace(/^gitdir:\s*/, "")
          .trim(),
      ),
    };
  }
  return undefined;
}

function mainCheckout(cwd: string): string | undefined {
  try {
    const checkout = gitCheckout(cwd);
    if (!checkout) return undefined;
    const commondir = join(checkout.gitDir, "commondir");
    // Linked worktrees share the git directory that holds `worktrees`; git names a repository after it.
    const common = existsSync(commondir)
      ? resolve(checkout.gitDir, readFileSync(commondir, "utf8").trim())
      : existsSync(join(checkout.gitDir, "worktrees"))
        ? checkout.gitDir
        : undefined;
    // Without linked worktrees (a submodule, a plain checkout) the checkout is its own repository.
    if (!common) return checkout.dir;
    return basename(common) === ".git" ? dirname(common) : common;
  } catch {
    // An unreadable repository groups by its directory.
    return undefined;
  }
}

/** A repository's name from its `origin` remote, else its first remote, else undefined. */
function remoteRepositoryName(cwd: string): string | undefined {
  try {
    const checkout = gitCheckout(cwd);
    if (!checkout) return undefined;
    const common = join(checkout.gitDir, "commondir");
    const config = readFileSync(
      join(
        existsSync(common) ? resolve(checkout.gitDir, readFileSync(common, "utf8").trim()) : checkout.gitDir,
        "config",
      ),
      "utf8",
    );
    const remotes = [...config.matchAll(/\[remote "([^"]+)"\]([\s\S]*?)(?=\n\[|$)/g)];
    const remote = remotes.find(([, name]) => name === "origin") ?? remotes[0];
    const url = remote?.[2].match(/^\s*url\s*=\s*(.+?)\s*$/m)?.[1];
    if (!url) return undefined;
    const cleaned = url.replace(/\/+$/, "").replace(/\.git$/, "");
    return cleaned.split(/[/:]/).at(-1) || undefined;
  } catch {
    return undefined;
  }
}

export function gitBranch(cwd: string): string | undefined {
  try {
    const checkout = gitCheckout(cwd);
    if (!checkout) return undefined;
    const head = readFileSync(join(checkout.gitDir, "HEAD"), "utf8").trim();
    return head.startsWith("ref: refs/heads/") ? head.slice("ref: refs/heads/".length) : head.slice(0, 7);
  } catch {
    // An unreadable repository just has no branch to show.
    return undefined;
  }
}

export type Discovered = {
  sessions: Session[];
  /** Why the list may be out of date, in words safe to show; empty when it is not. */
  problem: string;
  /** Some rows are the last successful ones rather than a fresh observation. */
  stale: boolean;
  /** Set when a running session may be absent from the list, so absence proves nothing. */
  missing?: Missing;
  /** Local observation state when remote devices also contribute to the list. */
  native?: { problem: string; stale: boolean; missing?: Missing };
};

/** Why a running session may be absent from a list, and the one agent whose sessions those are, when it is one. */
export type Missing = { reason: string; agent?: Agent };

/** A discovery failure whose reason can be shown to the caller. */
export class SessionDiscoveryUnavailable extends Error {}

/**
 * While a source is failing, keep its last rows with their activity unknown rather than dropping or guessing. A source
 * that lists only part of its rows returns them with its own problem.
 */
export function keepLast<A extends unknown[]>(
  load: (...args: A) => Promise<Session[] | Omit<Discovered, "stale">>,
  name: string,
): (...args: A) => Promise<Discovered> {
  let last: Session[] = [];
  return async (...args) => {
    try {
      const found = await load(...args);
      last = Array.isArray(found) ? found : found.sessions;
      return {
        sessions: last,
        problem: Array.isArray(found) ? "" : found.problem,
        stale: false,
        missing: Array.isArray(found) ? undefined : found.missing,
      };
    } catch (error) {
      const reason = error instanceof SessionDiscoveryUnavailable ? error.message : undefined;
      return {
        sessions: last.map((session) =>
          session.place.kind === "cloud" ? session : { ...session, activity: undefined, turnEnded: undefined },
        ),
        problem: reason ?? `${name} unavailable; showing the last successful list`,
        stale: true,
        missing: { reason: reason ?? `${name} failed` },
      };
    }
  };
}

/** A terminal kiln cannot reach is not listed; a child under it is listed at the top level instead. */
export function openable(session: Session): boolean {
  return session.place.kind !== "elsewhere";
}

/**
 * Every source of sessions, merged into one list. Each source fails on its own: the others stay
 * live, and the failed one keeps its last rows. The TUI and the phone server each hold one.
 */
export function discovery(remoteRefreshMs = 5_000, remoteFirstMs = 1_000) {
  const observed = keepLast(async (kitty: boolean, transcripts: TranscriptMode) => {
    const { listNativeSessions } = await import("./native-sessions");
    return listNativeSessions({ kitty, transcripts });
  }, "Native session discovery");
  const remote = remoteSources(remoteRefreshMs, remoteFirstMs);
  return async ({
    remotes = [],
    cloud = false,
    claudeCloud = false,
    nebula = false,
    kitty = true,
    transcripts = "full",
    accounts = [],
    defaultsOff,
  }: {
    cloud?: boolean;
    claudeCloud?: boolean;
    nebula?: boolean;
    kitty?: boolean;
    transcripts?: TranscriptMode;
    remotes?: readonly Remote[];
  } & Partial<Routing> = {}): Promise<Discovered> => {
    const [seen, devices] = await Promise.all([observed(kitty, transcripts), remote(remotes)]);
    const clouds = [
      ...(cloud && claudeCloud ? [claudeCloudSnapshot({ accounts, defaultsOff })] : []),
      ...(cloud && nebula ? [nebulaRunsSnapshot()] : []),
    ];
    const merged = withoutListedRuns(
      [...seen.sessions, ...[...clouds, ...devices].flatMap((snapshot) => snapshot.sessions)]
        // Without the kitty lookup a kitty window reads as elsewhere, so only a full lookup can tell.
        .filter((session) => !kitty || openable(session)),
    ).sort((left, right) => left.cwd.localeCompare(right.cwd) || left.startedAt - right.startedAt);
    return {
      sessions: withSubagentActivity(
        nestSessions([...new Map(merged.map((session) => [sessionIdentity(session), session])).values()]),
      ),
      problem: [seen.problem, ...[...clouds, ...devices].map((snapshot) => snapshot.problem)]
        .filter(Boolean)
        .join(" · "),
      stale: seen.stale || devices.some((snapshot) => snapshot.stale),
      missing: seen.missing ?? devices.find((snapshot) => snapshot.missing)?.missing,
      native: devices.length ? { problem: seen.problem, stale: seen.stale, missing: seen.missing } : undefined,
    };
  };
}

/**
 * One observation, for callers that would rather fail than show a stale list. A caller that acts on stopped sessions
 * passes `withStopped`, so a list missing them fails too rather than reading as none stopped. One that reads a name's
 * absence as the session being gone passes `whole`, so a list a running session may be missing from fails as well.
 */
export async function listSessions(
  options: Parameters<ReturnType<typeof discovery>>[0] = {},
  withStopped = false,
  whole = false,
): Promise<Session[]> {
  const found = await discovery(undefined, 5_000)(options);
  const local = found.native ?? found;
  if (whole && local.missing) throw new Error(local.missing.reason);
  if (local.stale || (withStopped && local.problem)) throw new Error(local.problem);
  return found.sessions;
}

/** Provider relationships survive daemon execution, where children have no terminal PID. */
export function sessionParents(sessions: readonly Session[], includeForks = false): Map<Session, Session | undefined> {
  const ids = new Map<string, Session[]>();
  const pids = new Map<number, Session[]>();
  const identities = new Map<string, Session[]>();
  for (const session of sessions) {
    if (session.id !== undefined) {
      const key = `${session.remote?.device.name ?? ""}:${session.agent}:${session.id}`;
      const group = ids.get(key) ?? [];
      group.push(session);
      ids.set(key, group);
    }
    if (session.pid !== undefined) {
      const group = pids.get(session.pid) ?? [];
      group.push(session);
      pids.set(session.pid, group);
    }
    const identity = sessionIdentity(session);
    const group = identities.get(identity) ?? [];
    group.push(session);
    identities.set(identity, group);
  }
  const parents = new Map<Session, Session | undefined>();
  for (const session of sessions) {
    const recorded =
      session.spawnParent === undefined
        ? undefined
        : identities.get(session.spawnParent)?.find((parent) => parent !== session);
    const source = session.parentSessionId ?? (includeForks ? session.forkedFromId : undefined);
    const provider =
      source === undefined
        ? undefined
        : ids
            .get(`${session.remote?.device.name ?? ""}:${session.parentSessionAgent ?? session.agent}:${source}`)
            ?.find((parent) => parent !== session);
    const process =
      session.parentSessionPid === undefined
        ? undefined
        : pids.get(session.parentSessionPid)?.find((parent) => parent !== session);
    // A recorded parent is authoritative even when it has gone; the child then lists at the top level.
    parents.set(session, session.spawnParent === undefined ? (provider ?? process) : recorded);
  }
  const valid = new Map<Session, boolean>();
  for (const session of sessions) {
    const path = new Set<Session>();
    let ancestor: Session | undefined = session;
    while (ancestor && !valid.has(ancestor) && !path.has(ancestor)) {
      path.add(ancestor);
      ancestor = parents.get(ancestor);
    }
    const accepted = ancestor === undefined || valid.get(ancestor) === true;
    for (const member of path) valid.set(member, accepted);
  }
  for (const session of sessions) if (!valid.get(session)) parents.set(session, undefined);
  return parents;
}

/** A fork is a sibling conversation for lifecycle and messaging, a child only for display. */
export function treeParents(sessions: readonly Session[]) {
  return sessionParents(sessions, true);
}

/** Keep children directly beneath their parent, preserving the order within each group. */
export function nestSessions(sessions: readonly Session[], parents = treeParents(sessions)): Session[] {
  const children = new Map<Session | undefined, Session[]>();
  for (const session of sessions) {
    const parent = parents.get(session);
    const group = children.get(parent) ?? [];
    group.push(session);
    children.set(parent, group);
  }
  const result: Session[] = [];
  const seen = new Set<Session>();
  const pending = [...(children.get(undefined) ?? [])].reverse();
  while (pending.length) {
    const session = pending.pop();
    if (!session || seen.has(session)) continue;
    seen.add(session);
    result.push(session);
    const descendants = children.get(session) ?? [];
    for (let index = descendants.length - 1; index >= 0; index--) {
      const child = descendants[index];
      if (child) pending.push(child);
    }
  }
  return result;
}

/**
 * A subagent is its own session with its own provider status, and its parent can end a turn while it
 * runs. A parent that reports idle while a live descendant is working is still working. A descendant that
 * needs input says so itself, and a Codex thread that hit an error reads as waiting, so neither holds it.
 */
export function withSubagentActivity(sessions: readonly Session[]): Session[] {
  const parents = sessionParents(sessions);
  const busy = new Set<Session>();
  for (const session of sessions) {
    if (session.remote || session.lifecycle || session.activity !== "working") continue;
    for (let parent = parents.get(session); parent && !busy.has(parent); parent = parents.get(parent)) busy.add(parent);
  }
  return sessions.map((session) =>
    busy.has(session) && session.activity === "idle" ? { ...session, activity: "working", turnEnded: true } : session,
  );
}

/** The status bar's right side: only the counts that are non-zero, working first. */
export function summarise(sessions: readonly Session[]): string {
  const count = (activity: Activity) => sessions.filter((session) => session.activity === activity).length;
  const parts = (["working", "waiting", "idle"] as const).flatMap((activity) =>
    count(activity) ? [`${count(activity)} ${activity}`] : [],
  );
  return parts.length ? parts.join(" · ") : `${sessions.length} sessions`;
}
