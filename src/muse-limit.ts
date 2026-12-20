import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { LimitScope } from "./limit-scope";

/** A run that ended because its account has no allowance left, and when the provider says it has some again, ms. */
export type LimitHit = {
  quotaWindow?: string;
  resetsAt?: number;
  observedAt?: number;
  /** The limit the provider named, when it named one; absent refuses the whole account, as every agent's own limits do. */
  limit?: LimitScope;
};

const museSessions = () => join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "muse", "sessions");

/**
 * The one sentence Muse puts its reset time in: its `run.terminal` reason is the vendor's prose, and no other field of
 * the session log carries when the window resets. It is matched whole, after the structured signal, never as a keyword.
 */
const museResetSentence = /Subscription quota exhausted\. Your usage window resets at (\S+Z)\. \(rate_limit_error\)/;

/** How much of a Muse session log is read at a time, so a large log is never held whole. */
const logStepBytes = 1 << 20;

/** What reading a Muse session log so far has found, and where to carry on. */
type LogRead = {
  inode: number;
  offset: number;
  limited: boolean;
  quotaTerminal: boolean;
  observedAt?: number;
  resetsAt?: number;
};

/**
 * Read a Muse session log from where `from` stopped to its last complete line, so a log read again costs only what was
 * appended. A replaced or truncated log is read again from the start; a line still being written waits for its end.
 */
function readLog(path: string, from?: LogRead): LogRead {
  const info = statSync(path);
  const read: LogRead =
    from && from.inode === info.ino && from.offset <= info.size
      ? { ...from }
      : { inode: info.ino, offset: 0, limited: false, quotaTerminal: false };
  let buffer = Buffer.alloc(Math.min(logStepBytes, info.size - read.offset));
  const fd = openSync(path, "r");
  try {
    while (read.offset < info.size) {
      const bytes = buffer.subarray(0, Math.min(buffer.length, info.size - read.offset));
      let count = 0;
      while (count < bytes.length) {
        const got = readSync(fd, bytes, count, bytes.length - count, read.offset + count);
        if (!got) break;
        count += got;
      }
      const filled = bytes.subarray(0, count);
      const last = filled.lastIndexOf(10);
      if (last === -1) {
        // A line longer than the buffer is read whole with a larger one; a line still being written waits for its end.
        if (count < bytes.length || read.offset + count >= info.size) break;
        buffer = Buffer.alloc(buffer.length * 2);
        continue;
      }
      readLines(read, filled.toString("utf8", 0, last));
      read.offset += last + 1;
    }
  } finally {
    closeSync(fd);
  }
  return read;
}

/** Note the limit and reset time that complete log lines record. */
function readLines(read: LogRead, text: string): void {
  for (const line of text.split("\n")) {
    if (!line.includes("tier_limit") && !line.includes("resets at")) continue;
    try {
      const event = JSON.parse(line) as {
        recorded_at?: number;
        payload?: {
          event?: {
            kind?: string;
            details?: { facets?: { error_kind?: string; http_status?: number }[] };
            reason?: string;
          };
        };
      };
      const body = event.payload?.event;
      if (body?.details?.facets?.some((facet) => facet.error_kind === "tier_limit" && facet.http_status === 429)) {
        read.limited = true;
        read.observedAt =
          typeof event.recorded_at === "number" ? Math.trunc(event.recorded_at / 1_000) : read.observedAt;
      }
      if (body?.kind === "terminal") {
        const quota =
          body.details?.facets?.some((facet) => facet.error_kind === "tier_limit" && facet.http_status === 429) ||
          Boolean(body.reason && museResetSentence.test(body.reason));
        read.quotaTerminal = quota;
        if (!quota) {
          read.limited = false;
          read.observedAt = undefined;
          read.resetsAt = undefined;
        } else if (body.reason) {
          const reset = museResetSentence.exec(body.reason)?.[1];
          if (reset) read.resetsAt = Date.parse(reset);
        }
      }
    } catch {
      // A malformed line holds no limit.
    }
  }
}

const hitOf = (read: LogRead): LimitHit | undefined =>
  read.limited && read.quotaTerminal
    ? {
        resetsAt: read.resetsAt !== undefined && !Number.isNaN(read.resetsAt) ? read.resetsAt : undefined,
        observedAt: read.observedAt,
      }
    : undefined;

/**
 * Whether a Muse run ended on its tier limit. Muse's session log (written for `exec` runs too) records every failed
 * model attempt as a structured facet, `error_kind: "tier_limit"` with `http_status: 429`; that is the signal. The
 * reset time exists only inside the vendor sentence of the terminal event, so it is read from there when present.
 */
export function museLimit(id: string, root = museSessions()): LimitHit | undefined {
  let path: string | undefined;
  try {
    for (const match of new Bun.Glob(`*/*/*/${id}/session.jsonl`).scanSync({ cwd: root, absolute: true })) path = match;
    return path ? hitOf(readLog(path)) : undefined;
  } catch {
    return undefined;
  }
}

/** The newest session logs' reads, kept between calls so each quota read parses only what Muse appended since. */
const recentLogs = new Map<string, LogRead>();

/**
 * An unexpired refusal in Muse's newest shared session logs. Use only when the log can be attributed to a single login.
 */
export function museRecentLimit(now: number, root = museSessions()): LimitHit | undefined {
  try {
    const newest = (dir: string) => readdirSync(dir).sort().reverse();
    const files: { path: string; at: number }[] = [];
    for (const year of newest(root).slice(0, 1))
      for (const month of newest(join(root, year)).slice(0, 1))
        for (const day of newest(join(root, year, month)).slice(0, 2))
          for (const id of readdirSync(join(root, year, month, day))) {
            const path = join(root, year, month, day, id, "session.jsonl");
            files.push({ path, at: statSync(path).mtimeMs });
          }
    const recent = files.sort((a, b) => b.at - a.at).slice(0, 5);
    for (const path of recentLogs.keys()) if (!recent.some((file) => file.path === path)) recentLogs.delete(path);
    for (const { path } of recent) {
      const read = readLog(path, recentLogs.get(path));
      recentLogs.set(path, read);
      const hit = hitOf(read);
      if (hit?.resetsAt !== undefined && hit.resetsAt > now) return hit;
    }
  } catch {
    // No sessions directory, or one being written: Muse shows no limit.
  }
  return undefined;
}
