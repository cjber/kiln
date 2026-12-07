import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { defaultAccount } from "./accounts";
import type { QuotaWindow } from "./quota";
import type { Agent } from "./sessions";

/**
 * Accounts a provider has told kiln are out of allowance, until when. Muse and OpenCode publish no usage numbers, so
 * a run that ended on the provider's limit is the only evidence there is; the record also covers a number-less gap
 * for Codex and Claude between their usage reads. It lives in kiln's state directory and expires by itself.
 */
const spentPath = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "spent.json");

const key = (agent: Agent, account: string | undefined) => `${agent}:${account ?? defaultAccount}`;

type MeteredRefusal = { observedAt: number; window: string };
type RefusalRecord = MeteredRefusal & { resetsAt: number };
type SpentState = Record<string, number | RefusalRecord>;
const refusalKey = (name: string) => `refusal:${name}`;

function read(path: string): SpentState {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as SpentState) : {};
  } catch {
    // A file kiln is rewriting reads whole on the next call.
    return {};
  }
}

function update(path: string, edit: (state: SpentState) => boolean): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // The list, the phone server and each child's exit reporter all record here, and two that read the file before
  // either wrote it would drop one account. Only the process that acquired the lock can replace the file.
  const lock = `${path}.lock`;
  let locked = false;
  for (let waited = 0; waited < 1_000; waited += 5) {
    try {
      mkdirSync(lock);
      locked = true;
      break;
    } catch {
      Bun.sleepSync(5);
    }
  }
  if (!locked) throw new Error("kiln account limit state is locked");
  try {
    const next = read(path);
    if (!edit(next)) return false;
    const temporary = `${path}.${process.pid}`;
    writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
    renameSync(temporary, path);
    return true;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Remember that `account` of `agent` is spent until `resetsAt` (ms). */
export function recordSpent(
  agent: Agent,
  account: string | undefined,
  resetsAt: number,
  path = spentPath(),
  refusal?: MeteredRefusal,
): void {
  update(path, (state) => {
    const name = key(agent, account);
    // Keep the reset numeric so already-running kiln processes can still read it.
    state[name] = resetsAt;
    if (refusal) state[refusalKey(name)] = { ...refusal, resetsAt };
    else delete state[refusalKey(name)];
    return true;
  });
}

/** Forget a run refusal after the provider resets the account. */
export function clearSpent(agent: Agent, account: string | undefined, path = spentPath()): boolean {
  return update(path, (state) => {
    const name = key(agent, account);
    if (!Object.hasOwn(state, name)) return false;
    delete state[name];
    delete state[refusalKey(name)];
    return true;
  });
}

/** When `account` of `agent` is spent until, if it still is at `now`. */
export function spentUntil(
  agent: Agent,
  account: string | undefined,
  now: number,
  path = spentPath(),
): number | undefined {
  return activeUntil(read(path)[key(agent, account)], now);
}

function activeUntil(until: SpentState[string] | undefined, now: number): number | undefined {
  return typeof until === "number" && until > now ? until : undefined;
}

/** A later reading of the same metered window can supersede its refusal after an early provider reset. */
export function claudeSpentUntil(
  account: string | undefined,
  now: number,
  windows: readonly QuotaWindow[],
  fetchedAt: number | undefined,
  path = spentPath(),
): number | undefined {
  return meteredSpentUntil("claude", account, now, windows, fetchedAt, path);
}

export function codexSpentUntil(
  account: string | undefined,
  now: number,
  windows: readonly QuotaWindow[],
  fetchedAt: number | undefined,
  path = spentPath(),
): number | undefined {
  return meteredSpentUntil("codex", account, now, windows, fetchedAt, path);
}

function meteredSpentUntil(
  agent: "claude" | "codex",
  account: string | undefined,
  now: number,
  windows: readonly QuotaWindow[],
  fetchedAt: number | undefined,
  path: string,
): number | undefined {
  const name = key(agent, account);
  const metadata = refusalKey(name);
  const released = (state: SpentState): boolean => {
    const record = state[metadata];
    const until = activeUntil(state[name], now);
    return (
      record !== null &&
      typeof record === "object" &&
      record.resetsAt === until &&
      fetchedAt !== undefined &&
      fetchedAt > record.observedAt &&
      windows.some(
        (window) =>
          window.label === record.window &&
          window.percent < 100 &&
          window.resetsAt !== undefined &&
          // Claude's refusal reports seconds and its usage meter reports milliseconds.
          (agent === "codex" || Math.floor(window.resetsAt / 1000) === Math.floor(record.resetsAt / 1000)),
      )
    );
  };
  const state = read(path);
  if (!released(state)) return activeUntil(state[name], now);
  update(path, (state) => {
    if (!released(state)) return false;
    delete state[name];
    delete state[refusalKey(name)];
    return true;
  });
  return activeUntil(read(path)[name], now);
}
