import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { offlineTime } from "./offline-time";
import { type Remote, runRemote, Unreachable } from "./remotes";
import {
  agents,
  type Discovered,
  isFullName,
  listSessions,
  openable,
  remoteIdentity,
  type Session,
  sessionAliases,
  sessionIdentity,
  sessionParents,
  sessionRepository,
} from "./sessions";

export type RemoteSession = {
  device: Remote;
  name: string;
  repository: string;
  terminal?: string;
  aliases?: string[];
  /** When a computer that cannot be reached last answered; set once its last statuses are too old to stand. */
  offlineSince?: number;
};

type Row = Pick<
  Session,
  | "id"
  | "title"
  | "agent"
  | "forkedFromId"
  | "cwd"
  | "workdir"
  | "startedAt"
  | "lastActiveAt"
  | "activity"
  | "lifecycle"
  | "turnEnded"
  | "account"
  | "nebulaRun"
  | "branch"
> & { name: string; repository: string; parent?: string; terminal?: string; aliases?: string[] };

/** The device owns process discovery, status and parent links. Export only what a client needs to show and address. */
export async function localSessionRows(): Promise<Row[]> {
  const rows = (await listSessions({ transcripts: "snapshot" }, true, true)).filter(openable);
  const parents = sessionParents(rows);
  return rows.map((row) => {
    const parent = parents.get(row);
    return {
      name: sessionIdentity(row),
      aliases: sessionAliases(row),
      parent: parent ? sessionIdentity(parent) : undefined,
      terminal: row.place.kind === "kiln" ? row.place.name : undefined,
      repository: sessionRepository(row),
      id: row.id,
      forkedFromId: row.forkedFromId,
      title: row.title,
      agent: row.agent,
      cwd: row.cwd,
      workdir: row.workdir,
      startedAt: row.startedAt,
      lastActiveAt: row.lastActiveAt,
      activity: row.activity,
      lifecycle: row.lifecycle,
      turnEnded: row.turnEnded,
      account: row.account,
      nebulaRun: row.nebulaRun,
      branch: row.branch,
    };
  });
}

function decodeRows(text: string, device: Remote): Session[] {
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows)) throw new Error("expected a session list");
  return rows.map((row: Partial<Row> | null) => {
    if (
      !row?.agent ||
      !agents.includes(row.agent) ||
      typeof row.name !== "string" ||
      !row.name.startsWith(`${row.agent}:`) ||
      typeof row.cwd !== "string" ||
      !isAbsolute(row.cwd) ||
      typeof row.repository !== "string" ||
      !isAbsolute(row.repository) ||
      typeof row.startedAt !== "number" ||
      !Number.isFinite(row.startedAt)
    )
      throw new Error("invalid remote session");
    const activity =
      row.activity === "working" || row.activity === "waiting" || row.activity === "idle" ? row.activity : undefined;
    return {
      place: { kind: "remote" },
      remote: {
        device,
        name: row.name,
        aliases: Array.isArray(row.aliases)
          ? row.aliases.filter((alias) => typeof alias === "string" && alias.startsWith(`${row.agent}:`))
          : undefined,
        repository: row.repository,
        terminal: typeof row.terminal === "string" ? row.terminal : undefined,
      },
      spawnParent:
        typeof row.parent === "string" && isFullName(row.parent) ? remoteIdentity(device.name, row.parent) : undefined,
      forkedFromId: typeof row.forkedFromId === "string" ? row.forkedFromId : undefined,
      id: typeof row.id === "string" ? row.id : undefined,
      title: typeof row.title === "string" ? row.title : undefined,
      agent: row.agent,
      cwd: row.cwd,
      workdir: typeof row.workdir === "string" && isAbsolute(row.workdir) ? row.workdir : undefined,
      startedAt: row.startedAt,
      lastActiveAt: typeof row.lastActiveAt === "number" ? row.lastActiveAt : undefined,
      activity,
      lifecycle: row.lifecycle === "stopped" || row.lifecycle === "completed" ? row.lifecycle : undefined,
      turnEnded: row.turnEnded === true || undefined,
      account: typeof row.account === "string" ? row.account : undefined,
      nebulaRun: typeof row.nebulaRun === "string" ? row.nebulaRun : undefined,
      branch: typeof row.branch === "string" ? row.branch : undefined,
    };
  });
}

