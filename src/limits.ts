import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { type Account, defaultAccount, piHome } from "./accounts";
import { findClaudeTranscript } from "./claude-inbox";
import { codexHome } from "./codex";
import { type LimitHit, museLimit } from "./muse-limit";
import { type QuotaAccount, startLimitedUntil } from "./quota";
import type { Agent } from "./sessions";
import { limitRecord } from "./transcript";

function configuredHome(agent: Agent, account: string | undefined, accounts: readonly Account[]): string | undefined {
  const name = account ?? defaultAccount;
  return accounts.find((candidate) => candidate.agent === agent && candidate.name === name)?.home;
}

const dataHome = (agent: "opencode" | "muse", account: string | undefined, accounts: readonly Account[]): string =>
  configuredHome(agent, account, accounts) ?? process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");

function piAgentHome(account: string | undefined, accounts: readonly Account[]): string {
  return configuredHome("pi", account, accounts) ?? piHome();
}

function windowLabel(minutes: unknown): string | undefined {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return undefined;
  if (minutes % 10080 === 0) return minutes === 10080 ? "wk" : `${minutes / 10080}wk`;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

const opencodeQuotaTypes = new Set(["provider.go-limit", "provider.free-limit", "provider.quota"]);

/** The newest OpenCode assistant error for `id` that is a quota refusal, when it is this run's. */
export function opencodeLimit(
  id: string,
  startedAt: number,
  account: string | undefined = undefined,
  accounts: readonly Account[] = [],
): LimitHit | undefined {
  const path = join(dataHome("opencode", account, accounts), "opencode", "opencode.db");
  if (!existsSync(path)) return undefined;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const rows = db
      .query<{ data: string; time_created: number }, [string]>(
        "SELECT data, time_created FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY time_created DESC, seq DESC LIMIT 20",
      )
      .all(id);
    for (const row of rows) {
      if (row.time_created < startedAt) break;
      let data: { error?: { type?: unknown; status?: unknown; message?: unknown } };
      try {
        data = JSON.parse(row.data);
      } catch {
        return undefined;
      }
      // The newest assistant message is the turn's outcome; an older quota error is history.
      const error = data.error;
      if (!error || typeof error !== "object") return undefined;
      const type = typeof error.type === "string" ? error.type : "";
      if (!opencodeQuotaTypes.has(type)) return undefined;
      if (type === "provider.quota" && typeof error.status === "number" && error.status !== 429 && error.status !== 402)
        return undefined;
      const message = typeof error.message === "string" ? error.message : "";
      const quotaWindow =
        type === "provider.go-limit"
          ? /weekly/i.test(message)
            ? "wk"
            : /5.?hour/i.test(message)
              ? "5h"
              : /monthly/i.test(message)
                ? "mo"
                : undefined
          : undefined;
      return {
        observedAt: row.time_created,
        ...(quotaWindow ? { quotaWindow } : {}),
        limit: {
          kind: "account",
          label: type === "provider.go-limit" ? "OpenCode Go limit" : "OpenCode quota limit",
        },
      };
    }
  } catch {
    // A missing or migrating database has no refusal to read.
  } finally {
    db?.close();
  }
  return undefined;
}

