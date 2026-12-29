import { Database } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { claudeLimitScope, claudeRateLimit, type LimitScope } from "./limit-scope";
import { kiln } from "./tmux";
import { checkout, toolPath } from "./workdir";

/** What the records read so far say; the later records only ever replace a field. */
type Facts = {
  title?: string;
  forkedFromId?: string;
  generated?: string;
  workdir?: string;
  codeMode?: boolean;
  turnEnded?: boolean;
  limited?: Limited;
  /**
   * Claude Code's note that the usage limit was reached and to wrap up, until it takes that back: its time, its
   * record, and whether a compaction has since dropped it.
   */
  wrappedUp?: { at: number; id?: string; dropped?: boolean };
};

type Progress = Facts & {
  inode: number;
  offset: number;
  modified: number;
  pending: string;
  decoder: TextDecoder;
  /** The byte after the last complete line read, where another process can carry on from these facts. */
  lineEnd: number;
  /** The `lineEnd` the shared store holds for this transcript. */
  stored: number;
};

const cache = new Map<string, Progress>();

const storePath = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "kiln", "transcripts.sqlite");
const stores = new Map<string, Database>();
/** Raised when a new fact is read: a row already read past its record cannot supply it, and older rows expire unused. */
const factsVersion = 5;
const rowKey = (path: string) => `${factsVersion}:${path}`;
const forgetAfterMs = 30 * 24 * 60 * 60 * 1000;

/**
 * Where every kiln process keeps how far it has read each transcript and what that part said. A Claude transcript
 * grows to hundreds of megabytes, so a short-lived `kiln msg list` that read each one from the start spent seconds
 * of CPU; with this it reads only what was appended since any kiln process last looked.
 */
function store(): Database {
  const path = storePath();
  let db = stores.get(path);
  if (!db) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    db = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS transcripts (path TEXT PRIMARY KEY, inode INTEGER NOT NULL, offset INTEGER NOT NULL, modified REAL NOT NULL, facts TEXT NOT NULL, used REAL NOT NULL);",
    );
    db.exec("CREATE TABLE IF NOT EXISTS pending (path TEXT PRIMARY KEY)");
    db.query("DELETE FROM transcripts WHERE used < ?").run(Date.now() - forgetAfterMs);
    stores.set(path, db);
  }
  return db;
}

/** The progress another kiln process saved, which the caller checks against the file like its own. */
function restore(path: string): Progress | undefined {
  const row = store()
    .query<{ inode: number; offset: number; modified: number; facts: string }, [string]>(
      "SELECT inode, offset, modified, facts FROM transcripts WHERE path = ?",
    )
    .get(rowKey(path));
  if (!row) return undefined;
  const facts = JSON.parse(row.facts) as Facts;
  return {
    ...facts,
    inode: row.inode,
    offset: row.offset,
    modified: row.modified,
    pending: "",
    decoder: new TextDecoder(),
    lineEnd: row.offset,
    stored: row.offset,
  };
}

/** Saves progress at a line boundary; a row another process carried further on the same file is kept. */
function persist(path: string, saved: Progress, size: number) {
  const { title, forkedFromId, generated, workdir, codeMode, turnEnded, limited, wrappedUp } = saved;
  store()
    .query(
      "INSERT INTO transcripts (path, inode, offset, modified, facts, used) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET inode = excluded.inode, offset = excluded.offset, modified = excluded.modified, facts = excluded.facts, used = excluded.used WHERE NOT (excluded.inode = transcripts.inode AND transcripts.offset > excluded.offset AND transcripts.offset <= ?)",
    )
    .run(
      rowKey(path),
      saved.inode,
      saved.lineEnd,
      // Only progress that reached the end of the file can vouch for its modification time.
      saved.lineEnd === size ? saved.modified : 0,
      JSON.stringify({ title, forkedFromId, generated, workdir, codeMode, turnEnded, limited, wrappedUp }),
      Date.now(),
      size,
    );
  saved.stored = saved.lineEnd;
}

/**
 * A usage limit a Claude conversation stopped on, and when its transcript said so (ms). A refusal also says when the
 * window that refused resets and, in `quotaLimits.rateLimitType`, which limit it was; the limit is absent for a record
 * that named none, which refuses the whole account. A conversation told to wrap up carries neither, so its account's
 * usage says when it resets.
 */
export type Limited = {
  at: number;
  resetsAt?: number;
  limit?: LimitScope;
  quotaWindow?: string;
};

/**
 * The refusal a transcript record holds, if it is one. Claude Code writes the provider's refusal as an assistant
 * record with `error: "rate_limit"`, and `quotaLimits.resetsAt` (seconds) says when the window that refused it resets.
 * A refusal with no window behind it is the provider being busy, which another account would not cure.
 */
