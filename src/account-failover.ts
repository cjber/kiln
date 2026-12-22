import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { defaultAccount } from "./accounts";
import { agyConversationLimit } from "./agy-conversation";
import { claudeRecord } from "./claude-inbox";
import { claudeUsageSince } from "./claude-usage";
import { spendsAccount } from "./limit-scope";
import { codexSessionLimit, opencodeLimit, piSessionLimit } from "./limits";
import { post } from "./mailbox";
import { accountTransferNotice, accountTransferShown, spawnReportSender } from "./messages";
import { museLimit } from "./muse-limit";
import { forgetReads, type QuotaAccount, readQuota, startLimitedUntil } from "./quota";
import { fallbackAgents, routeAfterLimit, routeNew, withProviderFallback } from "./routing";
import { rebindOrchestrator, spawnRecord } from "./saved-sessions";
import { type Agent, agentName, type Session, sessionIdentity, sessionParents } from "./sessions";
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
import { paneOutput, paneState } from "./tmux";
import type { Limited } from "./transcript";

/** What became of a Claude session found stopped on its account's usage limit. */
export type Failover =
  | { kind: "moved"; session: Session; to: string }
  | { kind: "handoff-started"; agent: Agent; session: Session; to: string; child: string; receipt?: string }
  /** A moved Claude conversation is waiting at its account transfer chooser for the person to choose. */
  | { kind: "account-transfer"; session: Session; to: string }
  /** No other account could take it; `reason` says when one has allowance again. */
  | { kind: "stuck"; session: Session; reason: string }
  | { kind: "unconfirmed"; session: Session; agent: Agent }
  | { kind: "failed"; session: Session; to: string; agent: Agent; reason?: string };

const stateDir = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "failover");

/** When kiln last moved the Claude conversation `id` in this claim directory, if it did. */
function movedClaimAt(dir: string, id: string): number | undefined {
  try {
    const prefix = `${id}.`;
    let latest: number | undefined;
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith(prefix) || !entry.endsWith(".moved")) continue;
      const at = Number(entry.slice(prefix.length, -".moved".length));
      if (Number.isSafeInteger(at) && (latest === undefined || at > latest)) latest = at;
    }
    return latest;
  } catch {
    return undefined;
  }
}

/** When kiln moved `session`, from its failover claim or the saved spawn record it wrote. */
function movedAt(dir: string, session: Session): number | undefined {
  if (!session.id) return undefined;
  const claimed = movedClaimAt(dir, session.id);
  if (claimed !== undefined) return claimed;
  if (session.place.kind !== "kiln") return undefined;
  const record = spawnRecord(session.place.name);
  return record?.agent === "claude" && record.id === session.id && record.tried ? record.startedAt : undefined;
}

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
 * When the account `name` of `agent` has allowance again, by a usage read asked since `since`; undefined if it has
 * some. An explicit OpenCode limit names the quota window it exhausted, whose reset time the usage read carries.
 */
async function accountLimitedUntil(
  agent: Agent,
  name: string,
  settings: Settings,
  now: number,
  since: number,
  quotaWindow?: string,
): Promise<number | undefined> {
  // A read from before the limit was reached still shows allowance, and would stand for minutes.
  if (agent === "claude") claudeUsageSince(since);
  else forgetReads();
  const quota = await readQuota(now, settings.accounts, settings.agents?.agy).catch(() => []);
  const found = quota.find((account) => account.agent === agent && (account.name ?? defaultAccount) === name);
  if (!found) return undefined;
  if (agent === "opencode") {
    const window = found.windows.find(
      (candidate) =>
        (quotaWindow ? candidate.label === quotaWindow : candidate.percent >= 100) &&
        candidate.resetsAt !== undefined &&
        candidate.resetsAt > now,
    );
    if (window?.resetsAt !== undefined) return window.resetsAt;
  }
  return startLimitedUntil(found, now);
}