/** The last rollout event of a Codex session, if any, that reports a full provider window. */
export function codexSessionLimit(
  id: string,
  startedAt: number,
  account: string | undefined = undefined,
  accounts: readonly Account[] = [],
): LimitHit | undefined {
  if (!/^[A-Za-z0-9-]+$/.test(id)) return undefined;
  const home = configuredHome("codex", account, accounts) ?? codexHome();
  let path: string | undefined;
  try {
    for (const match of new Bun.Glob(`sessions/*/*/*/rollout-*-${id}.jsonl`).scanSync({
      cwd: home,
      absolute: true,
    }))
      path = match;
  } catch {
    return undefined;
  }
  if (!path) return undefined;
  let text: string;
  try {
    const size = statSync(path).size;
    const length = Math.min(size, 512 * 1024);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    text = buffer.toString("utf8");
    const firstNewline = text.indexOf("\n");
    if (size > length && firstNewline >= 0) text = text.slice(firstNewline + 1);
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  let pending: LimitHit | undefined;
  for (const line of lines) {
    if (line.includes('"task_complete"') || line.includes('"turn_aborted"')) {
      pending = undefined;
      continue;
    }
    if (!line.includes('"rate_limits"')) continue;
    let event: {
      timestamp?: unknown;
      type?: unknown;
      payload?: {
        type?: unknown;
        rate_limits?: {
          limit_id?: unknown;
          primary?: { used_percent?: unknown; resets_at?: unknown; window_minutes?: unknown } | null;
          secondary?: { used_percent?: unknown; resets_at?: unknown; window_minutes?: unknown } | null;
          rate_limit_reached_type?: unknown;
        } | null;
        info?: { rate_limits?: unknown };
      };
    };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === "event_msg" && event.payload?.type === "task_complete") {
      pending = undefined;
      continue;
    }
    const limits = (event.payload?.rate_limits ?? event.payload?.info?.rate_limits) as
      | {
          limit_id?: unknown;
          primary?: { used_percent?: unknown; resets_at?: unknown; window_minutes?: unknown } | null;
          secondary?: { used_percent?: unknown; resets_at?: unknown; window_minutes?: unknown } | null;
        }
      | null
      | undefined;
    if (!limits) continue;
    if (limits.limit_id !== undefined && limits.limit_id !== "codex") continue;
    const at = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
    if (!Number.isFinite(at) || at < startedAt) continue;
    pending = undefined;
    for (const window of [limits.primary, limits.secondary]) {
      if (!window || typeof window.used_percent !== "number" || window.used_percent < 100) continue;
      const resetsAt =
        typeof window.resets_at === "number" && Number.isFinite(window.resets_at) ? window.resets_at * 1000 : undefined;
      pending = {
        resetsAt,
        observedAt: at,
        ...(windowLabel(window.window_minutes) ? { quotaWindow: windowLabel(window.window_minutes) } : {}),
        limit: { kind: "account", label: "Codex usage limit" },
      };
      break;
    }
  }
  return pending;
}

/** A Pi transcript's final provider refusal, when the provider reported a quota limit rather than a transient error. */
export function piSessionLimit(
  id: string,
  startedAt: number,
  account: string | undefined = undefined,
  accounts: readonly Account[] = [],
): LimitHit | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
  const home = piAgentHome(account, accounts);
  let path: string | undefined;
  try {
    for (const match of new Bun.Glob(`sessions/*/*_${id}.jsonl`).scanSync({ cwd: home, absolute: true })) path = match;
  } catch {
    return undefined;
  }
  if (!path) return undefined;
  let text: string;
  try {
    const size = statSync(path).size;
    const length = Math.min(size, 256 * 1024);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buffer, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    text = buffer.toString("utf8");
    const firstNewline = text.indexOf("\n");
    if (size > length && firstNewline >= 0) text = text.slice(firstNewline + 1);
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line?.includes('"role":"assistant"') && !line?.includes('"role": "assistant"')) continue;
    let entry: {
      timestamp?: unknown;
      message?: {
        role?: unknown;
        stopReason?: unknown;
        provider?: unknown;
        errorMessage?: unknown;
        timestamp?: unknown;
      };
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.message?.role !== "assistant") continue;
    const at =
      typeof entry.message.timestamp === "number"
        ? entry.message.timestamp
        : typeof entry.timestamp === "string"
          ? Date.parse(entry.timestamp)
          : NaN;
    if (!Number.isFinite(at) || at < startedAt) continue;
    // The newest assistant message is the turn's outcome; older quota errors are history.
    if (entry.message.stopReason !== "error") return undefined;
    const error = typeof entry.message.errorMessage === "string" ? entry.message.errorMessage : "";
    if (!/usage limit|usage_limit|insufficient_quota|quota exceeded|quota exhausted|credit balance/i.test(error))
      return undefined;
    const minutes = /Try again in ~?(\d+) min/i.exec(error)?.[1];
    return {
      resetsAt: minutes ? at + Number(minutes) * 60_000 : undefined,
      observedAt: at,
      limit: { kind: "account", label: "usage limit" },
    };
  }
  return undefined;
}

/**
 * Whether a Claude run stopped on its account's usage limit. Claude Code writes the provider's refusal into the
 * conversation's transcript as an assistant record with `error: "rate_limit"`, and `quotaLimits.resetsAt` (seconds)
 * says when the window that refused it resets. Only a record written since `startedAt` is this run's: a resumed
 * conversation still holds the one that ended its previous run.
 */
export function claudeLimit(id: string, startedAt: number, path = findClaudeTranscript(id)): LimitHit | undefined {
  if (!path) return undefined;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!lines[index]?.includes('"rate_limit"')) continue;
    try {
      const record = JSON.parse(lines[index] as string);
      if (record.error !== "rate_limit" || record.isApiErrorMessage !== true) continue;
      const hit = limitRecord(record);
      return hit && hit.at >= startedAt
        ? { resetsAt: hit.resetsAt, observedAt: hit.at, ...(hit.limit ? { limit: hit.limit } : {}) }
        : undefined;
    } catch {
      // A line Claude is still writing is not a record yet.
    }
  }
  return undefined;
}