export function limitRecord(record: {
  error?: unknown;
  isApiErrorMessage?: unknown;
  timestamp?: unknown;
  quotaLimits?: { resetsAt?: unknown; rateLimitType?: unknown };
}): (Limited & { resetsAt: number }) | undefined {
  if (record.error !== "rate_limit" || record.isApiErrorMessage !== true) return undefined;
  const resetsAt = record.quotaLimits?.resetsAt;
  const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  if (typeof resetsAt !== "number" || Number.isNaN(at)) return undefined;
  const named = claudeRateLimit(record.quotaLimits?.rateLimitType);
  return { resetsAt: resetsAt * 1000, at, ...(named ? { limit: claudeLimitScope(named) } : {}) };
}

/**
 * `codeMode` is Claude's own record that the conversation started in Code Mode, which it can only resume with it on.
 * `turnEnded` is true once Claude has finished a reply (`end_turn`) and nothing has been said to it since.
 * `limited` is the usage limit the conversation stopped on: a refusal while nothing has been said to it since, or a
 * finished turn after Claude Code told it to wrap up, until it says that no longer applies.
 */
export type TranscriptDetails = {
  title?: string;
  forkedFromId?: string;
  workdir?: string;
  codeMode?: boolean;
  turnEnded?: boolean;
  limited?: Limited;
};

export type TranscriptMode = "full" | "snapshot" | "skip";

/** A separate SQLite file provides a process lock that is released on exit, even after a crash.
 * No reader holds the shared cache write lock while scanning a transcript. */
export function refreshTranscripts() {
  const db = store();
  // Take the request before reading so a snapshot can queue a change during the scan.
  const next = db.query<{ path: string }, []>(
    "DELETE FROM pending WHERE rowid = (SELECT min(rowid) FROM pending) RETURNING path",
  );
  do {
    const lock = new Database(`${storePath()}.lock`);
    try {
      lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      for (let row = next.get(); row; row = next.get()) {
        cache.delete(row.path);
        shared(readTranscript, row.path);
      }
    } finally {
      lock.close();
    }
    // A competing reader may have lost the lock just after we saw an empty queue.
  } while (db.query("SELECT 1 FROM pending LIMIT 1").get());
}

/** Batch the paths from a listing before starting a reader. Overlapping listings share the queue. */
export function transcriptReader(mode: TranscriptMode): (path: string) => TranscriptDetails {
  if (mode === "skip") return () => ({});
  if (mode === "full") return readTranscript;
  let scheduled = false;
  function defer(path: string) {
    store().query("INSERT OR IGNORE INTO pending (path) VALUES (?)").run(path);
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      shared(() =>
        Bun.spawn([kiln, "_transcripts"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          detached: true,
        }).unref(),
      );
    });
  }
  return (path) => readTranscript(path, defer);
}

/**
 * Read only title and tool-call records, retaining the last complete line while a transcript is being appended.
 * A title the user set wins over the one Claude generates. `workdir` is the checkout the latest edit or `cd` was in.
 */
