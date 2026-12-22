import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findClaudeTranscript } from "./claude-inbox";
import { type Agent, gitBranch, processIdentity, processStartTicks, type Session, sessionIdentity } from "./sessions";
import { endedPane } from "./tmux";

/** A terminal session as it was last seen running, kept so a restart does not lose it. */
export type Saved = {
  agent: Agent;
  id: string;
  cwd: string;
  title?: string;
  /** The kiln id of the session that started this one with `kiln msg spawn`. */
  parent?: string;
  startedAt: number;
  lastActiveAt?: number;
  /** The boot and process it was last seen in; a Codex daemon thread has no process of its own. */
  boot: string;
  pid?: number;
  /** When its process was first found gone during that boot. */
  goneAt?: number;
  /**
   * The pid and start time of the kiln tmux server it last ran in. kiln's server never exits on its own (`exit-empty
   * off`), so a session whose server is gone was cut off with it, as an OOM kill leaves it, with no pane to read an exit from.
   */
  server?: number;
  serverStart?: number;
  /** tmux's id for the pane it last ran in on that server, which a respawn keeps and no other pane there takes. */
  paneId?: string;
  /** The tmux session `kiln msg spawn` started it in, so its exit hook can name it. */
  pane?: string;
  /** Its spawn bound the exit hook and watcher to this run's start time; an older kiln's hooks name no run. */
  runBound?: boolean;
  /** The account `kiln msg spawn` started it on, when its agent has several. */
  account?: string;
  /** The prompt its spawn was given, kept so a run that stops on a usage limit can be restarted with it. */
  brief?: string;
  handoffReceipt?: string;
  /** Prior session IDs Kiln replaced on quota failover, separated by commas. */
  replacedSessions?: string;
  continuationDigest?: string;
  /** Accounts this brief already ran out of allowance on, comma separated, so a restart never returns to one. */
  tried?: string;
  /** Its spawn started the agent's full terminal UI, which stays open after a turn, rather than a headless run. */
  interactive?: boolean;
  /** The Claude config home its spawn ran it with, recorded then since a later reporter runs in another environment. */
  claudeHome?: string;
};

/**
 * A shutdown ends the agents moments before it ends kiln, so a process that vanishes is only taken as
 * closed once kiln has outlived it by this long.
 */
const closedAfterMs = 120_000;

/**
 * A system shutdown on a loaded machine can take several minutes: agents exit while kiln's tmux server is still up,
 * so reconcile sees a top-level conversation gone before the boot ends. Its row stays hidden, as every same-boot gone
 * row does, for this long after goneAt so the next boot inside that window can offer it again. Children keep
 * closedAfterMs because their parent decides whether to run them.
 */
const shutdownGoneMs = 15 * 60_000;

const statePath = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "sessions.sqlite");

const key = (item: { agent: Agent; id?: string }) => `${item.agent}:${item.id}`;

let boot: string | undefined;

/** The kernel's id for this boot; without one nothing is saved, since a restart could not be told from a close. */
function bootId(): string | undefined {
  try {
    boot ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    // Not Linux.
  }
  return boot || undefined;
}

const databases = new Map<string, Database>();

/** The list, the phone server and `kiln status` all write here, so every change is one transaction. */
function open(path: string): Database {
  let db = databases.get(path);
  if (!db) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    db = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS sessions (agent TEXT NOT NULL, id TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT, startedAt REAL NOT NULL, lastActiveAt REAL, boot TEXT NOT NULL, pid INTEGER, goneAt REAL, parent TEXT, pane TEXT, runBound INTEGER, account TEXT, brief TEXT, handoffReceipt TEXT, replacedSessions TEXT, continuationDigest TEXT, tried TEXT, interactive INTEGER, claudeHome TEXT, server INTEGER, serverStart INTEGER, paneId TEXT, PRIMARY KEY (agent, id)); CREATE TABLE IF NOT EXISTS closed (boot TEXT NOT NULL, server INTEGER NOT NULL, serverStart INTEGER NOT NULL, pane TEXT NOT NULL, PRIMARY KEY (boot, server, serverStart, pane)); CREATE TABLE IF NOT EXISTS orchestrator (slot INTEGER PRIMARY KEY CHECK (slot = 1), identity TEXT, pane TEXT, agent TEXT, account TEXT, startedAt REAL NOT NULL);",
    );
    // Read and alter inside one immediate transaction, so two processes opening an old database at once
    // cannot both see a column missing and the second fail adding it.
    const added: [string, string][] = [
      ["parent", "TEXT"],
      ["pane", "TEXT"],
      ["runBound", "INTEGER"],
      ["account", "TEXT"],
      ["brief", "TEXT"],
      ["handoffReceipt", "TEXT"],
      ["replacedSessions", "TEXT"],
      ["continuationDigest", "TEXT"],
      ["tried", "TEXT"],
      ["interactive", "INTEGER"],
      ["claudeHome", "TEXT"],
      ["server", "INTEGER"],
      ["serverStart", "INTEGER"],
      ["paneId", "TEXT"],
    ];
    const created = db;
    const migrate = created.transaction(() => {
      const columns = new Set(
        created
          .query<{ name: string }, []>("PRAGMA table_info(sessions)")
          .all()
          .map((column) => column.name),
      );
      for (const [name, type] of added)
        if (!columns.has(name)) created.exec(`ALTER TABLE sessions ADD COLUMN ${name} ${type}`);
    });
    migrate.immediate();
    databases.set(path, db);
  }
  return db;
}

