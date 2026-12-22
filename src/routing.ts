import {
  type Account,
  accountDisabled,
  accountEnv,
  defaultAccount,
  pinFor,
  prepareHome,
  type Routing,
} from "./accounts";
import { agyGroup } from "./agy-usage";
import { syncClaudeMcp } from "./claude-mcp";
import { type QuotaAccount, readQuota, startLimitedUntil } from "./quota";
import { type Agent, agents } from "./sessions";

class AccountsAtLimit extends Error {}

/** Which account a new run uses: the environment that pins it (`unset` is a variable it must not inherit), and its name for display. */
export type Route = { name?: string; env: Record<string, string>; unset?: string };

/** `argv` run without the variable the route takes away. tmux can only add to a pane's environment, so `env` removes it. */
export function routed(argv: string[], route: Pick<Route, "unset">): string[] {
  return route.unset ? ["env", "-u", route.unset, ...argv] : argv;
}

export const atLimit = (account: QuotaAccount, now: number): boolean => startLimitedUntil(account, now) !== undefined;

function describeLimit(account: QuotaAccount, now: number): string {
  const until = startLimitedUntil(account, now);
  const cause = until === account.spentUntil ? "recorded run limit" : "usage window full";
  return until !== undefined && Number.isFinite(until) ? `${cause}, resets ${new Date(until).toISOString()}` : cause;
}

/** Spare allowance in the account's tightest relevant window; an account whose provider reports no numbers ranks last. */
export function headroom(account: QuotaAccount): number {
  const spare = (windows: QuotaAccount["windows"]) =>
    windows.length ? Math.max(0, Math.min(...windows.map((window) => 100 - window.percent))) : -1;
  if (account.agent === "agy") {
    const groups = new Map<string, QuotaAccount["windows"]>();
    for (const window of account.windows) {
      const group = agyGroup(window.label);
      groups.set(group, [...(groups.get(group) ?? []), window]);
    }
    if (account.agyGroup !== undefined && groups.has(account.agyGroup))
      return spare(groups.get(account.agyGroup) ?? []);
    if (groups.size) return Math.max(...[...groups.values()].map(spare));
  }
  return spare(account.windows);
}

function routeFor(account: QuotaAccount, configured: readonly Account[]): Route {
  if (account.name === undefined) return { env: {} };
  // Claude's default account is `~/.claude`, which Claude Code uses only with its variable unset, and a variable the
  // launch would inherit (kiln itself running inside a session of another account) would land the run there instead.
  // The other agents' default is whatever home the environment already names.
  if (account.name === defaultAccount)
    return { name: account.name, env: {}, ...(account.agent === "claude" ? { unset: "CLAUDE_CONFIG_DIR" } : {}) };
  const own = configured.find((candidate) => candidate.agent === account.agent && candidate.name === account.name);
  if (!own) return { name: account.name, env: {} };
  prepareHome(own);
  return { name: own.name, env: accountEnv(own) };
}

/** How a signed-out account is signed in again: kiln's own login for a configured one, the agent's for its default. */
export function signIn(account: Pick<QuotaAccount, "agent" | "name">): string {
  if (account.agent === "pi")
    return account.name === undefined || account.name === defaultAccount
      ? "sign in with pi auth login <provider>"
      : `run kiln login pi ${account.name} <provider>`;
  return account.name === undefined || account.name === defaultAccount
    ? `sign in with ${account.agent} auth login`
    : `run kiln login ${account.agent} ${account.name}`;
}

/**
 * The account a new `agent` run starts on: `requested` by name, else the one with the most headroom. An account at its
 * limit is never chosen, so a run that cannot start says when one resets instead of dying on its first request, and
 * neither is one whose login has ended or one the settings disable.
 * `skip` names accounts a failed run already hit its limit on. An agent with a single account needs no pin.
 */
