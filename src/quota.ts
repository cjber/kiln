import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import { type Account, defaultAccount, piHome } from "./accounts";
import { type AgyBucket, agyGroup, agyModel, agyModelGroup, agyQuotaWindows, agyUsage } from "./agy-usage";
import { claudeNeedsLogin, claudeSignedIn, claudeUsage, forgetClaudeUsage } from "./claude-usage";
import { codexHome, codexRateLimits } from "./codex";
import { museRecentLimit } from "./muse-limit";
import { forgetMuseAllowances, museAllowance } from "./muse-usage";
import { forgetAllowances, opencodeAllowance } from "./opencode-usage";
import type { Agent } from "./sessions";
import { claudeSpentUntil, codexSpentUntil, spentUntil } from "./spent";
import { color } from "./tui";

/** One rate-limit window an agent's provider reports: how much of it is used and when it resets. */
export type QuotaWindow = { label: string; percent: number; resetsAt?: number };

/** One account of one agent. `windows` is empty for an agent whose provider reports nothing kiln can read. */
export type QuotaAccount = {
  agent: Agent;
  /** Which of the agent's accounts; absent for an agent with one. */
  name?: string;
  windows: QuotaWindow[];
  /** The provider ended a run on its limit: out of allowance until then, ms. */
  spentUntil?: number;
  /** The settings say never to start a run on it. */
  disabled?: boolean;
  /** Its login has ended and nothing but signing in again brings it back, so no run can start on it. */
  needsLogin?: boolean;
  /** When the provider's numbers were read, ms; absent when they are live. */
  fetchedAt?: number;
  /** Where the numbers came from, for diagnosing a wrong one. */
  source: "claude-usage" | "codex-daemon" | "codex-rollout" | "muse-usage" | "opencode-go" | "agy-statusline" | "none";
  agyBuckets?: AgyBucket[];
  /** The Antigravity model group of the model kiln starts agy with, when its buckets name that group. */
  agyGroup?: string;
};

/** When the account has allowance again, if the provider says it has none now: a run found it spent, or a window is full. */
function limitedUntil(account: QuotaAccount, now: number): number | undefined {
  if (account.windows.some((window) => window.percent >= 100 && window.resetsAt === undefined)) return Infinity;
  const ends = [
    account.spentUntil,
    ...account.windows.filter((window) => window.percent >= 100).map((window) => window.resetsAt),
  ].filter((at): at is number => at !== undefined && at > now);
  return ends.length ? Math.max(...ends) : undefined;
}

/**
 * The model groups of an Antigravity account whose allowance is used up, each with when it returns. A bucket id is its
 * group and its window (`gemini-5h`, `3p-weekly`); a group is full while any of its windows is.
 */
export function agyFullGroups(account: QuotaAccount, now: number): { group: string; until: number }[] {
  const groups = new Map<string, number | undefined>();
  for (const window of account.windows) {
    const group = agyGroup(window.label);
    const full = window.percent >= 100 ? (window.resetsAt ?? Number.POSITIVE_INFINITY) : undefined;
    groups.set(group, full === undefined ? groups.get(group) : Math.max(full, groups.get(group) ?? 0));
  }
  return [...groups].flatMap(([group, until]) => (until !== undefined && until > now ? [{ group, until }] : []));
}

/**
 * When a new run may not start on the account. Everywhere but OpenCode and Antigravity that is {@link limitedUntil}.
 * OpenCode's windows are OpenCode Go's alone, one provider of the many an opencode session runs on, and Go itself keeps
 * answering past a full monthly window, so a full Go window ranks the account last but never refuses a start; only
 * a limit a run actually ended on, recorded as `spentUntil`, does. Antigravity buckets cover model groups, and a run
 * kiln starts uses one model, so the account is spent while that model's group (`agyGroup`) is full, whatever the
 * others have left. With that group unknown, one full group leaves the others startable (`agyFullGroups` names it);
 * only when every group is full, or a run recorded a limit, is no model left to start.
 */
