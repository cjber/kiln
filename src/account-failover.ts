import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { defaultAccount } from "./accounts";
import { claudeRecord } from "./claude-inbox";
import { claudeUsageSince } from "./claude-usage";
import { spendsAccount } from "./limit-scope";
import { forgetReads, type QuotaAccount, readQuota, startLimitedUntil } from "./quota";
import { routeAfterLimit, routeNew, withProviderFallback } from "./routing";
import { type Agent, agentName, type Session } from "./sessions";
import type { Settings } from "./settings";
import {
  claudeRefusedAt,
  handoffReceiptNotice,
  headlessSpawn,
  moveClaude,
  moveToProvider,
  ProviderLaunchUnconfirmed,
} from "./spawn";
import { recordSpent } from "./spent";
import { paneState } from "./tmux";

/** What became of a Claude session found stopped on its account's usage limit. */
export type Failover =
  | { kind: "moved"; session: Session; to: string }
  | { kind: "handoff-started"; agent: Agent; session: Session; to: string; child: string; receipt?: string }
  /** No other account could take it; `reason` says when one has allowance again. */
  | { kind: "stuck"; session: Session; reason: string }
  | { kind: "unconfirmed"; session: Session; agent: Agent }
  | { kind: "failed"; session: Session; to: string; agent: Agent };

const stateDir = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "failover");

/**
 * Take `step` of one refusal for this process alone. The list and the phone server both watch the sessions, so each
 * step is a file only one of them can create; a conversation's older refusals are dropped as a new one is first seen.
 * One watcher's listing can be older than another's, so a newer refusal's steps are never dropped.
 */
function claim(dir: string, id: string, at: number, step: "seen" | "moved" | "failed", note = ""): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const own = `${id}.${at}.`;
  try {
    writeFileSync(join(dir, `${own}${step}`), note, { flag: "wx", mode: 0o600 });
  } catch {
    return false;
  }
  if (step === "seen")
    for (const entry of readdirSync(dir))
      if (entry.startsWith(`${id}.`) && Number(entry.split(".")[1]) < at) rmSync(join(dir, entry), { force: true });
  return true;
}

/** A watcher already claimed this live refusal, so an exit report must not start another continuation. */
export function claimedLiveFailover(id: string, at: number): boolean {
  return /^[A-Za-z0-9-]+$/.test(id) && existsSync(join(stateDir(), `${id}.${at}.moved`));
}