/** The limit a non-Claude session's own provider recorded, when this run hit one. */
function detectedLimit(session: Session, now: number, settings: Settings): Limited | undefined {
  if (!session.id) return undefined;
  if (session.agent === "muse") {
    const hit = museLimit(session.id);
    const at = Math.trunc(hit?.observedAt ?? session.lastActiveAt ?? session.startedAt);
    if (!hit || at < session.startedAt) return undefined;
    return {
      at,
      ...(hit.resetsAt !== undefined ? { resetsAt: hit.resetsAt } : {}),
      limit: hit.limit ?? { kind: "account", label: "usage limit" },
    };
  }
  if (session.agent === "opencode") {
    const hit = opencodeLimit(session.id, session.startedAt, session.account, settings.accounts);
    const at = Math.trunc(hit?.observedAt ?? session.lastActiveAt ?? session.startedAt);
    if (!hit || at < session.startedAt) return undefined;
    return {
      at,
      ...(hit.quotaWindow !== undefined ? { quotaWindow: hit.quotaWindow } : {}),
      limit: hit.limit ?? { kind: "account", label: "usage limit" },
    };
  }
  if (session.agent === "codex") {
    const hit = codexSessionLimit(session.id, session.startedAt, session.account, settings.accounts);
    if (hit?.observedAt === undefined || Math.trunc(hit.observedAt) < session.startedAt) return undefined;
    return {
      at: Math.trunc(hit.observedAt),
      ...(hit.resetsAt !== undefined ? { resetsAt: hit.resetsAt } : {}),
      ...(hit.quotaWindow !== undefined ? { quotaWindow: hit.quotaWindow } : {}),
      limit: hit.limit ?? { kind: "account", label: "usage limit" },
    };
  }
  if (session.agent === "pi") {
    const hit = piSessionLimit(session.id, session.startedAt, session.account, settings.accounts);
    if (hit?.observedAt === undefined || Math.trunc(hit.observedAt) < session.startedAt) return undefined;
    return {
      at: Math.trunc(hit.observedAt),
      ...(hit.resetsAt !== undefined ? { resetsAt: hit.resetsAt } : {}),
      limit: hit.limit ?? { kind: "account", label: "usage limit" },
    };
  }
  if (session.agent === "agy") {
    if (session.place.kind !== "kiln" || session.activity === "working") return undefined;
    const hit = agyConversationLimit(session.id, now);
    if (!hit?.resetsAt) return undefined;
    const at = Math.trunc(hit.observedAt ?? session.lastActiveAt ?? session.startedAt);
    if (at < session.startedAt) return undefined;
    return {
      at,
      resetsAt: hit.resetsAt,
      limit: hit.limit ?? { kind: "account", label: "usage limit" },
    };
  }
  return undefined;
}

let running = false;

/** The transfer choosers this process has reported. Each watcher shows its own, since only the list has a person. */
const reportedTransfers = new Set<string>();