export function chooseRoute(
  agent: Agent,
  quota: readonly QuotaAccount[],
  configured: readonly Account[],
  now: number,
  requested?: string,
  skip: readonly string[] = [],
): Route {
  const own = quota.filter((account) => account.agent === agent);
  if (requested !== undefined) {
    // An agent with one login lists it unnamed, and `default` still names it.
    const found = own.find((account) => (account.name ?? defaultAccount) === requested);
    if (!found) {
      const named = own.flatMap((account) => (account.name === undefined ? [] : [account.name]));
      if (!named.length)
        throw new Error(`${agent} has no named accounts and runs on its default login; drop --account ${requested}`);
      throw new Error(`no ${agent} account ${requested}; accounts: ${named.join(", ")}`);
    }
    if (found.disabled) throw new Error(`${agent} account ${requested} is disabled in kiln's config`);
    if (found.needsLogin) throw new Error(`${agent} account ${requested} is signed out; ${signIn(found)}`);
    if (atLimit(found, now))
      throw new Error(`${agent} account ${requested} is at its limit (${describeLimit(found, now)})`);
    return routeFor(found, configured);
  }
  if (!own.length) return { env: {} };
  const enabled = own.filter((account) => !account.disabled);
  if (!enabled.length) throw new Error(`every ${agent} account is disabled in kiln's config`);
  const usable = enabled.filter((account) => !account.needsLogin);
  if (!usable.length) throw new Error(`every ${agent} account is signed out; ${signIn(enabled[0] as QuotaAccount)}`);
  const open = usable.filter((account) => !atLimit(account, now) && !skip.includes(account.name ?? defaultAccount));
  const best = open.toSorted((a, b) => headroom(b) - headroom(a))[0];
  if (!best) {
    const resets = usable
      .map((account) => startLimitedUntil(account, now))
      .filter((at): at is number => at !== undefined && Number.isFinite(at) && at > now);
    const soonest = resets.length ? ` until ${new Date(Math.min(...resets)).toISOString()}` : "";
    // An account with allowance left that this run already tried stopped on a limit of its own, such as one model's
    // weekly allowance, so only the accounts this run has not tried are the ones at their limit.
    const spent = usable.filter((account) => atLimit(account, now));
    const details = spent
      .map((account) => `${account.name ?? defaultAccount}: ${describeLimit(account, now)}`)
      .join("; ");
    const reason = details ? ` (${details})` : "";
    if (spent.length === usable.length)
      throw new AccountsAtLimit(`every ${agent} account is at its limit${soonest}${reason}`);
    throw new AccountsAtLimit(`every other ${agent} account is at its limit${soonest}${reason}`);
  }
  return routeFor(best, configured);
}

/**
 * Read the quota and choose; a quota that cannot be read leaves the agent's default account in place. A run in a
 * pinned directory (`cwd`) starts on its pinned account as if that were `requested`, and never on another: a pinned
 * run whose account is spent is refused rather than moved.
 */
export async function routeNew(
  agent: Agent,
  settings: Routing,
  options: {
    requested?: string;
    skip?: readonly string[];
    now?: number;
    cwd?: string;
    model?: string;
    fallback?: boolean;
  } = {},
): Promise<Route> {
  const { skip = [], now = Date.now() } = options;
  const pin = options.requested === undefined ? pinFor(settings, agent, options.cwd) : undefined;
  if (pin && skip.includes(pin.account))
    throw new Error(`${pin.dir} is pinned to ${agent} account ${pin.account}, which is at its limit`);
  const requested = options.requested ?? pin?.account;
  let quota: QuotaAccount[];
  try {
    // An agy run draws on its model's quota group, and a spawn's own --model replaces the configured one.
    const agy = settings.agents?.agy;
    const agyCommand = agy && [...agy, ...(agent === "agy" && options.model ? ["--model", options.model] : [])];
    quota = await readQuota(now, settings.accounts, agyCommand);
  } catch {
    if (options.fallback) throw new Error(`could not read ${agent} allowance`);
    if (requested !== undefined) throw new Error(`could not read ${agent} accounts to find ${requested}`);
    return { env: {} };
  }
  const marked = quota.map((account) =>
    accountDisabled(settings, account.agent, account.name) ? { ...account, disabled: true } : account,
  );
  try {
    const eligible =
      options.fallback && agent !== "pi"
        ? marked.filter(
            (account) =>
              account.agent === agent &&
              account.windows.length > 0 &&
              (agent !== "agy" ||
                (account.agyGroup !== undefined &&
                  account.windows.some((window) => agyGroup(window.label) === account.agyGroup))),
          )
        : marked;
    if (!eligible.length && options.fallback && agent !== "pi")
      throw new Error(`no ${agent} account has confirmed allowance`);
    const route = chooseRoute(agent, eligible, settings.accounts, now, requested, skip);
    // A launch goes ahead without the sync: a full disk or an unwritable state folder must not stop it.
    if (agent === "claude") await syncClaudeMcp(settings.accounts).catch(() => {});
    return route;
  } catch (error) {
    if (pin && error instanceof Error) throw new Error(`${error.message} (${pin.dir} is pinned to it)`);
    throw error;
  }
}