export function startLimitedUntil(account: QuotaAccount, now: number): number | undefined {
  if (account.agent !== "opencode" && account.agent !== "agy") return limitedUntil(account, now);
  const recorded = account.spentUntil !== undefined && account.spentUntil > now ? account.spentUntil : undefined;
  if (account.agent === "opencode") return recorded;
  const groups = new Set(account.windows.map((window) => agyGroup(window.label)));
  const full = agyFullGroups(account, now);
  const exhausted =
    account.agyGroup !== undefined
      ? full.find((item) => item.group === account.agyGroup)?.until
      : groups.size > 0 && full.length === groups.size
        ? Math.min(...full.map((item) => item.until))
        : undefined;
  return recorded === undefined ? exhausted : Math.max(recorded, exhausted ?? 0);
}

const staleMs = 30 * 60_000;

function piSignedIn(home = piHome()): boolean {
  try {
    const auth = JSON.parse(readFileSync(join(home, "auth.json"), "utf8")) as unknown;
    return Boolean(auth && typeof auth === "object" && !Array.isArray(auth) && Object.keys(auth).length);
  } catch {
    return false;
  }
}

function windowLabel(minutes: number | null | undefined): string {
  if (!minutes) return "limit";
  if (minutes % 10080 === 0) return minutes === 10080 ? "wk" : `${minutes / 10080}wk`;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
}

/** A window whose reset time has passed describes a window that no longer exists, so it is not shown. */
function current(windows: QuotaWindow[], now: number): QuotaWindow[] {
  return windows.filter((window) => window.resetsAt === undefined || window.resetsAt > now);
}

type RolloutLimit = { used_percent: number; window_minutes: number | null; resets_at: number | null } | null;

/** Paths in Codex history can disappear or become unreadable while a scan is in progress. */
function unavailableRollout(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
}

function availableRollout<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!unavailableRollout(error)) throw error;
  }
}

/** Read only as far back as the last quota event, keeping a line whole across chunk boundaries. */
function* rolloutLines(path: string): Generator<string> {
  const fd = availableRollout(() => openSync(path, "r"));
  if (fd === undefined) return;
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const parts: Buffer[] = [];
    for (let offset = fstatSync(fd).size; offset > 0; ) {
      const start = Math.max(0, offset - chunk.length);
      const count = readSync(fd, chunk, 0, offset - start, start);
      offset = start;
      const bytes = chunk.subarray(0, count);
      let end = count;
      while (end > 0) {
        const newline = bytes.lastIndexOf(10, end - 1);
        if (newline < 0) break;
        if (parts.length > 0) {
          parts.push(bytes.subarray(newline + 1, end));
          yield Buffer.concat(parts.reverse()).toString("utf8");
          parts.length = 0;
        } else {
          yield bytes.toString("utf8", newline + 1, end);
        }
        end = newline;
      }
      if (end > 0) parts.push(Buffer.from(bytes.subarray(0, end)));
    }
    if (parts.length > 0) yield Buffer.concat(parts.reverse()).toString("utf8");
  } catch (error) {
    if (!unavailableRollout(error)) throw error;
  } finally {
    closeSync(fd);
  }
}

