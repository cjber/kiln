import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Activity } from "./sessions";

/** A thread loaded on Codex's shared app-server daemon: every live `codex` TUI has one, and `codex agents` starts more. */
export type CodexThread = {
  id: string;
  cwd: string;
  createdAt: number;
  updatedAt?: number;
  activity?: Activity;
  title?: string;
  forkedFromId?: string;
  parentThreadId?: string;
};

type ThreadStatus =
  | { type: "notLoaded" | "idle" | "systemError" }
  | { type: "active"; activeFlags: ("waitingOnApproval" | "waitingOnUserInput")[] };

type Thread = {
  name?: string | null;
  preview?: string;
  id: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  parentThreadId: string | null;
  forkedFromId?: string | null;
  status: ThreadStatus;
};

type Reply = { id?: number; result?: unknown; error?: { message: string } };

const timeoutMs = 1_500;

/** Codex's default home, or the account home a caller names. */
export function codexHome(home?: string): string {
  return home ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

function controlSocket(home?: string): string {
  return join(codexHome(home), "app-server-control", "app-server-control.sock");
}

export function codexActivity(status: ThreadStatus): Activity | undefined {
  switch (status.type) {
    case "active":
      for (const flag of status.activeFlags) {
        switch (flag) {
          case "waitingOnApproval":
          case "waitingOnUserInput":
            break;
          default:
            return undefined;
        }
      }
      return status.activeFlags.length ? "waiting" : "working";
    case "idle":
      return "idle";
    // A thread that hit an error has stopped and needs you, the same as one asking a question.
    case "systemError":
      return "waiting";
    case "notLoaded":
      return undefined;
    default:
      return undefined;
  }
}

type Call = <T>(method: string, params: object) => Promise<T>;
class CodexConnectionError extends Error {}
class CodexTimeout extends Error {}
export class CodexArchiveUnconfirmed extends Error {}
class CodexRequestError extends Error {}

/** The daemon refused before accepting input, so the mailbox can retry it safely. */
export class CodexNotReady extends Error {}

/** Bound the connection lifetime, including initialization, and close timed-out sockets. */
async function rpc<T>(socket: string, action: (call: Call) => Promise<T>, experimental = false): Promise<T> {
  const ws = new WebSocket(`ws+unix://${socket}`);
  const pending = new Map<number, (reply: Reply) => void>();
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ws.close();
      reject(new CodexTimeout("the Codex daemon did not answer"));
    }, timeoutMs);
  });
  const call = <T>(method: string, params: object) =>
    new Promise<T>((resolve, reject) => {
      const id = ++next;
      pending.set(id, (reply) =>
        reply.error ? reject(new CodexRequestError(`${method}: ${reply.error.message}`)) : resolve(reply.result as T),
      );
      ws.send(JSON.stringify({ id, method, params }));
    });
  ws.onmessage = (event) => {
    const reply = JSON.parse(String(event.data)) as Reply;
    if (reply.id !== undefined) {
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    }
  };
  try {
    await Promise.race([
      new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new CodexConnectionError(`cannot connect to ${socket}`));
      }),
      timeout,
    ]);
    await Promise.race([
      call("initialize", {
        clientInfo: { name: "kiln", version: "0" },
        capabilities: experimental ? { experimentalApi: true } : undefined,
      }),
      timeout,
    ]);
    ws.send(JSON.stringify({ method: "initialized" }));
    return await Promise.race([action(call), timeout]);
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}

function archivedPage(call: Call, cursor: string | null) {
  return call<{ data: { id: string }[]; nextCursor: string | null }>("thread/list", {
    archived: true,
    useStateDbOnly: true,
    // Omitting the filter defaults to interactive sources, but loaded threads also include subagents.
    sourceKinds: [
      "cli",
      "vscode",
      "exec",
      "appServer",
      "subAgent",
      "subAgentReview",
      "subAgentCompact",
      "subAgentThreadSpawn",
      "subAgentOther",
      "unknown",
    ],
    limit: 100,
    cursor,
  });
}

const archivePagesPerRefresh = 10;
let archive = { socket: "", known: new Set<string>(), scanning: new Set<string>(), cursor: null as string | null };