export function readTranscript(path: string, defer?: (path: string) => void): TranscriptDetails {
  try {
    const info = statSync(path);
    if (!info.isFile()) return {};
    const key = path;
    let saved = (defer ? undefined : cache.get(key)) ?? shared(restore, key);
    if (
      !saved ||
      saved.inode !== info.ino ||
      info.size < saved.offset ||
      (info.size === saved.offset && info.mtimeMs !== saved.modified)
    ) {
      if (defer && saved) {
        // An append before the worker starts must not make a rewritten prefix look valid again.
        const old = saved;
        shared(() =>
          store()
            .query("DELETE FROM transcripts WHERE path = ? AND inode = ? AND offset = ? AND modified = ?")
            .run(rowKey(key), old.inode, old.offset, old.modified),
        );
        cache.delete(key);
      }
      saved = {
        inode: info.ino,
        offset: 0,
        modified: 0,
        pending: "",
        decoder: new TextDecoder(),
        lineEnd: 0,
        stored: -1,
      };
    }
    // A snapshot can afford a short tail, not an unbounded scan over a slow disk.
    if (defer && info.size - saved.offset > 1024 * 1024) {
      shared(defer, path);
      // Keep labels from an appended prefix, never a prior turn or usage limit.
      return { title: saved.title ?? saved.generated, forkedFromId: saved.forkedFromId, workdir: saved.workdir };
    }
    cache.set(key, saved);
    if (saved.modified === info.mtimeMs && saved.offset === info.size) return details(saved);
    const fd = openSync(path, "r");
    try {
      const bytes = Buffer.alloc(64 * 1024);
      while (saved.offset < info.size) {
        const count = readSync(fd, bytes, 0, Math.min(bytes.length, info.size - saved.offset), saved.offset);
        if (!count) break;
        const newline = bytes.subarray(0, count).lastIndexOf(10);
        if (newline >= 0) saved.lineEnd = saved.offset + newline + 1;
        saved.offset += count;
        const lines = (saved.pending + saved.decoder.decode(bytes.subarray(0, count), { stream: true })).split("\n");
        saved.pending = lines.pop() ?? "";
        for (const line of lines) {
          if (
            !line.includes('-title"') &&
            !line.includes('"forkedFrom"') &&
            !line.includes('"tool_use"') &&
            !line.includes('"repl-mode"') &&
            !line.includes('"end_turn"') &&
            !line.includes('"rate_limit"') &&
            !line.includes('"compact_boundary"') &&
            !line.includes('"type":"user"')
          )
            continue;
          try {
            const record = JSON.parse(line);
            if (typeof record.forkedFrom?.sessionId === "string" && record.forkedFrom.sessionId)
              saved.forkedFromId = record.forkedFrom.sessionId;
            if (record.type === "custom-title" && typeof record.customTitle === "string")
              saved.title = record.customTitle.trim() || undefined;
            else if (record.type === "ai-title" && typeof record.aiTitle === "string")
              saved.generated = record.aiTitle.trim() || undefined;
            else if (record.type === "repl-mode" && typeof record.replMode === "boolean")
              saved.codeMode = record.replMode;
            else if (record.type === "system" && record.subtype === "compact_boundary") {
              const note = saved.wrappedUp;
              if (note && !record.compactMetadata?.preservedMessages?.uuids?.includes(note.id)) note.dropped = true;
            }
            // A prompt or a tool result starts or continues a turn; a subagent's records are not the session's turn, and
            // Compact summaries and transcript-only queue entries do not start a turn.
            else if (
              record.type === "user" &&
              !record.isSidechain &&
              !record.isCompactSummary &&
              record.queueTranscriptOnly !== true
            ) {
              saved.turnEnded = false;
              saved.limited = undefined;
              // Claude Code marks its own notes on the record. A wrapped-up run answers later prompts and task
              // notifications from the same grace allowance until a `release` note withdraws the first. A compaction
              // can drop the note, after which no release follows and the next turn is told again if it still applies.
              if (saved.wrappedUp?.dropped) saved.wrappedUp = undefined;
              if (record.usageLimitNote === "wrap_up") {
                const at = Date.parse(record.timestamp);
                saved.wrappedUp = at ? { at, id: record.uuid } : undefined;
              } else if (record.usageLimitNote === "release") saved.wrappedUp = undefined;
            } else if (record.type === "assistant" && Array.isArray(record.message?.content))
              for (const part of record.message.content) {
                const path = part?.type === "tool_use" ? toolPath(String(part.name), part.input ?? {}) : undefined;
                const found = path && checkout(path);
                if (found) saved.workdir = found;
              }
            if (record.type === "assistant" && !record.isSidechain && record.message?.stop_reason === "end_turn")
              saved.turnEnded = true;
            const refused = record.type === "assistant" && !record.isSidechain ? limitRecord(record) : undefined;
            if (refused) {
              saved.limited = refused;
              // A later turn of a wrapped-up run falls back to this refusal, never to the older note.
              if (saved.wrappedUp) saved.wrappedUp.at = refused.at;
            }
          } catch {
            // Ignore incomplete or unrelated records; a title never establishes activity.
          }
        }
        if (saved.pending.length > 64 * 1024) saved.pending = "";
      }
      saved.modified = info.mtimeMs;
    } finally {
      closeSync(fd);
    }
    if (saved.lineEnd !== saved.stored) {
      const after = statSync(path);
      // A larger file could also be a rewrite followed by an append during this scan.
      if (after.ino !== info.ino || after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
        cache.delete(key);
        return {};
      }
      shared(persist, key, saved, info.size);
    }
    if (cache.size > 128) cache.delete(cache.keys().next().value ?? "");
    return details(saved);
  } catch (error) {
    if (["ENOENT", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return {};
    throw error;
  }
}

/**
 * The shared store only saves work: a process that cannot open or write it (a read-only home, a sandbox) reads the
 * transcript itself, as it would the first time.
 */
function shared<Args extends unknown[], Result>(use: (...args: Args) => Result, ...args: Args): Result | undefined {
  try {
    return use(...args);
  } catch {
    return undefined;
  }
}

function details(saved: Facts): TranscriptDetails {
  return {
    forkedFromId: saved.forkedFromId,
    title: saved.title ?? saved.generated,
    workdir: saved.workdir,
    codeMode: saved.codeMode,
    turnEnded: saved.turnEnded,
    // Restarting a run mid-turn would cut off the work its grace allowance is for.
    limited: saved.limited ?? (saved.wrappedUp && saved.turnEnded ? { at: saved.wrappedUp.at } : undefined),
  };
}