/** The newest `rate_limits` a Codex session recorded, for when no daemon is running to ask. */
export function codexRollout(now: number, home = codexHome()): QuotaAccount | undefined {
  const sessions = join(home, "sessions");
  let latest: QuotaAccount | undefined;
  const entries = (dir: string): string[] => availableRollout(() => readdirSync(dir)) ?? [];
  const newest = (dir: string): string[] => entries(dir).sort().reverse();
  for (const year of newest(sessions).slice(0, 1))
    for (const month of newest(join(sessions, year)).slice(0, 2))
      for (const day of newest(join(sessions, year, month)).slice(0, 3)) {
        const folder = join(sessions, year, month, day);
        const files = entries(folder)
          .filter((name) => name.startsWith("rollout-") && name.endsWith(".jsonl"))
          .flatMap((name) => {
            const path = join(folder, name);
            const stat = availableRollout(() => statSync(path));
            return stat?.isFile() ? [{ path, at: stat.mtimeMs }] : [];
          })
          .sort((a, b) => b.at - a.at);
        for (const file of files.slice(0, 5)) {
          for (const line of rolloutLines(file.path)) {
            if (!line.includes('"rate_limits"')) continue;
            try {
              const event = JSON.parse(line) as {
                timestamp?: string;
                payload?: {
                  rate_limits?: { limit_id?: string; primary: RolloutLimit; secondary: RolloutLimit } | null;
                };
              };
              const limits = event.payload?.rate_limits;
              if (!limits || (limits.limit_id !== undefined && limits.limit_id !== "codex")) continue;
              const timestamp = event.timestamp ? Date.parse(event.timestamp) : NaN;
              const fetchedAt = Number.isFinite(timestamp) ? timestamp : undefined;
              if (latest && (fetchedAt === undefined || fetchedAt <= (latest.fetchedAt ?? -Infinity))) {
                if (fetchedAt === undefined) continue;
                break;
              }
              const windows = [limits.primary, limits.secondary].flatMap((limit) =>
                limit
                  ? [
                      {
                        label: windowLabel(limit.window_minutes),
                        percent: limit.used_percent,
                        resetsAt: limit.resets_at ? limit.resets_at * 1000 : undefined,
                      },
                    ]
                  : [],
              );
              latest = { agent: "codex", windows: current(windows, now), fetchedAt, source: "codex-rollout" };
              if (fetchedAt !== undefined) break;
            } catch {}
          }
        }
      }
  return latest;
}

const codexEveryMs = 30_000;
const codexReads = new Map<string, { at: number; account: QuotaAccount | undefined }>();

/** One Codex home's plan limits: the running daemon's answer, else the last session's record. Asked at most every 30 s. */
export async function codexAccount(now: number, home?: string): Promise<QuotaAccount | undefined> {
  const key = codexHome(home);
  const read = codexReads.get(key);
  if (read && now - read.at < codexEveryMs) return read.account;
  const live = await codexRateLimits(home);
  const account: QuotaAccount | undefined = live
    ? {
        agent: "codex",
        windows: current(
          [live.primary, live.secondary].flatMap((limit) =>
            limit
              ? [
                  {
                    label: windowLabel(limit.windowDurationMins),
                    percent: limit.usedPercent,
                    resetsAt: limit.resetsAt ? limit.resetsAt * 1000 : undefined,
                  },
                ]
              : [],
          ),
          now,
        ),
        source: "codex-daemon",
        fetchedAt: now,
      }
    : codexRollout(now, key);
  codexReads.set(key, { at: now, account });
  return account;
}

/**
 * Every agent account's plan usage, as its provider reports it. Claude's comes from the usage meter Claude Code's own
 * `/usage` view reads, for each config dir that is signed in. OpenCode Go's allowance comes from the usage
 * endpoint OpenCode's own Console view reads. Muse comes from its native usage command.
 */