type Row = { [Field in keyof Required<Saved>]: Saved[Field] | null };

function read(db: Database): Saved[] {
  return db.query<Row, []>("SELECT * FROM sessions ORDER BY agent, id").all().map(fromRow);
}

function fromRow(row: Row): Saved {
  return {
    ...(row as Saved),
    title: row.title ?? undefined,
    parent: row.parent ?? undefined,
    lastActiveAt: row.lastActiveAt ?? undefined,
    pid: row.pid ?? undefined,
    goneAt: row.goneAt ?? undefined,
    pane: row.pane ?? undefined,
    runBound: row.runBound ? true : undefined,
    account: row.account ?? undefined,
    brief: row.brief ?? undefined,
    handoffReceipt: row.handoffReceipt ?? undefined,
    replacedSessions: row.replacedSessions ?? undefined,
    continuationDigest: row.continuationDigest ?? undefined,
    tried: row.tried ?? undefined,
    interactive: row.interactive ? true : undefined,
    claudeHome: row.claudeHome ?? undefined,
    server: row.server ?? undefined,
    serverStart: row.serverStart ?? undefined,
    paneId: row.paneId ?? undefined,
  };
}

/**
 * The kiln tmux pane a run was in: the boot, its server's pid and start time, and tmux's id for the pane, which no other
 * pane takes while that server runs. Close evidence is keyed by it, so it names one pane for good.
 */
const paneKey = (item: { boot: string; server: number; serverStart: number; pane: string }) =>
  `${item.boot} ${item.server} ${item.serverStart} ${item.pane}`;

const savedPaneKey = (item: Saved) =>
  item.server === undefined || item.serverStart === undefined || item.paneId === undefined
    ? undefined
    : paneKey({ boot: item.boot, server: item.server, serverStart: item.serverStart, pane: item.paneId });

/**
 * A top-level conversation its provider can resume: an agent in a terminal, or a thread loaded in the Codex
 * daemon, which is how a Codex terminal using the daemon is listed. Claude keeps its own background jobs.
 * The id becomes a command argument, so one that could read as a flag is not saved.
 */
function resumable(session: Session): session is Session & { id: string } {
  const kind = session.place.kind;
  return (
    session.id !== undefined &&
    /^[A-Za-z0-9][\w.-]*$/.test(session.id) &&
    session.parentSessionPid === undefined &&
    session.parentSessionId === undefined &&
    // An OpenCode `thread` is a conversation in its service with no terminal, which is how a finished `opencode run`
    // is listed; only a Codex thread stands for a terminal.
    ((kind === "thread" && session.agent === "codex") ||
      (session.pid !== undefined && (kind === "kiln" || kind === "kitty" || kind === "elsewhere")))
  );
}

/**
 * Bring the saved list up to date with one observation. A running session is saved under this boot. One
 * whose process is gone in the same boot was closed and is dropped; one from an earlier boot was cut off
 * by the restart, and stays as a stopped row until it is seen running again or forgotten. A top-level row whose spawn
 * pane `paneCutOff` finds dead on a failed or killed agent was cut off in this boot, as an OOM kill leaves it when nothing reaped the pane,
 * and is stopped too, as is one whose kiln tmux server has since gone. `kiln` names the server running now and the id of
 * the pane each listed process on it runs in, by pid. A row whose conversation its provider lists as finished, whose conversation
 * `hasConversation` cannot find, or whose run `closed` finds ended cleanly in its pane, is dropped: there is nothing a
 * restart cut off to resume. A gone row whose pane `paneKept` still finds stays until its exit report reaps that pane.
 */
