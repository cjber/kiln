import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A lookup claim held longer than this belongs to a crashed process, so the next caller takes over. */
const CLAIM_STALE_MS = 30_000;
/** Without a reset time from GitHub, wait this long after a rate-limit error. */
const FALLBACK_BACKOFF_MS = 5 * 60_000;

/**
 * GitHub answers shared by every kiln process on the machine, in one directory. Each process runs the same
 * lookups against one personal rate limit, so a lookup runs in one process per period: it claims the key,
 * asks `gh`, writes the answer, and the others read it. A rate-limit error holds every process off until
 * the reset GitHub reports. Nebula's run list is shared the same way, in a directory of its own.
 */
export class GhShare {
  constructor(readonly dir: string) {}

  private path(key: string, extension: string) {
    return join(this.dir, `${createHash("sha1").update(key).digest("hex")}.${extension}`);
  }

  /** The last answer written for `key` and when it was written; `value` is undefined for "no such pull request". */
  read<T>(key: string): { value: T | undefined; at: number } | undefined {
    try {
      const entry = JSON.parse(readFileSync(this.path(key, "json"), "utf8")) as { value: T | null; at: number };
      return { value: entry.value ?? undefined, at: entry.at };
    } catch {
      return undefined;
    }
  }

  write<T>(key: string, value: T | undefined, at: number): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const target = this.path(key, "json");
    const partial = `${target}.${process.pid}`;
    writeFileSync(partial, JSON.stringify({ value: value ?? null, at }));
    renameSync(partial, target);
  }

  /** Takes the right to look `key` up; undefined while another process holds it. Call the result when done. */
  claim(key: string, now = Date.now()): (() => void) | undefined {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const lock = this.path(key, "lock");
    try {
      if (now - statSync(lock).mtimeMs >= CLAIM_STALE_MS) unlinkSync(lock);
    } catch {
      // No claim, or a concurrent caller removed it first.
    }
    try {
      closeSync(openSync(lock, "wx"));
    } catch {
      return undefined;
    }
    return () => {
      try {
        unlinkSync(lock);
      } catch {
        // Already taken over as stale.
      }
    };
  }

  /** When lookups may resume after a rate-limit error, in epoch milliseconds; 0 when none is in force. */
  holdOffUntil(): number {
    try {
      return Number(readFileSync(join(this.dir, "holdoff"), "utf8")) || 0;
    } catch {
      return 0;
    }
  }

  holdOff(until: number): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(this.dir, "holdoff"), String(until));
  }
}

/** A `gh` failure that says the quota is spent. */
export const isRateLimit = (error: unknown) => /rate limit|RATE_LIMITED/i.test(String(error));

/**
 * When the spent bucket resets, from `gh api rate_limit` output (which costs nothing): the latest reset among
 * the empty buckets, else five minutes ahead.
 */
export function resetFrom(output: string | undefined, now: number): number {
  let latest = 0;
  try {
    const { resources } = JSON.parse(output ?? "") as {
      resources: Record<string, { remaining: number; reset: number }>;
    };
    for (const bucket of Object.values(resources))
      if (bucket.remaining === 0) latest = Math.max(latest, bucket.reset * 1000);
  } catch {
    // Fall through to the default.
  }
  return latest > now ? latest : now + FALLBACK_BACKOFF_MS;
}