export async function readQuota(
  now = Date.now(),
  accounts: readonly Account[] = [],
  agyCommand?: readonly string[],
): Promise<QuotaAccount[]> {
  const named = (agent: Account["agent"]) => accounts.filter((account) => account.agent === agent);
  // An agent with configured accounts names its own home too, so every row says which login it is.
  const codexRead = Promise.all([
    codexAccount(now),
    ...named("codex").map((account) => codexAccount(now, account.home)),
  ]);
  const codexNames = named("codex").length ? [defaultAccount, ...named("codex").map((account) => account.name)] : [];
  const museNamed = named("muse");
  // Shared history cannot identify the account once more than one login can run Muse.
  const museLimit = museNamed.length ? undefined : museRecentLimit(now);
  const museRead = Promise.all(
    [
      { name: museNamed.length ? defaultAccount : undefined, home: undefined },
      ...museNamed.map((account) => ({ name: account.name, home: account.home })),
    ].map(async ({ name, home }): Promise<QuotaAccount> => {
      const allowance = await museAllowance(now, home);
      const windows = current(allowance?.windows ?? [], now);
      const confirmedHeadroom =
        allowance?.fetchedAt !== undefined &&
        museLimit?.observedAt !== undefined &&
        allowance.fetchedAt > museLimit.observedAt &&
        windows.some((window) => window.label === "5h" && window.percent < 100) &&
        windows.some((window) => window.label === "wk" && window.percent < 100);
      return {
        agent: "muse",
        name,
        windows,
        fetchedAt: allowance?.fetchedAt,
        ...(confirmedHeadroom || museLimit?.resetsAt === undefined ? {} : { spentUntil: museLimit.resetsAt }),
        source: allowance ? "muse-usage" : "none",
      };
    }),
  );
  const opencodeHomes = [
    { name: named("opencode").length ? defaultAccount : undefined, home: undefined },
    ...named("opencode").map((account) => ({ name: account.name, home: account.home })),
  ];
  const opencodeRead = Promise.all(
    opencodeHomes.map(async ({ name, home }): Promise<QuotaAccount> => {
      const allowance = await opencodeAllowance(now, home);
      return {
        agent: "opencode",
        name,
        windows: current(allowance?.windows ?? [], now),
        source: allowance ? "opencode-go" : "none",
        fetchedAt: allowance?.fetchedAt,
      };
    }),
  );
  const claudeHomes = [
    // With no Claude accounts configured the one login is whichever config dir kiln's own environment names.
    named("claude").length
      ? { name: defaultAccount, home: undefined }
      : { name: undefined, home: process.env.CLAUDE_CONFIG_DIR || undefined },
    ...named("claude").map((account) => ({ name: account.name, home: account.home })),
  ];
  const claudeRead = Promise.all(
    claudeHomes.map(async ({ name, home }): Promise<QuotaAccount> => {
      if (!claudeSignedIn(home))
        return { agent: "claude", name, windows: [], source: "none", ...(name ? { needsLogin: true } : {}) };
      const usage = await claudeUsage(now, home);
      return {
        agent: "claude",
        name,
        windows: current(usage?.windows ?? [], now),
        ...(usage ? { fetchedAt: usage.fetchedAt } : {}),
        ...(claudeNeedsLogin(now, home) ? { needsLogin: true } : {}),
        source: usage ? "claude-usage" : "none",
      };
    }),
  );
  const piNamed = named("pi");
  const piHomes = [
    { name: piNamed.length ? defaultAccount : undefined, home: undefined },
    ...piNamed.map((account) => ({ name: account.name, home: account.home })),
  ];
  const piRead = Promise.all(
    piHomes.map(
      async ({ name, home }): Promise<QuotaAccount> => ({
        agent: "pi",
        name,
        windows: [],
        source: "none",
        ...(name && !piSignedIn(home ?? piHome()) ? { needsLogin: true } : {}),
      }),
    ),
  );
  const [codex, muse, opencode, claude, pi] = await Promise.all([
    codexRead,
    museRead,
    opencodeRead,
    claudeRead,
    piRead,
  ]);
  const agy = agyUsage();
  // Without the agy command (a caller that reads no agy row) the model is not looked up, so agy's settings go unread.
  const agyRuns = agy && agyCommand && agyModel(agyCommand);
  const agyRunsGroup = agy && agyRuns ? agyModelGroup(agyRuns, agy.buckets) : undefined;
  const listed = [
    ...claude,
    ...codex.map(
      (account, index): QuotaAccount => ({
        ...(account ?? { agent: "codex", windows: [], source: "none" }),
        name: codexNames[index],
      }),
    ),
    ...muse,
    ...opencode,
    {
      agent: "agy",
      windows: agy ? current(agyQuotaWindows(agy), now) : [],
      fetchedAt: agy?.observedAt,
      source: agy ? "agy-statusline" : "none",
      agyBuckets: agy?.buckets,
      ...(agyRunsGroup ? { agyGroup: agyRunsGroup } : {}),
    },
    ...pi,
  ] satisfies QuotaAccount[];
  return listed.map((account) => {
    const recorded =
      account.agent === "claude"
        ? claudeSpentUntil(account.name, now, account.windows, account.fetchedAt)
        : account.agent === "codex"
          ? codexSpentUntil(account.name, now, account.windows, account.fetchedAt)
          : spentUntil(account.agent, account.name, now);
    const until = Math.max(recorded ?? 0, account.spentUntil ?? 0);
    return until > now ? { ...account, spentUntil: until } : account;
  });
}