/**
 * Archived thread ids. A scan that fits in one refresh is repeated every time, so the answer is
 * current; a longer one continues on the next refresh instead of exhausting the connection's time
 * budget, and until it completes the last full scan still applies.
 */
async function archivedThreads(socket: string, call: Call): Promise<Set<string>> {
  if (archive.socket !== socket) archive = { socket, known: new Set(), scanning: new Set(), cursor: null };
  const scan = archive;
  try {
    for (let pages = 0; pages < archivePagesPerRefresh; pages++) {
      const page = await archivedPage(call, scan.cursor);
      for (const thread of page.data) scan.scanning.add(thread.id);
      scan.cursor = page.nextCursor;
      if (!scan.cursor) {
        scan.known = scan.scanning;
        scan.scanning = new Set();
        break;
      }
    }
  } catch (error) {
    // A cursor does not survive a daemon restart; start the scan again next time.
    scan.scanning = new Set();
    scan.cursor = null;
    throw error;
  }
  return new Set([...scan.known, ...scan.scanning]);
}

/** The daemon's loaded threads; without a running daemon there are none. */
export async function codexThreads(localIds: readonly string[] = []): Promise<CodexThread[]> {
  const socket = controlSocket();
  if (!existsSync(socket)) return [];
  let threads: Thread[];
  try {
    threads = await rpc(socket, async (call) => {
      const loaded = await call<{ data: string[] }>("thread/loaded/list", {});
      if (!loaded.data.length && !localIds.length) return [];
      const archived = await archivedThreads(socket, call);
      const read = await Promise.all(
        [...new Set([...loaded.data, ...localIds])]
          .filter((id) => !archived.has(id))
          .map(async (threadId) => {
            try {
              return (await call<{ thread: Thread }>("thread/read", { threadId })).thread;
            } catch (error) {
              if (loaded.data.includes(threadId)) throw error;
              return undefined;
            }
          }),
      );
      return read.filter((thread): thread is Thread => thread !== undefined);
    });
  } catch {
    // A socket left behind by a stopped daemon refuses the connection; that is no daemon, not a fault.
    return [];
  }
  return threads.flatMap((thread) => {
    const state = codexActivity(thread.status);
    const title = (thread.name?.trim() || thread.preview)?.replace(/\s+/g, " ").trim().slice(0, 160);
    const local = localIds.includes(thread.id);
    if (!local && (!state || (state === "idle" && !title))) return [];
    return [
      {
        id: thread.id,
        parentThreadId: thread.parentThreadId ?? undefined,
        forkedFromId: thread.forkedFromId ?? undefined,
        cwd: thread.cwd,
        createdAt: thread.createdAt * 1000,
        updatedAt: thread.updatedAt * 1000,
        activity: state,
        title,
      },
    ];
  });
}

/** Only a fresh match can confirm a timed-out or refused write. Bound the scan like discovery. */
async function archiveConfirmed(socket: string, threadId: string): Promise<boolean> {
  return rpc(socket, async (call) => {
    let cursor: string | null = null;
    for (let pages = 0; pages < archivePagesPerRefresh; pages++) {
      const page = await archivedPage(call, cursor);
      if (page.data.some((thread) => thread.id === threadId)) return true;
      if (!page.nextCursor || page.nextCursor === cursor) break;
      cursor = page.nextCursor;
    }
    return false;
  }).catch(() => false);
}

/** Archive through the daemon, retaining history and letting Codex manage its descendants. */
export async function archiveCodexThread(threadId: string, ifRunning = false): Promise<void> {
  const socket = controlSocket();
  // Older local TUIs have no daemon thread to keep running after their terminal closes.
  if (ifRunning && !existsSync(socket)) return;
  let requested = false;
  try {
    await rpc(socket, (call) => {
      const reply = call("thread/archive", { threadId });
      requested = true;
      return reply;
    });
  } catch (error) {
    if (ifRunning && error instanceof CodexConnectionError) return;
    if (!requested || !(error instanceof CodexTimeout || error instanceof CodexRequestError)) throw error;
    // Codex refuses to archive a thread that is already archived, which is the state a close asks for.
    if (!(await archiveConfirmed(socket, threadId))) {
      if (error instanceof CodexRequestError) throw error;
      throw new CodexArchiveUnconfirmed("Codex archive outcome unconfirmed after the request timed out");
    }
  }
  if (archive.socket === socket) archive.known.add(threadId);
}