type ProviderSettings = Routing & { agents?: Partial<Record<Agent, readonly string[]>> };
export type Selection = { agent: Agent; route: Route };
type StartOptions = {
  cwd: string;
  requested?: string;
  model?: string;
  now?: number;
  /** The providers a start that cannot begin moves on to, in order; `auto` starts from the first of them too. */
  fallbacks?: readonly Agent[];
};

/** What a person may ask a new session to run: one agent, or `auto`, which takes the first of {@link autoChain} with allowance. */
export type AgentChoice = Agent | "auto";

export const isAgentChoice = (value: string): value is AgentChoice =>
  value === "auto" || agents.includes(value as Agent);

/** Every provider, in the order used to break ties between equal allowance. */
export const autoChain: readonly Agent[] = ["claude", "codex", "agy", "muse", "opencode", "pi"];

/** Every provider a failed start or exhausted account may move to when no explicit list is given. */
export const fallbackAgents: readonly Agent[] = autoChain;

function agyHasGroup(account: QuotaAccount): boolean {
  return (
    account.agyGroup !== undefined && account.windows.some((window) => agyGroup(window.label) === account.agyGroup)
  );
}

type RankingMode = "auto" | "fallback";

/**
 * Order providers by the spare allowance of their best usable account, using one quota read. Providers with no
 * numbers rank after providers with numbers, and `fallbacks` order breaks ties. A provider with confirmed usage
 * requirements keeps them: only Claude in an auto start and Pi, which reports no allowance, may run with unknown usage.
 */
async function orderedAgents(
  candidates: readonly Agent[],
  settings: ProviderSettings,
  options: StartOptions,
  mode: RankingMode,
): Promise<Agent[]> {
  const now = options.now ?? Date.now();
  let quota: readonly QuotaAccount[];
  try {
    quota = await readQuota(now, settings.accounts ?? [], settings.agents?.agy);
  } catch {
    return [...candidates];
  }
  const marked = quota.map((account) =>
    accountDisabled(settings, account.agent, account.name) ? { ...account, disabled: true } : account,
  );
  const scored = candidates.map((agent, index) => {
    const rows = marked.filter((account) => account.agent === agent);
    const requested = pinFor(settings, agent, options.cwd)?.account;
    const usable = rows.filter(
      (account) =>
        !account.disabled &&
        !account.needsLogin &&
        !atLimit(account, now) &&
        (requested === undefined || (account.name ?? defaultAccount) === requested),
    );
    const confirmed =
      agent === "pi"
        ? usable
        : usable.filter((account) => account.windows.length > 0 && (agent !== "agy" || agyHasGroup(account)));
    const unknownAllowed = mode === "auto" && (agent === "claude" || agent === "pi");
    const pool = mode === "fallback" && agent === "pi" ? usable : unknownAllowed ? usable : confirmed;
    let score = -2;
    if (rows.length === 0) score = unknownAllowed || (mode === "fallback" && agent === "pi") ? -1 : -2;
    else if (pool.length) score = Math.max(...pool.map(headroom));
    // A provider with confirmed allowance is still ordered by usage; a number-less one ranks after every known one.
    if (
      mode === "auto" &&
      (agent === "claude" || agent === "pi") &&
      usable.length &&
      !usable.some((a) => a.windows.length)
    )
      score = -1;
    return { agent, index, score };
  });
  return scored.toSorted((a, b) => b.score - a.score || a.index - b.index).map(({ agent }) => agent);
}