/** The reset time kept when this limit was first seen. */
function seenReset(dir: string, id: string, at: number): number | undefined {
  try {
    return Number(readFileSync(join(dir, `${id}.${at}.seen`), "utf8")) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * When the Claude account `name` has allowance again, by a usage read asked since `since`; undefined if it has some.
 */
async function accountLimitedUntil(
  name: string,
  settings: Settings,
  now: number,
  since: number,
): Promise<number | undefined> {
  // A read from before the limit was reached still shows allowance, and would stand for minutes.
  claudeUsageSince(since);
  const quota = await readQuota(now, settings.accounts).catch(() => []);
  const found = quota.find((account) => account.agent === "claude" && (account.name ?? defaultAccount) === name);
  return found && startLimitedUntil(found, now);
}

let running = false;

/**
 * Continue each interactive Claude session stopped on a usage limit on another Claude account in its own pane,
 * or in a fresh conversation on an available provider when Claude has no other account available. The limit comes from the session's transcript, with the reset time the
 * provider gave, or for a run told to wrap up the one its account's usage first gives; once that time has passed, or
 * while that usage shows allowance left, its own account answers and it is left alone. A run told to wrap up is moved
 * only once Claude's own record says nothing of it runs. A headless spawn is left to its exit report, and a session
 * on a login kiln has no name for is not moved, since nothing says which account is spent. A session no account can
 * take, or one in a directory pinned to its account, is reported once and tried again on every call.
 */
export async function failOverLimited(
  sessions: readonly Session[],
  settings: Settings,
  now = Date.now(),
  dir = stateDir(),
  route: typeof routeNew = routeNew,
  move: typeof moveClaude = moveClaude,
  refusedAt: (id: string) => number | undefined = claudeRefusedAt,
  limitedUntil: typeof accountLimitedUntil = accountLimitedUntil,
  // The session's `activity` says whether it takes a prompt; only Claude's record says that nothing of it still runs.
  quiet: (pid: number) => boolean = (pid) => claudeRecord(pid).status === "idle",
  moveProvider = moveToProvider,
): Promise<Failover[]> {
  if (running) return [];
  running = true;
  const events: Failover[] = [];
  try {
    for (const session of sessions) {
      const { limited, id, place, account } = session;
      if (session.agent !== "claude" || !limited) continue;
      if (!id || !/^[A-Za-z0-9-]+$/.test(id) || account === undefined) continue;
      if (place.kind !== "kiln" || headlessSpawn(place.name)) continue;
      // A refusal from before this process started was another run's, perhaps on another account: the conversation
      // has since been resumed and has not written a record yet.
      if (limited.at < session.startedAt) continue;
      // A wrap-up note names no reset time. The first one the usage gives is kept, so a note that nothing took back
      // ends with that window instead of applying again to a later one.
      const resetsAt =
        limited.resetsAt ?? seenReset(dir, id, limited.at) ?? (await limitedUntil(account, settings, now, limited.at));
      if (resetsAt === undefined || resetsAt <= now) continue;
      const first = claim(dir, id, limited.at, "seen", Number.isFinite(resetsAt) ? String(resetsAt) : "");
      if (first) {
        // A limit that only refuses one model leaves the account's other models working, so it does not spend it.
        // A full window with no reset time is already read as spent, and there is no time to record.
        if (spendsAccount(limited.limit) && Number.isFinite(resetsAt)) {
          const window = limited.limit?.window;
          recordSpent("claude", account, resetsAt, undefined, window ? { observedAt: limited.at, window } : undefined);
        }
        forgetReads();
      }
      const pane = paneState(place.name);
      if (pane !== "gone" && pane.accountPinned) {
        if (first) events.push({ kind: "stuck", session, reason: `this run is pinned to Claude account ${account}` });
        continue;
      }
      let next: Awaited<ReturnType<typeof routeAfterLimit>>;
      try {
        next = await routeAfterLimit("claude", settings, { skip: [account], now, cwd: session.cwd }, route);
      } catch (error) {
        if (first) events.push({ kind: "stuck", session, reason: error instanceof Error ? error.message : "" });
        continue;
      }
      if (!claim(dir, id, limited.at, "moved")) continue;
      // The listing can be seconds old, and a prompt typed since has put the conversation to work again. A wrapped-up
      // run still answers, so a restart must also wait for any background shell, agent or workflow it runs.
      const busy = limited.resetsAt === undefined && !(session.pid !== undefined && quiet(session.pid));
      if (busy || refusedAt(id) !== limited.at) {
        rmSync(join(dir, `${id}.${limited.at}.moved`), { force: true });
        continue;
      }
      // A folder kiln never trusts for Claude, such as the home directory, cannot be restarted unattended.
      const moved = await (next.agent === "claude"
        ? move(place.name, id, session.cwd, next.route, settings)
        : withProviderFallback(
            next,
            settings,
            { cwd: session.cwd, now },
            async (candidate) => {
              next = candidate;
              if (refusedAt(id) !== limited.at) return undefined;
              return moveProvider(candidate.agent, place.name, id, session.cwd, candidate.route, settings);
            },
            route,
          )
      ).catch((error: unknown) => (error instanceof ProviderLaunchUnconfirmed ? error : false));
      if (moved instanceof ProviderLaunchUnconfirmed) {
        events.push({ kind: "unconfirmed", session, agent: next.agent });
        continue;
      }
      const to = next.route.name ?? defaultAccount;
      if (typeof moved === "object") events.push({ kind: "handoff-started", agent: next.agent, session, to, ...moved });
      else if (moved) events.push({ kind: "moved", session, to });
      else {
        // A restart that failed is tried again on the next call, and reported once.
        rmSync(join(dir, `${id}.${limited.at}.moved`), { force: true });
        if (claim(dir, id, limited.at, "failed")) events.push({ kind: "failed", session, to, agent: next.agent });
      }
    }
  } finally {
    running = false;
  }
  return events;
}

/** One line saying what happened, for the list's footer and a desktop notification. */
export function failoverNotice(event: Failover): string {
  const title = event.session.title || "A Claude session";
  const limit = event.session.limited?.limit?.label ?? "usage limit";
  switch (event.kind) {
    case "moved":
      return `${title} reached its ${limit} and moved to Claude account ${event.to}`;
    case "handoff-started":
      return `${title} reached its ${limit}. ${agentName(event.agent)} handoff started on account ${event.to} as ${event.child}. Continuation unconfirmed.${event.agent === "codex" ? ` ${handoffReceiptNotice(event.receipt)}` : ""}`;
    case "stuck":
      return `${title} reached its ${limit}${event.reason ? `: ${event.reason}` : ""}`;
    case "unconfirmed":
      return `${title} reached its ${limit}. Kiln could not confirm what ${agentName(event.agent)} ran. Check the provider history before resuming.`;
    case "failed": {
      const destination = `${agentName(event.agent)} account ${event.to}`;
      return `${title} reached its ${limit} and could not be restarted on ${destination}`;
    }
  }
}

const limitedDir = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "accounts-limited");

/**
 * The accounts that have allowance again: each was seen at its limit, and the time the provider gave for it has now
 * passed with the limit gone. A limited account leaves a file naming that time, and removing the file is what reports
 * it, so of the list and the phone server only one says so, once per limit.
 */
export function availableAgain(quota: readonly QuotaAccount[], now = Date.now(), dir = limitedDir()): string[] {
  const back: string[] = [];
  for (const account of quota) {
    if (account.disabled || account.needsLogin) continue;
    const path = join(dir, `${account.agent}.${account.name ?? defaultAccount}`);
    const until = startLimitedUntil(account, now);
    let recorded: number | undefined;
    try {
      recorded = Number(readFileSync(path, "utf8"));
    } catch {
      // Never seen at a limit, or the other watcher reported it first.
    }
    if (until !== undefined) {
      // A later read can give an earlier time than the run that hit the limit did; the latest one stands.
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, String(Math.max(until, recorded ?? 0)), { mode: 0o600 });
      continue;
    }
    // A limit recorded with no known end has ended when the provider stops reporting it.
    if (account.source === "none" || recorded === undefined || (Number.isFinite(recorded) && recorded > now)) continue;
    try {
      unlinkSync(path);
    } catch {
      continue;
    }
    back.push(account.name === undefined ? account.agent : `${account.agent} account ${account.name}`);
  }
  return back;
}
