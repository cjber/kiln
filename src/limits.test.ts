import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { agyLimit, claudeLimit, codexSessionLimit, detectLimit, opencodeLimit, piSessionLimit } from "./limits";
import { museLimit } from "./muse-limit";
import type { QuotaAccount } from "./quota";

const fixtures = join(import.meta.dir, "fixtures", "limits");
const now = Date.parse("2026-11-19T23:15:00Z");

describe("limit detection", () => {
  test("a recorded Muse session that failed on tier_limit/429 is a limit, with the reset time from its one sentence", () => {
    const hit = museLimit("01a1f627-f68d-7ff2-8ba1-80af5b6151af", join(fixtures, "muse"));
    expect(hit?.resetsAt).toBe(Date.parse("2026-11-23T00:00:00Z"));
    expect(Number.isInteger(hit?.observedAt)).toBe(true);
    expect(museLimit("00000000-0000-0000-0000-000000000000", join(fixtures, "muse"))).toBeUndefined();
  });

  test("a Claude transcript's rate_limit record is a limit, with the reset time the provider gave", () => {
    const limited = join(fixtures, "claude", "limited.jsonl");
    const refused = Date.parse("2026-11-19T23:10:04.000Z");
    expect(claudeLimit("id", refused - 4000, limited)).toEqual({
      resetsAt: 1795392000_000,
      observedAt: refused,
      limit: { kind: "account", label: "weekly limit", window: "wk" },
    });
    // A resumed conversation still holds the record that ended its previous run.
    expect(claudeLimit("id", refused + 1, limited)).toBeUndefined();
    // Prose that only mentions the words is not the record, nor is a 429 with no usage window behind it.
    expect(claudeLimit("id", 0, join(fixtures, "claude", "finished.jsonl"))).toBeUndefined();
    expect(claudeLimit("id", 0, join(fixtures, "claude", "absent.jsonl"))).toBeUndefined();
  });

  test("a refusal of one model's weekly allowance names it, rather than standing for the whole account", () => {
    const fable = join(fixtures, "claude", "fable.jsonl");
    const refused = Date.parse("2026-11-20T22:37:25.822Z");
    // The same weekly reset the account-wide window uses, but only the Fable allowance is used up.
    expect(claudeLimit("id", refused - 4000, fable)).toEqual({
      resetsAt: 1795687200_000,
      observedAt: refused,
      limit: { kind: "model", label: "Fable limit" },
    });
  });

  test("an agy run's AGY_ERROR RESOURCE_EXHAUSTED 429 line is a limit, with the reset time from its message", () => {
    const refusal = JSON.stringify({
      short_error: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 146h21m11s.",
      status: "RESOURCE_EXHAUSTED",
      error_code: 429,
    });
    const output = `error: Individual quota reached.\nAGY_ERROR: ${refusal}\n`;
    const record = { agent: "agy" as const, id: "1:2", startedAt: now - 1000 };
    expect(agyLimit(output, now)?.resetsAt).toBe(now + (146 * 3600 + 21 * 60 + 11) * 1000);
    expect(detectLimit(record, now, [], output)?.resetsAt).toBe(now + (146 * 3600 + 21 * 60 + 11) * 1000);
    // Any other failure, or plain text that only reads like one, is not a limit.
    expect(agyLimit(`AGY_ERROR: ${JSON.stringify({ status: "INTERNAL", error_code: 500 })}`, now)).toBeUndefined();
    expect(agyLimit("RESOURCE_EXHAUSTED (code 429) Resets in 1h.", now)).toBeUndefined();
    // A 429 naming no reset is a throttle, not an exhausted quota.
    expect(
      agyLimit(
        `AGY_ERROR: ${JSON.stringify({ short_error: "slow down", status: "RESOURCE_EXHAUSTED", error_code: 429 })}`,
        now,
      ),
    ).toBeUndefined();
    expect(detectLimit(record, now, [])).toBeUndefined();
  });

  test("Codex is limited when its provider's own read shows the account full", () => {
    const full: QuotaAccount = {
      agent: "codex",
      windows: [{ label: "wk", percent: 100, resetsAt: now + 3_600_000 }],
      source: "codex-daemon",
    };
    const record = { agent: "codex" as const, id: "ses_1", startedAt: now - 1000 };
    expect(detectLimit(record, now, [full])?.resetsAt).toBe(now + 3_600_000);
    expect(detectLimit(record, now, [{ ...full, windows: [{ label: "wk", percent: 40 }] }])).toBeUndefined();
  });

  test("OpenCode quota and earlier refusals do not identify why a new run exited", () => {
    const full: QuotaAccount = {
      agent: "opencode",
      windows: [{ label: "mo", percent: 100, resetsAt: now + 3_600_000 }],
      source: "opencode-go",
    };
    const record = { agent: "opencode" as const, id: "ses_1", startedAt: now - 1000 };
    expect(detectLimit(record, now, [full])).toBeUndefined();
    expect(detectLimit(record, now, [{ ...full, spentUntil: now + 3_600_000 }])).toBeUndefined();
  });

  test("OpenCode's structured quota error is a limit, and fills its reset from the Go usage window", () => {
    const root = mkdtempSync(join(tmpdir(), "kiln-opencode-limit-"));
    try {
      mkdirSync(join(root, "opencode"));
      const db = new Database(join(root, "opencode", "opencode.db"));
      db.exec(
        "CREATE TABLE session_message (session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
      );
      db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
        "ses_quota",
        "assistant",
        1,
        now - 500,
        JSON.stringify({
          error: {
            type: "provider.go-limit",
            status: 429,
            message: "OpenCode Go weekly usage limit reached.",
          },
        }),
      );
      db.close();
      const accounts = [{ agent: "opencode" as const, name: "work", home: root }];
      expect(opencodeLimit("ses_quota", now - 1000, "work", accounts)).toEqual({
        observedAt: now - 500,
        quotaWindow: "wk",
        limit: { kind: "account", label: "OpenCode Go limit" },
      });
      const resetsAt = now + 3_600_000;
      const full: QuotaAccount = {
        agent: "opencode",
        name: "work",
        windows: [{ label: "wk", percent: 100, resetsAt }],
        source: "opencode-go",
      };
      const record = { agent: "opencode" as const, id: "ses_quota", account: "work", startedAt: now - 1000 };
      expect(detectLimit(record, now, [full], undefined, accounts)).toMatchObject({
        resetsAt,
        observedAt: now - 500,
        quotaWindow: "wk",
      });
      // A transient overload is not an account quota refusal.
      expect(detectLimit({ ...record, id: "ses_other" }, now, [full], undefined, accounts)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a Pi transcript's final provider refusal is a limit, while a transient failure is not", () => {
    const root = mkdtempSync(join(tmpdir(), "kiln-pi-limit-"));
    try {
      const dir = join(root, "sessions", "--work--");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `2026-12-01T00-00-00_pi-limit-id.jsonl`);
      writeFileSync(
        path,
        [
          JSON.stringify({
            type: "message",
            timestamp: new Date(now - 500).toISOString(),
            message: {
              role: "assistant",
              stopReason: "error",
              provider: "openai-codex",
              timestamp: now - 500,
              errorMessage: "Codex error: The usage limit has been reached",
            },
          }),
        ].join("\n"),
      );
      const accounts = [{ agent: "pi" as const, name: "work", home: root }];
      expect(piSessionLimit("pi-limit-id", now - 1000, "work", accounts)).toEqual({
        observedAt: now - 500,
        resetsAt: undefined,
        limit: { kind: "account", label: "usage limit" },
      });
      writeFileSync(
        path,
        JSON.stringify({
          type: "message",
          timestamp: new Date(now - 500).toISOString(),
          message: {
            role: "assistant",
            stopReason: "error",
            timestamp: now - 500,
            errorMessage: "401: invalid token",
          },
        }),
      );
      expect(piSessionLimit("pi-limit-id", now - 1000, "work", accounts)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a Codex rollout's full provider window is a session limit with its reset", () => {
    const root = mkdtempSync(join(tmpdir(), "kiln-codex-limit-"));
    try {
      const dir = join(root, "sessions", "2026", "12", "01");
      mkdirSync(dir, { recursive: true });
      const resetsAt = now + 3_600_000;
      const log = join(dir, "rollout-2026-12-01T00-00-00-codex-limit-id.jsonl");
      const reading = JSON.stringify({
        timestamp: new Date(now - 500).toISOString(),
        payload: {
          rate_limits: {
            primary: { used_percent: 100, resets_at: resetsAt / 1000, window_minutes: 10080 },
            secondary: null,
          },
        },
      });
      writeFileSync(log, reading);
      const accounts = [{ agent: "codex" as const, name: "work", home: root }];
      expect(codexSessionLimit("codex-limit-id", now - 1000, "work", accounts)).toEqual({
        resetsAt,
        observedAt: now - 500,
        quotaWindow: "wk",
        limit: { kind: "account", label: "Codex usage limit" },
      });
      // A newer task_complete supersedes the full reading, so the completed task is not treated as refused.
      writeFileSync(
        log,
        `${reading}\n${JSON.stringify({
          timestamp: new Date(now - 100).toISOString(),
          type: "event_msg",
          payload: { type: "task_complete" },
        })}\n`,
      );
      expect(codexSessionLimit("codex-limit-id", now - 1000, "work", accounts)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