export function reconcile(
  saved: readonly Saved[],
  sessions: readonly Session[],
  boot: string,
  now: number,
  alive: (pid: number) => boolean,
  started: (pid: number) => number | undefined,
  hasConversation: (item: Saved) => boolean = () => true,
  paneCutOff: (pane: string) => boolean = () => false,
  paneKept: (pane: string) => boolean = () => false,
  kiln?: { server: number; paneIds: ReadonlyMap<number, string> },
  closed: (item: Saved) => boolean = () => false,
): { saved: Saved[]; stopped: Session[] } {
  const serverStart = kiln === undefined ? undefined : started(kiln.server);
  const serverGone = (item: Saved) =>
    item.server !== undefined && (!alive(item.server) || started(item.server) !== item.serverStart);
  const next = new Map<string, Saved>();
  const previous = new Map(saved.map((item) => [key(item), item]));
  for (const session of sessions.filter(resumable)) {
    // A spawned Codex run is recorded by its process until its thread id is known; its row moves to that id here.
    const thread = previous.get(key(session));
    const processRow = previous.get(processIdentity(session));
    // Discovery can save a bare thread before its spawn saves the process row. Only the matching
    // launch may supply the receipt and parent, even when both rows exist.
    const sameRun = (item: Saved) =>
      item.boot === boot && item.pid === session.pid && item.startedAt === session.startedAt;
    const launch =
      processRow &&
      sameRun(processRow) &&
      (!thread || (session.place.kind === "kiln" && processRow.pane === session.place.name))
        ? processRow
        : undefined;
    const recorded = launch ?? thread;
    const continuation = recorded && sameRun(recorded) ? recorded : undefined;
    // A listing is taken before it is written, and a resumed agent can quit in between, after its failed resume put the
    // earlier boot's row back, and its pid can go to another process. Only the process listed, still running, takes that
    // row over.
    if (
      recorded &&
      recorded.boot !== boot &&
      session.pid !== undefined &&
      (!alive(session.pid) || session.processStart === undefined || started(session.pid) !== session.processStart)
    )
      continue;
    next.set(key(session), {
      agent: session.agent,
      id: session.id,
      cwd: session.cwd,
      title: session.title ?? recorded?.title,
      parent: session.spawnParent ?? recorded?.parent,
      // A spawned run's exit hook and watcher are bound to the start time its spawn recorded, so a row keeps it while
      // the run is in its pane; the listing reads the process's own start time, which a resume elsewhere starts anew.
      startedAt:
        recorded?.pane && session.place.kind === "kiln" && session.place.name === recorded.pane
          ? recorded.startedAt
          : session.startedAt,
      lastActiveAt: session.lastActiveAt,
      boot,
      pid: session.pid,
      goneAt: undefined,
      pane: recorded?.pane,
      runBound: recorded?.runBound,
      // What its spawn recorded for a restart on another account, or what this run's environment names.
      account: session.account ?? recorded?.account,
      brief: recorded?.brief,
      handoffReceipt: recorded?.handoffReceipt,
      replacedSessions: continuation?.replacedSessions,
      continuationDigest: continuation?.continuationDigest,
      tried: recorded?.tried,
      interactive: recorded?.interactive,
      claudeHome: recorded?.claudeHome,
      ...(session.place.kind === "kiln" && kiln !== undefined
        ? {
            server: kiln.server,
            serverStart,
            paneId: session.pid === undefined ? undefined : kiln.paneIds.get(session.pid),
          }
        : {}),
    });
  }
  const running = new Set([...next.values()].map((item) => item.pid));
  const listed = new Set(sessions.filter((session) => session.id !== undefined).map(key));
  // A finished Claude background job is listed with its lifecycle; its provider keeps it, and a restart did not stop it.
  const finished = new Set(
    sessions.filter((session) => session.place.kind === "job" && session.lifecycle !== undefined).map(key),
  );
  const cutOff = new Set<string>();
  for (const item of saved) {
    if (next.has(key(item)) || finished.has(key(item))) continue;
    // A child outlives its process when its provider still lists it, as an `opencode run` does, and keeps its parent.
    if (item.parent && listed.has(key(item))) {
      next.set(key(item), { ...item, boot, goneAt: undefined });
      continue;
    }
    // A restart cut off a top-level session, which comes back stopped. A child belongs to the agent that started it,
    // which decides whether to run it again; a finished `opencode run` revived as an interactive session would carry on
    // editing a worktree its parent has since moved on from, so a child from an earlier boot is dropped.
    if (item.boot !== boot) {
      if (!item.parent && hasConversation(item) && !closed(item)) next.set(key(item), item);
    }
    // A running process under a new id started another conversation; the old one is not what a restart would lose.
    else if (item.pid !== undefined && running.has(item.pid)) continue;
    // A listing that failed says nothing about a process that is still there.
    else if (item.pid !== undefined && alive(item.pid)) next.set(key(item), { ...item, goneAt: undefined });
    // A row found gone while its server still ran was closed, whatever happens to that server later.
    else if (
      !item.parent &&
      hasConversation(item) &&
      !closed(item) &&
      ((item.goneAt === undefined && serverGone(item)) || (item.pane !== undefined && paneCutOff(item.pane)))
    ) {
      cutOff.add(key(item));
      next.set(key(item), item);
    }
    // A pane kept after its process exited waits for the exit hook or watcher, which reports from this record and then
    // reaps the pane. Dropping the record first leaves the report with nothing to read and the dead pane open for good.
    else if (item.pane !== undefined && paneKept(item.pane))
      next.set(key(item), { ...item, goneAt: item.goneAt ?? now });
    else if (
      now - (item.goneAt ?? now) <
      (!item.parent && hasConversation(item) && !closed(item) ? shutdownGoneMs : closedAfterMs)
    )
      next.set(key(item), { ...item, goneAt: item.goneAt ?? now });
  }
  const kept = [...next.values()].sort((left, right) => (key(left) < key(right) ? -1 : 1));
  return {
    saved: kept,
    stopped: kept
      .filter((item) => (item.boot !== boot || cutOff.has(key(item))) && !listed.has(key(item)))
      .map((item) => ({
        agent: item.agent,
        id: item.id,
        title: item.title,
        cwd: item.cwd,
        startedAt: item.startedAt,
        lastActiveAt: item.lastActiveAt,
        lifecycle: "stopped" as const,
        branch: gitBranch(item.cwd),
        ...(item.account === undefined ? {} : { account: item.account }),
        place: { kind: "saved" as const },
      })),
  };
}