/** Drop the cached provider reads, so the next one is fresh: a run just ended on a limit and the footer must say so. */
export function forgetReads(): void {
  forgetClaudeUsage();
  codexReads.clear();
  forgetAllowances();
  forgetMuseAllowances();
}

type FooterColor = (typeof color)[keyof typeof color];

export type FooterSegment = { text: string; fg: FooterColor };

function headroomColor(percent: number): FooterColor {
  return percent >= 85 ? color.red : percent >= 60 ? color.yellow : color.green;
}

function untilReset(resetsAt: number, now: number): string {
  const minutes = Math.max(0, Math.round((resetsAt - now) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
  return `${Math.floor(minutes / 1440)}d${Math.floor((minutes % 1440) / 60)}h`;
}

function resetDay(resetsAt: number): string {
  return new Date(resetsAt).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/**
 * The footer: one line per account, in agent order, so each account's numbers stay readable:
 * `claude jenny 50%·5h 38%·wk` on its own line, then the next account. A window past 85% adds when it resets
 * (`96%·5h ↻1h20`); a read older than 30 minutes is dimmed, an account a run found spent shows
 * `spent ↻Nov 23` in red, and one whose login has ended shows `login` in red instead of numbers.
 */
export function quotaFooter(accounts: readonly QuotaAccount[], now: number): FooterSegment[][] {
  const lines: FooterSegment[][] = [];
  for (const agent of ["claude", "codex", "muse", "opencode", "agy", "pi"] as const) {
    for (const account of accounts.filter((candidate) => candidate.agent === agent)) {
      const line: FooterSegment[] = [{ text: agent, fg: color.fgDim }];
      const stale = account.fetchedAt !== undefined && now - account.fetchedAt > staleMs;
      if (account.name) line.push({ text: ` ${account.name}`, fg: stale ? color.comment : color.fg });
      if (account.needsLogin) {
        // Its last numbers describe a login no run can use.
        line.push({ text: " login", fg: color.red });
        lines.push(line);
        continue;
      }
      const until = startLimitedUntil(account, now);
      if (until !== undefined) {
        const reset = Number.isFinite(until) ? ` ↻${resetDay(until)}` : "";
        line.push({ text: ` spent${reset}`, fg: color.red });
      }
      for (const window of account.windows) {
        const reset = window.percent >= 85 && window.resetsAt ? ` ↻${untilReset(window.resetsAt, now)}` : "";
        line.push({
          text: ` ${Math.round(window.percent)}%·${window.label}${reset}`,
          fg: stale ? color.comment : headroomColor(window.percent),
        });
      }
      if (!account.windows.length) line.push({ text: " usage unknown", fg: color.comment });
      else if (account.source === "codex-rollout") line.push({ text: " (session history)", fg: color.comment });
      else if (account.source === "opencode-go")
        line.push({ text: until === undefined ? " (Go, launch allowed)" : " (Go)", fg: color.comment });
      lines.push(line);
    }
  }
  return lines;
}
