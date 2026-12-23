import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { type Remote, runRemote } from "./remotes";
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

export type RemoteSession = { device: Remote; name: string; repository: string; terminal?: string; aliases?: string[] };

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
  | "branch"
> & { name: string; repository: string; parent?: string; terminal?: string; aliases?: string[] };

/** The device owns process discovery, status and parent links. Export only what a client needs to show and address. */
export async function localSessionRows(): Promise<Row[]> {
  const rows = (await listSessions({}, true, true)).filter(openable);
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

/** How long a device's last statuses stand for it while it does not answer; after that they show as unknown. */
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
  let latest: Discovered | undefined;
  let pending: Promise<Discovered> | undefined;
  let nextRead = 0;
  const kept = (problem: string): Discovered => ({
    sessions:
      last && Date.now() - last.at < statusesKeptMs
        ? last.sessions
        : (last?.sessions ?? []).map((session) => ({ ...session, activity: undefined, turnEnded: undefined })),
    problem,
    stale: true,
    missing: { reason: problem },
  });
  const load = async (): Promise<Discovered> => {
    try {
      const rows = await runRemote(device, ["sessions", "--json"]);
      last = { at: Date.now(), sessions: decodeRows(rows, device) };
      saveAnswer(device, last.at, rows);
      return { sessions: last.sessions, problem: "", stale: false };
    } catch {
      return kept(`${device.name} unavailable; showing the last successful list`);
    }
  };
  return async () => {
    if (!pending && latest && Date.now() < nextRead) return latest;
    pending ??= load().then((found) => {
      latest = found;
      nextRead = Date.now() + refreshMs;
      pending = undefined;
      return found;
    });
    return (
      (await within(pending, latest ? 1_000 : firstMs)) ??
      latest ??
      kept(`${device.name} is slow to answer; ${last ? "showing its last list" : "its sessions show when it does"}`)
    );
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