/** What `read` gives within `ms`, or undefined while it still runs. */
async function within<T>(read: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<undefined>((done) => {
        timer = setTimeout(() => done(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long a device's last statuses stand for it while it does not answer; after that an unreachable device shows offline and a slow or broken one shows unknown. */
const statusesKeptMs = 5 * 60_000;

type Answer = { at: number; sessions: Session[] };

const savedPath = (device: Remote) =>
  join(
    process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
    "kiln",
    "remote-sessions",
    `${Bun.hash(JSON.stringify(device)).toString(16)}.json`,
  );

/** The rows a device last gave any kiln here, so a list just opened shows them before the device answers. */
function savedAnswer(device: Remote): Answer | undefined {
  try {
    const { at, rows } = JSON.parse(readFileSync(savedPath(device), "utf8"));
    return typeof at === "number" ? { at, sessions: decodeRows(rows, device) } : undefined;
  } catch {
    // Never saved, or written by a kiln whose rows this one cannot read.
    return undefined;
  }
}

function saveAnswer(device: Remote, at: number, rows: string): void {
  const path = savedPath(device);
  const temporary = `${path}.${crypto.randomUUID()}`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify({ at, rows }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch {
    // Only the next launch's first list needs it.
  }
}

/** One device's sessions, read at most every `refreshMs`. */
function remoteSource(device: Remote, refreshMs: number, firstMs: number): () => Promise<Discovered> {
  let last = savedAnswer(device);
  let pending: Promise<void> | undefined;
  let finished = false;
  let failure = "";
  let unreachable = false;
  let nextRead = 0;
  const shown = (): Discovered => {
    const current = last !== undefined && Date.now() - last.at < statusesKeptMs;
    const offlineAt = last !== undefined && !current && unreachable ? last.at : undefined;
    const problem =
      offlineAt !== undefined
        ? `${device.name} offline since ${offlineTime(offlineAt)}; showing its last list`
        : failure ||
          (finished && current
            ? ""
            : `${device.name} is slow to answer; ${last ? "showing its last list" : "its sessions show when it does"}`);
    const sessions = last?.sessions ?? [];
    return {
      sessions: current
        ? sessions
        : sessions.map((session) => ({
            ...session,
            ...(offlineAt !== undefined && session.remote
              ? { remote: { ...session.remote, offlineSince: offlineAt } }
              : {}),
            activity: undefined,
            turnEnded: undefined,
          })),
      problem,
      stale: problem !== "",
      ...(problem ? { missing: { reason: problem } } : {}),
    };
  };
  const load = async (): Promise<void> => {
    try {
      const rows = await runRemote(device, ["sessions", "--json"]);
      last = { at: Date.now(), sessions: decodeRows(rows, device) };
      failure = "";
      unreachable = false;
      saveAnswer(device, last.at, rows);
    } catch (error) {
      failure = `${device.name} unavailable; showing the last successful list`;
      unreachable = error instanceof Unreachable;
    }
    finished = true;
    nextRead = Date.now() + refreshMs;
    pending = undefined;
  };
  return async () => {
    if (pending || Date.now() >= nextRead) {
      // Only the refresh that starts a read waits for it, so a device that hangs does not slow every one after it.
      const wait = !pending || !finished;
      pending ??= load();
      if (wait) await within(pending, finished ? 1_000 : firstMs);
    }
    return shown();
  };
}

/**
 * Each device's sessions. A device busy enough to take many seconds over its list keeps the rows it last gave until
 * it answers, and never holds up the rest of the list: only its first answer is waited for, up to `firstMs`.
 */
export function remoteSources(refreshMs: number, firstMs: number) {
  const sources = new Map<string, () => Promise<Discovered>>();
  return (remotes: readonly Remote[]): Promise<Discovered[]> => {
    const active = new Set(remotes.map((remote) => JSON.stringify(remote)));
    for (const key of sources.keys()) if (!active.has(key)) sources.delete(key);
    return Promise.all(
      remotes.map((remote) => {
        const key = JSON.stringify(remote);
        const read = sources.get(key) ?? remoteSource(remote, refreshMs, firstMs);
        sources.set(key, read);
        return read();
      }),
    );
  };
}
