import { isAbsolute } from "node:path";
import { type Remote, runRemote } from "./remotes";
import {
  agents,
  type Discovered,
  isFullName,
  keepLast,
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

/**
 * Each device's sessions. A device busy enough to take many seconds over its list keeps the statuses it last gave
 * until it answers, and never holds up the rest of the list: only its first answer is waited for, up to `firstMs`.
 */
export function remoteSources(refreshMs: number, firstMs: number) {
  const sources = new Map<string, () => Promise<Discovered>>();
  return (remotes: readonly Remote[]): Promise<Discovered[]> => {
    const active = new Set(remotes.map((remote) => JSON.stringify(remote)));
    for (const key of sources.keys()) if (!active.has(key)) sources.delete(key);
    return Promise.all(
      remotes.map((remote) => {
        const key = JSON.stringify(remote);
        let read = sources.get(key);
        if (!read) {
          const load = keepLast(
            async () => decodeRows(await runRemote(remote, ["sessions", "--json"]), remote),
            remote.name,
          );
          let pending: Promise<Discovered> | undefined;
          let cached: Discovered | undefined;
          let nextRead = 0;
          read = async () => {
            if (!pending && cached && Date.now() < nextRead) return cached;
            pending ??= load().then((found) => {
              cached = found;
              nextRead = Date.now() + refreshMs;
              pending = undefined;
              return found;
            });
            const reason = `${remote.name} is slow to answer; its sessions show when it does`;
            return (
              (await within(pending, cached ? 1_000 : firstMs)) ??
              cached ?? { sessions: [], problem: reason, stale: true, missing: { reason } }
            );
          };
          sources.set(key, read);
        }
        return read();
      }),
    );
  };
}
