import { afterAll, expect, test } from "bun:test";
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { museRecentLimit } from "./muse-limit";

const root = mkdtempSync(join(tmpdir(), "kiln-muse-limit-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const now = Date.parse("2026-12-01T12:00:00Z");
/** One log line, padded to `length` bytes so a line can be overwritten in place by another of the same length. */
const line = (event: unknown, length = 400) => {
  const bare = JSON.stringify({ recorded_at: now * 1_000, payload: { event }, pad: "" });
  return `${JSON.stringify({ recorded_at: now * 1_000, payload: { event }, pad: "x".repeat(length - bare.length) })}\n`;
};
const status = line({ kind: "status" });
const refused = line({ details: { facets: [{ error_kind: "tier_limit", http_status: 429 }] } });
const terminal = line({
  kind: "terminal",
  reason:
    "API error 429: Subscription quota exhausted. Your usage window resets at 2026-12-02T00:00:00Z. (rate_limit_error)",
});

test("a Muse log is read again only from where the last read stopped, and a line still being written waits", () => {
  const dir = join(root, "2026", "12", "01", "01a22f93-35fb-7093-b1fb-f75c2a8a44b8");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "session.jsonl");
  writeFileSync(log, status);
  expect(museRecentLimit(now, root)).toBeUndefined();
  // A refusal written over bytes already read is not read again: only what was appended is.
  const fd = openSync(log, "r+");
  writeSync(fd, refused, 0);
  closeSync(fd);
  appendFileSync(log, terminal);
  expect(museRecentLimit(now, root)).toBeUndefined();
  appendFileSync(log, refused.trimEnd());
  expect(museRecentLimit(now, root)).toBeUndefined();
  appendFileSync(log, "\n");
  expect(museRecentLimit(now, root)).toEqual({ resetsAt: Date.parse("2026-12-02T00:00:00Z"), observedAt: now });
  // A log replaced by a shorter one is read from the start.
  writeFileSync(log, status);
  expect(museRecentLimit(now, root)).toBeUndefined();
});

test("a log line longer than one read is read whole", () => {
  const big = join(root, "big");
  const dir = join(big, "2026", "12", "01", "01a22f93-35fb-7093-b1fb-f75c2a8a44b9");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.jsonl"), status + line({ kind: "status" }, 3 << 20) + refused + terminal);
  expect(museRecentLimit(now, big)).toEqual({ resetsAt: Date.parse("2026-12-02T00:00:00Z"), observedAt: now });
});