/**
 * Continue each interactive session stopped on a usage limit on another account of its provider in its own pane,
 * or in a fresh conversation on the provider with the most allowance left when none of its own accounts can take it.
 * The limit comes from the provider's own record: Claude's transcript, Muse's session log, an OpenCode assistant
 * error, a Codex rollout's full window, a Pi transcript's final refusal, or an agy conversation's last error. Once the
 * reset time has passed, or while the account's usage shows allowance left, its own account answers and it is left
 * alone. A run told to wrap up is moved only once Claude's own record says nothing of it runs. A headless spawn is
 * left to its exit report, and a Claude session on a login kiln has no name for is not moved. A session no account can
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
  const parents = sessionParents(sessions);
  const transfer = (session: Session, to: string, at: number): boolean => {
    const key = join(dir, `${session.id}.${at}`);
    if (!session.id || reportedTransfers.has(key)) return false;
    reportedTransfers.add(key);
    const event: Failover = { kind: "account-transfer", session, to };
    events.push(event);
    const name = sessionIdentity(session);
    const parent = parents.get(session);
    const recordedParent = session.place.kind === "kiln" ? spawnRecord(session.place.name)?.parent : undefined;
    const parentId = parent ? sessionIdentity(parent) : (session.spawnParent ?? recordedParent);
    if (parentId && parentId !== name) {
      try {
        const named = session.title ? `${session.title} (${name})` : name;
        // The id names this move, so another watcher's report of it is the same message and a later move's is not.
        const messageId = `transfer:${name}:${at}`;
        post(spawnReportSender(name), parentId, accountTransferNotice(named), undefined, undefined, messageId);
      } catch {
        // A full mailbox or a send limit leaves the person's notice in the list.
      }
    }
    return true;
  };
  try {
    for (const session of sessions) {
      const { id, place } = session;
      if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) continue;
      if (place.kind !== "kiln" || headlessSpawn(place.name)) continue;
      // A Claude conversation kiln moved can stop at its account transfer chooser on the next listing.
      if (session.agent === "claude" && session.activity === "waiting") {
        const at = movedAt(dir, session);
        if (at !== undefined && !reportedTransfers.has(join(dir, `${id}.${at}`)))
          if (accountTransferShown(paneOutput(place.name))) transfer(session, session.account ?? defaultAccount, at);
      }
      if (session.agent === "claude" && session.account === undefined) continue;
      if (!session.limited && session.activity === "working") continue;
      const account = session.account ?? defaultAccount;
      const fromProvider = session.limited === undefined;
      const limited = session.limited ?? detectedLimit(session, now, settings);
      if (!limited) continue;
      const at = Math.trunc(limited.at);
      // A refusal from before this process started was another run's, perhaps on another account: the conversation
      // has since been resumed and has not written a record yet.
      if (at < session.startedAt) continue;
      const claimId = session.agent === "claude" ? id : `${session.agent}-${id}`;
      if (existsSync(join(dir, `${claimId}.${at}.moved`))) continue;
      // A wrap-up note names no reset time. The first one the usage gives is kept, so a note that nothing took back
      // ends with that window instead of applying again to a later one.
      let resetsAt = seenReset(dir, claimId, at) ?? limited.resetsAt;
      if (resetsAt === undefined)
        resetsAt = await limitedUntil(session.agent, account, settings, now, at, limited.quotaWindow);
      if (resetsAt !== undefined && resetsAt <= now) continue;
      // A Claude wrap-up with neither a reset nor an explicit refusal cannot be moved yet.
      if (resetsAt === undefined && session.agent === "claude") continue;
      if (resetsAt === undefined && session.agent !== "claude") {
        // A usage read that now shows allowance means the provider already recovered; Pi reports no numbers.
        const quota = await readQuota(now, settings.accounts, settings.agents?.agy).catch(() => undefined);
        const found = quota?.find(
          (candidate) => candidate.agent === session.agent && (candidate.name ?? defaultAccount) === account,
        );
        if (found && found.windows.length > 0) {
          const full = found.windows.some(
            (window) =>
              window.percent >= 100 &&
              (window.resetsAt === undefined || window.resetsAt > now) &&
              (limited.quotaWindow === undefined || window.label === limited.quotaWindow),
          );
          if (!full && startLimitedUntil(found, now) === undefined) continue;
        }
      }
      const first = claim(dir, claimId, at, "seen", Number.isFinite(resetsAt) ? String(resetsAt) : "");
      if (first) {
        // A limit that only refuses one model leaves the account's other models working, so it does not spend it.
        // A full window with no reset time is already read as spent, and there is no time to record.
        if (spendsAccount(limited.limit) && resetsAt !== undefined && Number.isFinite(resetsAt)) {
          const window = limited.quotaWindow ?? limited.limit?.window;
          recordSpent(session.agent, account, resetsAt, undefined, window ? { observedAt: at, window } : undefined);
        }
        forgetReads();
      }
      const pane = paneState(place.name);
      if (pane !== "gone" && pane.accountPinned) {
        if (first)
          events.push({
            kind: "stuck",
            session,
            reason: `this run is pinned to ${agentName(session.agent)} account ${account}`,
          });
        continue;
      }
      let next: Awaited<ReturnType<typeof routeAfterLimit>>;
      try {
        next = await routeAfterLimit(
          session.agent,
          settings,
          {
            skip: [account],
            now,
            cwd: session.cwd,
            ...(resetsAt === undefined && session.agent !== "claude" ? { sameProvider: false } : {}),
          },
          route,
        );
      } catch (error) {
        if (first) events.push({ kind: "stuck", session, reason: error instanceof Error ? error.message : "" });
        continue;
      }
      if (!claim(dir, claimId, at, "moved")) continue;
      // The listing can be seconds old, and a prompt typed since has put the conversation to work again. A wrapped-up
      // run still answers, so a restart must also wait for any background shell, agent or workflow it runs.
      const busy =
        limited.resetsAt === undefined &&
        session.agent === "claude" &&
        !(session.pid !== undefined && quiet(session.pid));
      const changed = session.agent === "claude" ? refusedAt(id) !== at : session.activity === "working";
      if (busy || changed) {
        rmSync(join(dir, `${claimId}.${at}.moved`), { force: true });
        continue;
      }
      // A folder kiln never trusts for Claude, such as the home directory, cannot be restarted unattended.
      const to = next.route.name ?? defaultAccount;
      const outcome = await (next.agent === session.agent && session.agent === "claude"
        ? move(place.name, id, session.cwd, next.route, settings)
        : withProviderFallback(
            next,
            settings,
            {
              cwd: session.cwd,
              now,
              ...(resetsAt === undefined && session.agent !== "claude"
                ? { fallbacks: fallbackAgents.filter((agent) => agent !== session.agent) }
                : {}),
            },
            async (candidate) => {
              next = candidate;
              const stale =
                session.agent === "claude"
                  ? refusedAt(id) !== at
                  : session.activity === "working" ||
                    (fromProvider && detectedLimit(session, now, settings)?.at !== at);
              if (stale) return undefined;
              return moveProvider(
                candidate.agent,
                place.name,
                id,
                session.cwd,
                candidate.route,
                settings,
                session.agent,
                session.title,
                account,
              );
            },
            route,
          )
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const reportFailed = (reason?: string) => {
        // A restart that failed is tried again on the next call, and reported once.
        rmSync(join(dir, `${claimId}.${at}.moved`), { force: true });
        if (claim(dir, claimId, at, "failed"))
          events.push({ kind: "failed", session, to, agent: next.agent, ...(reason ? { reason } : {}) });
      };
      if ("error" in outcome) {
        if (outcome.error instanceof ProviderLaunchUnconfirmed) {
          events.push({ kind: "unconfirmed", session, agent: next.agent });
          continue;
        }
        const reason =
          outcome.error instanceof Error
            ? outcome.error.message
            : typeof outcome.error === "string"
              ? outcome.error
              : undefined;
        reportFailed(reason);
        continue;
      }
      const moved = outcome.value;
      const finalTo = next.route.name ?? defaultAccount;
      if (typeof moved === "object" && moved !== null) {
        const handoff = moved as { child: string; receipt?: string };
        rebindOrchestrator(
          { identity: sessionIdentity(session), pane: place.name },
          { identity: handoff.child, pane: null, agent: next.agent, account: finalTo, startedAt: now },
        );
        events.push({
          kind: "handoff-started",
          agent: next.agent,
          session,
          to: finalTo,
          ...handoff,
        });
      } else if (moved === true) {
        rebindOrchestrator({ identity: sessionIdentity(session), pane: place.name }, { account: finalTo });
        if (session.agent === "claude" && accountTransferShown(paneOutput(place.name))) {
          if (!transfer(session, finalTo, at)) events.push({ kind: "moved", session, to: finalTo });
        } else events.push({ kind: "moved", session, to: finalTo });
      } else reportFailed();
    }
  } finally {
    running = false;
  }
  return events;
}

/** One line saying what happened, for the list's footer and a desktop notification. */
export function failoverNotice(event: Failover): string {
  const title =
    event.session.title ||
    (event.session.agent === "claude" ? "A Claude session" : `A ${agentName(event.session.agent)} session`);
  const limit = event.session.limited?.limit?.label ?? "usage limit";
  switch (event.kind) {
    case "moved":
      return `${title} reached its ${limit} and moved to ${agentName(event.session.agent)} account ${event.to}`;
    case "account-transfer":
      return accountTransferNotice(title);
    case "handoff-started":
      return `${title} reached its ${limit}. ${agentName(event.agent)} handoff started on account ${event.to} as ${event.child}. Continuation unconfirmed.${event.agent === "codex" ? ` ${handoffReceiptNotice(event.receipt)}` : ""}`;
    case "stuck":
      return `${title} reached its ${limit}${event.reason ? `: ${event.reason}` : ""}`;
    case "unconfirmed":
      return `${title} reached its ${limit}. Kiln could not confirm what ${agentName(event.agent)} ran. Check the provider history before resuming.`;
    case "failed": {
      const destination = `${agentName(event.agent)} account ${event.to}`;
      return `${title} reached its ${limit} and could not be restarted on ${destination}${event.reason ? `: ${event.reason}` : ""}`;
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