async function fallbackRoute(
  settings: ProviderSettings,
  options: StartOptions,
  route: typeof routeNew,
  cause: unknown,
  exclude: readonly Agent[] = [],
): Promise<Selection> {
  const reasons = [cause instanceof Error ? cause.message : String(cause)];
  const candidates = (options.fallbacks ?? fallbackAgents).filter((agent) => !exclude.includes(agent));
  for (const agent of await orderedAgents(candidates, settings, options, "fallback")) {
    const command = settings.agents?.[agent] ?? [agent];
    if (!command[0]) continue;
    try {
      if (!Bun.which(command[0], { cwd: options.cwd })) throw new Error(`command unavailable: ${command[0]}`);
      return { agent, route: await route(agent, settings, { now: options.now, cwd: options.cwd, fallback: true }) };
    } catch (error) {
      reasons.push(`${agent} fallback unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(reasons.join(". "));
}

/** The provider failed before a conversation started. Ordinary launch errors can have an unknown outcome. */
export class ProviderStartFailed extends Error {}

/** Try the remaining eligible providers only when the previous one definitely failed to start. */
export async function withProviderFallback<T>(
  selected: Selection,
  settings: ProviderSettings,
  options: StartOptions,
  launch: (candidate: Selection) => Promise<T>,
  route = routeNew,
): Promise<T> {
  let candidate = selected;
  const candidates = options.fallbacks ?? fallbackAgents;
  const tried = new Set<Agent>([selected.agent]);
  for (;;) {
    try {
      return await launch(candidate);
    } catch (error) {
      if (!(error instanceof ProviderStartFailed)) throw error;
      const left = candidates.filter((agent) => !tried.has(agent));
      if (!left.length) throw error;
      candidate = await fallbackRoute(settings, { ...options, fallbacks: left }, route, error);
      tried.add(candidate.agent);
    }
  }
}

/**
 * The provider with the most allowance that a run can start on. Claude and Pi are asked as ordinary starts even when
 * their usage is unknown; the others need confirmed allowance, as a fallback does. A provider that is hidden, missing
 * from PATH, signed out or spent is skipped, and every reason is reported when none is left.
 */
async function autoRoute(
  settings: ProviderSettings,
  options: StartOptions,
  route: typeof routeNew,
): Promise<Selection> {
  if (options.requested !== undefined) throw new Error("auto picks the account itself; name an agent to use --account");
  const reasons: string[] = [];
  const candidates = options.fallbacks ?? autoChain;
  for (const agent of await orderedAgents(candidates, settings, options, "auto")) {
    const command = settings.agents?.[agent] ?? [agent];
    try {
      if (!command[0]) throw new Error("hidden in [agents]");
      if (!Bun.which(command[0], { cwd: options.cwd })) throw new Error(`command unavailable: ${command[0]}`);
      const { cwd, model, now } = options;
      return { agent, route: await route(agent, settings, { cwd, model, now, fallback: agent !== "claude" }) };
    } catch (error) {
      reasons.push(`${agent}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`no agent can start: ${reasons.join("; ")}`);
}

/** A failed start before a conversation began can move to the provider with the most allowance left. */
export async function routeForStart(
  agent: AgentChoice,
  settings: ProviderSettings,
  options: StartOptions,
  route = routeNew,
): Promise<Selection> {
  if (agent === "auto") return autoRoute(settings, options, route);
  try {
    return { agent, route: await route(agent, settings, options) };
  } catch (error) {
    if (!(error instanceof AccountsAtLimit) || options.requested !== undefined || pinFor(settings, agent, options.cwd))
      throw error;
    const candidates = (options.fallbacks ?? autoChain).filter((candidate) => candidate !== agent);
    return fallbackRoute(settings, { ...options, fallbacks: candidates }, route, error, [agent]);
  }
}

/** Keep a refused conversation on its provider while another account can take it, else move to the best allowance. */
export async function routeAfterLimit(
  agent: Agent,
  settings: ProviderSettings,
  options: {
    skip: readonly string[];
    now: number;
    cwd: string;
    fallbacks?: readonly Agent[];
    /** A refusal with no reset time must not bounce between accounts of the same provider. */
    sameProvider?: boolean;
  },
  route = routeNew,
): Promise<Selection> {
  const pinned = pinFor(settings, agent, options.cwd);
  try {
    if (options.sameProvider === false) throw new Error(`no other ${agent} account is available`);
    const next = await route(agent, settings, options);
    if (!options.skip.includes(next.name ?? defaultAccount)) return { agent, route: next };
    throw new Error(`no other ${agent} account is available`);
  } catch (error) {
    if (pinned) throw error;
    const candidates = (options.fallbacks ?? fallbackAgents).filter((candidate) => candidate !== agent);
    return fallbackRoute(settings, { ...options, fallbacks: candidates }, route, error, [agent]);
  }
}