/** The phone's host identity comes from the connected relay, not the machine's hostname. */
export async function codexRemoteHost(): Promise<{ id?: string; problem?: string }> {
  const socket = controlSocket();
  if (!existsSync(socket)) return {};
  try {
    const state = await rpc<{
      status: "disabled" | "connecting" | "connected" | "errored";
      environmentId?: string | null;
    }>(socket, (call) => call("remoteControl/status/read", {}), true);
    switch (state.status) {
      case "connected":
        return state.environmentId && /^env_[A-Za-z0-9_-]+$/.test(state.environmentId)
          ? { id: `slingshot:${state.environmentId}:8765` }
          : { problem: "Codex Remote Control has no recognised host identity" };
      case "disabled":
      case "connecting":
        return {};
      case "errored":
        return { problem: "Codex Remote Control is disconnected" };
      default:
        return { problem: "Codex Remote Control returned an unknown state" };
    }
  } catch {
    return { problem: "Cannot read Codex Remote Control status; open ChatGPT manually" };
  }
}

type DaemonLimit = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };

/** The account's plan limits as the daemon reports them now; undefined when no daemon runs or it cannot answer. */
export async function codexRateLimits(
  home?: string,
): Promise<{ primary: DaemonLimit | null; secondary: DaemonLimit | null; planType: string | null } | undefined> {
  const socket = controlSocket(home);
  if (!existsSync(socket)) return undefined;
  try {
    const reply = await rpc<{
      rateLimits: { primary: DaemonLimit | null; secondary: DaemonLimit | null; planType: string | null };
    }>(socket, (call) => call("account/rateLimits/read", {}));
    return reply.rateLimits;
  } catch {
    return undefined;
  }
}

/** Stop the thread's turn in progress. Returns false when it has none, so there was nothing to stop. */
export async function interruptCodexSession(threadId: string): Promise<boolean> {
  return rpc(controlSocket(), async (call) => {
    const { data } = await call<{ data: { id: string; status: string }[] }>("thread/turns/list", {
      threadId,
      limit: 1,
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
    const turn = data[0];
    if (turn?.status !== "inProgress") return false;
    await call("turn/interrupt", { threadId, turnId: turn.id });
    return true;
  });
}

/** Deliver to the current turn when working, or start one when idle. Never interrupt a turn or answer approvals. */
export async function messageCodexSession(threadId: string, text: string): Promise<void> {
  let sending = false;
  try {
    await rpc(controlSocket(), async (call) => {
      const { thread } = await call<{ thread: Thread }>("thread/read", { threadId });
      const input = [{ type: "text", text }];
      switch (codexActivity(thread.status)) {
        case "idle":
          sending = true;
          await call("turn/start", { threadId, input });
          return;
        case "working": {
          // Only the newest turn's metadata, never the conversation's tool output or full history.
          const { data } = await call<{ data: { id: string; status: string }[] }>("thread/turns/list", {
            threadId,
            limit: 1,
            sortDirection: "desc",
            itemsView: "notLoaded",
          });
          const turn = data[0];
          if (turn?.status !== "inProgress") throw new CodexNotReady("Codex has no active turn yet");
          sending = true;
          await call("turn/steer", { threadId, expectedTurnId: turn.id, input });
          return;
        }
        case "waiting":
          throw new CodexNotReady("Codex is waiting");
        case undefined:
          throw new CodexNotReady("its Codex status is unknown");
      }
    });
  } catch (error) {
    // Reads cannot deliver input, and explicit RPC rejections did not accept it. A send timeout may have.
    if (!sending || error instanceof CodexRequestError)
      throw new CodexNotReady(error instanceof Error ? error.message : String(error));
    throw error;
  }
}