/** Columns are named, so a state file a newer kiln gave more columns still takes this kiln's rows. */
function insert(db: Database, item: Saved): void {
  db.query(
    "INSERT INTO sessions (agent, id, cwd, title, startedAt, lastActiveAt, boot, pid, goneAt, parent, pane, runBound, account, brief, handoffReceipt, replacedSessions, continuationDigest, tried, interactive, claudeHome, server, serverStart, paneId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    item.agent,
    item.id,
    item.cwd,
    item.title ?? null,
    item.startedAt,
    item.lastActiveAt ?? null,
    item.boot,
    item.pid ?? null,
    item.goneAt ?? null,
    item.parent ?? null,
    item.pane ?? null,
    item.runBound ? 1 : null,
    item.account ?? null,
    item.brief ?? null,
    item.handoffReceipt ?? null,
    item.replacedSessions ?? null,
    item.continuationDigest ?? null,
    item.tried ?? null,
    item.interactive ? 1 : null,
    item.claudeHome ?? null,
    item.server ?? null,
    item.serverStart ?? null,
    item.paneId ?? null,
  );
}

/** Whether the provider still has a saved row's conversation to resume. Only Claude's is checked, by its transcript. */
function savedConversation(item: Saved): boolean {
  return item.agent !== "claude" || findClaudeTranscript(item.id, item.cwd) !== undefined;
}

/**
 * Save what is running and return the sessions a restart stopped. `kiln` is kiln's tmux server, when it runs: its pid
 * and the id of the pane each listed process in it runs in, by pid. `panes` names every pane on kiln's server; undefined
 * when tmux did not answer, and a listing that could not see the panes cannot tell a pane's session from one elsewhere or
 * a kept pane from a gone one, so it is not saved. Throws when the state file cannot be used.
 */