/**
 * Whether an Antigravity run stopped on its quota. `agy` exits 3 and writes one `AGY_ERROR: {json}` line to stderr, which
 * a pane's output keeps; the refusal is its `status` of `RESOURCE_EXHAUSTED` (code 429). The reset time is only in
 * `short_error`'s closing `Resets in 1h2m3s.`; a refusal without one is a throttle and is not a limit.
 */
export function agyLimit(output: string | undefined, now: number): LimitHit | undefined {
  for (const line of (output ?? "").split("\n").reverse()) {
    const at = line.indexOf("AGY_ERROR: ");
    if (at < 0) continue;
    let error: { status?: unknown; error_code?: unknown; short_error?: unknown };
    try {
      error = JSON.parse(line.slice(at + "AGY_ERROR: ".length));
    } catch {
      continue;
    }
    if (error.status !== "RESOURCE_EXHAUSTED" || error.error_code !== 429) return undefined;
    const reset = /Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\.?$/.exec(String(error.short_error ?? ""));
    const seconds = reset ? Number(reset[1] ?? 0) * 3600 + Number(reset[2] ?? 0) * 60 + Number(reset[3] ?? 0) : 0;
    // A 429 that names no reset is a throttle, not an exhausted quota, and spends nothing.
    return seconds > 0 ? { resetsAt: now + seconds * 1000 } : undefined;
  }
  return undefined;
}

/**
 * Whether `account` of `agent`, read fresh from its provider, is now out of allowance, with when it is not. This is how
 * a Codex run's nonzero exit is told to be a limit: it prints no status code for it, but its provider's own usage
 * read shows the account full.
 */
export function providerLimit(
  agent: Agent,
  account: string | undefined,
  quota: readonly QuotaAccount[],
  now: number,
): LimitHit | undefined {
  const found = quota.find((candidate) => candidate.agent === agent && candidate.name === account);
  const until = found && startLimitedUntil(found, now);
  return until === undefined ? undefined : { resetsAt: Number.isFinite(until) ? until : undefined };
}

/**
 * Whether a child that exited nonzero stopped on its account's usage limit, from the provider's own signal: Muse's
 * session log, the refusal in Claude's transcript, or the account's usage read fresh in `quota` (a recorded limit
 * for OpenCode, whose Go windows alone are not a refusal), or Antigravity's structured `AGY_ERROR` line in the
 * child's `output`.
 */
export function detectLimit(
  record: { agent: Agent; id: string; account?: string; startedAt: number },
  now: number,
  quota: readonly QuotaAccount[],
  output?: string,
  accounts: readonly Account[] = [],
): LimitHit | undefined {
  const reported = providerLimit(record.agent, record.account, quota, now);
  switch (record.agent) {
    case "muse":
      return museLimit(record.id);
    case "claude": {
      const refused = claudeLimit(record.id, record.startedAt);
      return refused ? { ...refused, resetsAt: refused.resetsAt ?? reported?.resetsAt } : undefined;
    }
    case "codex": {
      const account = quota.find((candidate) => candidate.agent === "codex" && candidate.name === record.account);
      const resetsAt = account && startLimitedUntil({ ...account, spentUntil: undefined }, now);
      if (resetsAt === undefined) return undefined;
      const quotaWindow = account?.windows.find(
        (window) => window.percent >= 100 && window.resetsAt === resetsAt,
      )?.label;
      return {
        resetsAt: Number.isFinite(resetsAt) ? resetsAt : undefined,
        quotaWindow,
        observedAt: account?.fetchedAt,
      };
    }
    case "agy": {
      const refused = agyLimit(output, now);
      return refused;
    }
    case "opencode": {
      const hit = opencodeLimit(record.id, record.startedAt, record.account, accounts);
      if (!hit) return undefined;
      if (hit.resetsAt === undefined) {
        const account = quota.find(
          (candidate) =>
            candidate.agent === "opencode" && (candidate.name ?? defaultAccount) === (record.account ?? defaultAccount),
        );
        const window = account?.windows.find(
          (candidate) =>
            (hit.quotaWindow ? candidate.label === hit.quotaWindow : candidate.percent >= 100) &&
            candidate.resetsAt !== undefined &&
            candidate.resetsAt > now,
        );
        if (window?.resetsAt !== undefined) hit.resetsAt = window.resetsAt;
      }
      return hit;
    }
    case "pi":
      return piSessionLimit(record.id, record.startedAt, record.account, accounts);
  }
}