export function restartStopped(
  sessions: readonly Session[],
  panes: ReadonlySet<string> | undefined,
  path = statePath(),
  kiln?: { server: number; paneIds: ReadonlyMap<number, string> },
): Session[] {
  const boot = bootId();
  if (!boot) return [];
  const db = open(path);
  return db
    .transaction(() => {
      const before = read(db);
      const closed = new Set(
        db
          .query<{ boot: string; server: number; serverStart: number; pane: string }, []>("SELECT * FROM closed")
          .all()
          .map(paneKey),
      );
      const result = reconcile(
        before,
        sessions,
        boot,
        Date.now(),
        (pid) => existsSync(`/proc/${pid}`),
        processStartTicks,
        savedConversation,
        // An agent that exits with status 0 quit on its own, as a person closing it leaves it.
        (pane) => (endedPane(pane)?.status ?? 0) !== 0,
        (pane) => panes?.has(pane) ?? true,
        kiln,
        (item) => closed.has(savedPaneKey(item) ?? ""),
      );
      if (panes && JSON.stringify(result.saved) !== JSON.stringify(before)) {
        db.exec("DELETE FROM sessions");
        for (const item of result.saved) insert(db, item);
        // A listing taken in this boot can still write a row for a pane closed meanwhile, so only an earlier boot's
        // evidence that no row names is dropped.
        db.query(
          "DELETE FROM closed WHERE boot != ? AND NOT EXISTS (SELECT 1 FROM sessions WHERE sessions.boot = closed.boot AND sessions.server = closed.server AND sessions.serverStart = closed.serverStart AND sessions.paneId = closed.pane)",
        ).run(boot);
      }
      return result.stopped;
    })
    .immediate();
}

/** Record a child started by `kiln msg spawn`, so its parent survives process ancestry and daemon lookup. */
export function recordSpawn(
  item: {
    agent: Agent;
    id: string;
    cwd: string;
    title?: string;
    parent?: string;
    startedAt: number;
    pid?: number;
    pane?: string;
    runBound?: boolean;
    account?: string;
    brief?: string;
    handoffReceipt?: string;
    replacedSessions?: string;
    continuationDigest?: string;
    tried?: string;
    interactive?: boolean;
    claudeHome?: string;
    /** The pid of the kiln tmux server its pane is on, so a server that dies before discovery reads the run cuts it off. */
    server?: number;
    /** tmux's id for that pane, which its close evidence names. */
    paneId?: string;
  },
  path = statePath(),
): boolean {
  try {
    open(path)
      .query(
        "INSERT INTO sessions (agent, id, cwd, title, startedAt, lastActiveAt, boot, pid, goneAt, parent, pane, runBound, account, brief, handoffReceipt, replacedSessions, continuationDigest, tried, interactive, claudeHome, server, serverStart, paneId) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(agent, id) DO UPDATE SET cwd = excluded.cwd, title = excluded.title, startedAt = excluded.startedAt, boot = excluded.boot, pid = excluded.pid, goneAt = NULL, parent = excluded.parent, pane = COALESCE(excluded.pane, sessions.pane), runBound = COALESCE(excluded.runBound, sessions.runBound), account = COALESCE(excluded.account, sessions.account), brief = COALESCE(excluded.brief, sessions.brief), handoffReceipt = COALESCE(excluded.handoffReceipt, sessions.handoffReceipt), replacedSessions = CASE WHEN excluded.pid = sessions.pid AND excluded.startedAt = sessions.startedAt AND excluded.boot = sessions.boot THEN COALESCE(excluded.replacedSessions, sessions.replacedSessions) ELSE excluded.replacedSessions END, continuationDigest = CASE WHEN excluded.pid = sessions.pid AND excluded.startedAt = sessions.startedAt AND excluded.boot = sessions.boot THEN COALESCE(excluded.continuationDigest, sessions.continuationDigest) ELSE excluded.continuationDigest END, tried = COALESCE(excluded.tried, sessions.tried), interactive = excluded.interactive, claudeHome = COALESCE(excluded.claudeHome, sessions.claudeHome), server = excluded.server, serverStart = excluded.serverStart, paneId = excluded.paneId",
      )
      .run(
        item.agent,
        item.id,
        item.cwd,
        item.title ?? null,
        item.startedAt,
        bootId() ?? "",
        item.pid ?? null,
        item.parent ?? null,
        item.pane ?? null,
        item.runBound ? 1 : null,
        item.account ?? null,
        item.brief ?? null,
        item.handoffReceipt ?? null,
        item.replacedSessions ?? null,
        item.continuationDigest ?? null,
        item.tried ?? null,
        item.interactive ? 1 : null,
        item.claudeHome ?? null,
        item.server ?? null,
        (item.server === undefined ? undefined : processStartTicks(item.server)) ?? null,
        item.paneId ?? null,
      );
    return true;
  } catch {
    // The child still runs. The caller can report which metadata could not be saved.
    return false;
  }
}

/**
 * Record that the run in the pane `pane` (tmux's id for it) on the kiln tmux server `server` ended cleanly, as the
 * pane's `pane-exited` hook or a spawn's exit report finds it: the session there was closed, so a server that dies later
 * did not cut it off. It is kept apart from the rows a listing rewrites, so a listing taken before the exit cannot undo it,
 * and a later run is in another pane, which this does not name.
 */
export function recordClosed(pane: string, server: number, path = statePath()): void {
  const boot = bootId();
  const serverStart = processStartTicks(server);
  if (!boot || serverStart === undefined) return;
  try {
    open(path)
      .query("INSERT OR IGNORE INTO closed (boot, server, serverStart, pane) VALUES (?, ?, ?, ?)")
      .run(boot, server, serverStart, pane);
  } catch {
    // Without it, a server that dies later lists the session as stopped, which a person can forget.
  }
}

/**
 * Record a new parent for a child whose parent exited, so its later questions, turn ends and exit report go to the
 * session it was handed to.
 */
export function reparent(child: Session, parent: Session, path = statePath()): void {
  if (child.id === undefined) return;
  try {
    const { changes } = open(path)
      .query("UPDATE sessions SET parent = ? WHERE agent = ? AND id = ?")
      .run(sessionIdentity(parent), child.agent, child.id);
    if (changes) return;
  } catch {
    // An unreadable row is recorded afresh below.
  }
  recordSpawn(
    {
      agent: child.agent,
      id: child.id,
      cwd: child.cwd,
      title: child.title,
      parent: sessionIdentity(parent),
      startedAt: child.startedAt,
      pid: child.pid,
    },
    path,
  );
}

/** The spawn recorded for a tmux session, which its exit hook names after the child's process has gone. */
export function spawnRecord(pane: string, path = statePath()): Saved | undefined {
  try {
    return storedSpawnRecord(pane, path);
  } catch {
    // An unreadable state file only costs the exit report.
    return undefined;
  }
}

/**
 * The spawn recorded for a tmux session, as `spawnRecord` reads it, but throwing when the state cannot be read or there
 * is no state file, so a caller that would close the pane never takes a failed read for a run with no record.
 */
export function storedSpawnRecord(pane: string, path = statePath()): Saved | undefined {
  if (!existsSync(path)) throw new Error(`no session state at ${path}`);
  const row = open(path)
    .query<Row, [string]>("SELECT * FROM sessions WHERE pane = ? ORDER BY startedAt DESC LIMIT 1")
    .get(pane);
  return row ? fromRow(row) : undefined;
}

/**
 * Record the parent found for a child that has none recorded: by process ancestry, or by the session variable a
 * detached run inherited. Both need the child's process, and a headless run's session stays listed after it exits.
 */
export function rememberParents(sessions: readonly Session[], path = statePath()): void {
  const recorded = recordedSpawns(path);
  const byPid = new Map(sessions.flatMap((session) => (session.pid === undefined ? [] : [[session.pid, session]])));
  for (const session of sessions) {
    if (session.id === undefined || session.parentSessionId !== undefined) continue;
    if (recorded.has(sessionIdentity(session))) continue;
    const ancestor = session.parentSessionPid === undefined ? undefined : byPid.get(session.parentSessionPid);
    const parent =
      session.spawnParent ?? (ancestor?.id && ancestor !== session ? sessionIdentity(ancestor) : undefined);
    if (!parent) continue;
    recordSpawn(
      {
        agent: session.agent,
        id: session.id,
        cwd: session.cwd,
        title: session.title,
        parent,
        startedAt: session.startedAt,
        pid: session.pid,
      },
      path,
    );
  }
}

/** Each spawned child's recorded parent and title, by the child's kiln id. */
function recordedSpawns(path: string): Map<string, { parent?: string; title?: string }> {
  const recorded = new Map<string, { parent?: string; title?: string }>();
  try {
    if (existsSync(path))
      for (const row of open(path)
        .query<{ agent: Agent; id: string; parent: string | null; title: string | null }, []>(
          "SELECT agent, id, parent, title FROM sessions WHERE parent IS NOT NULL",
        )
        .all())
        recorded.set(`${row.agent}:${row.id}`, { parent: row.parent ?? undefined, title: row.title ?? undefined });
  } catch {
    // An unreadable state file only costs the recorded nesting.
  }
  return recorded;
}

/**
 * Mark the sessions whose parent `kiln msg spawn` recorded; that parent outranks process ancestry. A child the
 * provider does not title takes the title the spawn recorded.
 */
export function attachParents(sessions: readonly Session[], path = statePath()): Session[] {
  const recorded = recordedSpawns(path);
  return sessions.map((session) => {
    // A spawned Codex run is recorded by its process, before it has the thread id it is listed under.
    const spawn = recorded.get(sessionIdentity(session)) ?? recorded.get(processIdentity(session));
    if (!spawn) return session;
    return {
      ...session,
      spawnParent: spawn.parent ?? session.spawnParent,
      title: session.title ?? spawn.title,
    };
  });
}

/** The saved row for a conversation, so a failed resume can put it back as it was. */
export function savedRow(session: Pick<Session, "agent" | "id">, path = statePath()): Saved | undefined {
  try {
    if (session.id === undefined || !existsSync(path)) return undefined;
    return read(open(path)).find((item) => key(item) === key(session));
  } catch {
    // An unreadable state file has no row to put back.
    return undefined;
  }
}

/** The saved digest proves a launch capability without storing the capability itself. */
export const continuationDigest = (capability: string): string => createHash("sha256").update(capability).digest("hex");

/** Read quota provenance without mutating the host session database from an agent's sandbox. */
export function codexReplacedSessions(id: string, capability: string, path = statePath()): string[] {
  try {
    const db = new Database(path, { readonly: true, strict: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const row = db
        .query<{ replacedSessions: string }, [string, string, string]>(
          "SELECT replacedSessions FROM sessions WHERE agent = 'codex' AND id = ? AND continuationDigest = ? AND boot = ?",
        )
        .get(id, continuationDigest(capability), bootId() ?? "");
      return row?.replacedSessions?.split(",") ?? [];
    } finally {
      db.close();
    }
  } catch {
    // An older or inaccessible database cannot prove a replacement.
    return [];
  }
}

/** Put a saved row back, undoing a refresh that saw the conversation run for a moment and took it as resumed. */
export function restoreRow(item: Saved, path = statePath()): void {
  try {
    const db = open(path);
    db.transaction(() => {
      db.query("DELETE FROM sessions WHERE agent = ? AND id = ?").run(item.agent, item.id);
      insert(db, item);
    })();
  } catch {
    // A busy or unwritable state file costs the stopped row, as it does for every refresh.
  }
}

export function forget(session: Pick<Session, "agent" | "id">, path = statePath()): void {
  if (session.id !== undefined)
    open(path).query("DELETE FROM sessions WHERE agent = ? AND id = ?").run(session.agent, session.id);
}

/** Singleton binding to the persistent kiln orchestrator session so reopenings and processes share one session. */
export type OrchestratorBinding = {
  identity?: string;
  pane?: string;
  agent?: Agent;
  account?: string;
  startedAt: number;
};

type OrchestratorRow = {
  identity: string | null;
  pane: string | null;
  agent: Agent | null;
  account: string | null;
  startedAt: number;
};

function fromOrchestratorRow(row: OrchestratorRow): OrchestratorBinding {
  return {
    identity: row.identity ?? undefined,
    pane: row.pane ?? undefined,
    agent: row.agent ?? undefined,
    account: row.account ?? undefined,
    startedAt: row.startedAt,
  };
}

export function orchestratorBinding(path = statePath()): OrchestratorBinding | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const row = open(path)
      .query<OrchestratorRow, []>("SELECT identity, pane, agent, account, startedAt FROM orchestrator WHERE slot = 1")
      .get();
    return row ? fromOrchestratorRow(row) : undefined;
  } catch {
    return undefined;
  }
}

export function saveOrchestratorBinding(
  binding: OrchestratorBinding,
  expectedStartedAt?: number,
  path = statePath(),
): boolean {
  try {
    const db = open(path);
    const tx = db.transaction(() => {
      if (expectedStartedAt !== undefined) {
        const current = db.query<{ startedAt: number }, []>("SELECT startedAt FROM orchestrator WHERE slot = 1").get();
        if (!current || current.startedAt !== expectedStartedAt) return false;
      }
      db.query(
        "INSERT OR REPLACE INTO orchestrator (slot, identity, pane, agent, account, startedAt) VALUES (1, ?, ?, ?, ?, ?)",
      ).run(
        binding.identity ?? null,
        binding.pane ?? null,
        binding.agent ?? null,
        binding.account ?? null,
        binding.startedAt,
      );
      return true;
    });
    return tx.immediate();
  } catch {
    return false;
  }
}

/**
 * Atomically claim the orchestrator singleton slot before spawning so two concurrent opens never launch duplicates.
 * Rejects claiming when an active unresolved claim is still fresher than `staleBefore`, or when another owner changed
 * `startedAt` since the caller read `previousStartedAt`.
 */
export function claimOrchestratorBinding(
  next: OrchestratorBinding,
  previousStartedAt?: number,
  staleBefore = 0,
  path = statePath(),
): boolean {
  try {
    const db = open(path);
    const tx = db.transaction(() => {
      const existing = db
        .query<{ identity: string | null; pane: string | null; startedAt: number }, []>(
          "SELECT identity, pane, startedAt FROM orchestrator WHERE slot = 1",
        )
        .get();
      if (existing) {
        const freshUnresolvedClaim =
          existing.identity === null && existing.pane === null && existing.startedAt > staleBefore;
        if (freshUnresolvedClaim) return false;
        if (existing.startedAt !== previousStartedAt) return false;
      }
      db.query(
        "INSERT OR REPLACE INTO orchestrator (slot, identity, pane, agent, account, startedAt) VALUES (1, ?, ?, ?, ?, ?)",
      ).run(next.identity ?? null, next.pane ?? null, next.agent ?? null, next.account ?? null, next.startedAt);
      return true;
    });
    return tx.immediate();
  } catch {
    return false;
  }
}

export function clearOrchestratorBinding(expectedStartedAt?: number, path = statePath()): void {
  try {
    if (!existsSync(path)) return;
    const db = open(path);
    if (expectedStartedAt === undefined) db.query("DELETE FROM orchestrator WHERE slot = 1").run();
    else db.query("DELETE FROM orchestrator WHERE slot = 1 AND startedAt = ?").run(expectedStartedAt);
  } catch {
    // Ignore cleanup errors on a missing or busy state file.
  }
}

/**
 * Update the orchestrator binding when quota failover moves its pane or replaces its provider session.
 * Pass `null` for `pane` (or `identity`/`account`) to clear the stored column explicitly.
 */
export function rebindOrchestrator(
  match: { identity?: string; pane?: string },
  next: {
    identity?: string | null;
    pane?: string | null;
    agent?: Agent | null;
    account?: string | null;
    startedAt?: number;
  },
  path = statePath(),
): boolean {
  try {
    if (!existsSync(path)) return false;
    const db = open(path);
    const tx = db.transaction(() => {
      const row = db
        .query<OrchestratorRow, []>("SELECT identity, pane, agent, account, startedAt FROM orchestrator WHERE slot = 1")
        .get();
      if (!row) return false;
      const matchesIdentity = match.identity !== undefined && row.identity === match.identity;
      const matchesPane = match.pane !== undefined && row.pane === match.pane;
      if (!matchesIdentity && !matchesPane) return false;
      db.query(
        "INSERT OR REPLACE INTO orchestrator (slot, identity, pane, agent, account, startedAt) VALUES (1, ?, ?, ?, ?, ?)",
      ).run(
        next.identity === undefined ? row.identity : next.identity,
        next.pane === undefined ? row.pane : next.pane,
        next.agent === undefined ? row.agent : next.agent,
        next.account === undefined ? row.account : next.account,
        next.startedAt ?? row.startedAt,
      );
      return true;
    });
    return tx.immediate();
  } catch {
    return false;
  }
}
