import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { agyHome } from "./agy";
import type { QuotaWindow } from "./quota";

type StatusBucket = {
  remaining_fraction?: unknown;
  remaining_amount?: unknown;
  reset_time?: unknown;
  reset_in_seconds?: unknown;
  disabled?: unknown;
};

export type AgyBucket = {
  id: string;
  remainingFraction?: number;
  remainingAmount?: number;
  resetsAt?: number;
  disabled?: boolean;
};

export type AgyUsage = { observedAt: number; buckets: AgyBucket[] };

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * When the bucket's window resets. A bucket whose window has not started (full allowance) carries the unset timestamp,
 * 1970, so a reset time that is not after the observation names no reset at all.
 */
function resetsAt(bucket: StatusBucket, now: number): number | undefined {
  const absolute = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : NaN;
  const seconds = finite(bucket.reset_in_seconds);
  const at = Number.isFinite(absolute) ? absolute : seconds !== undefined ? now + seconds * 1_000 : undefined;
  return at !== undefined && at > now ? at : undefined;
}

/** Select only quota fields from Antigravity's documented status-line JSON. */
export function parseAgyUsage(payload: unknown, now: number): AgyUsage | undefined {
  if (typeof payload !== "object" || !payload) return undefined;
  const { product, quota } = payload as { product?: unknown; quota?: unknown };
  if (product !== "antigravity" || typeof quota !== "object" || !quota || Array.isArray(quota)) return undefined;
  const buckets: AgyBucket[] = [];
  for (const [id, raw] of Object.entries(quota)) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || typeof raw !== "object" || !raw || Array.isArray(raw)) continue;
    const bucket = raw as StatusBucket;
    const fraction = finite(bucket.remaining_fraction);
    const amount = finite(bucket.remaining_amount);
    const remainingFraction = fraction !== undefined && fraction >= 0 && fraction <= 1 ? fraction : undefined;
    const remainingAmount = amount !== undefined && amount >= 0 ? amount : undefined;
    const disabled = typeof bucket.disabled === "boolean" ? bucket.disabled : undefined;
    if (remainingFraction === undefined && remainingAmount === undefined && disabled === undefined) continue;
    buckets.push({ id, remainingFraction, remainingAmount, resetsAt: resetsAt(bucket, now), disabled });
  }
  return buckets.length ? { observedAt: now, buckets } : undefined;
}

export function agyQuotaWindows(usage: AgyUsage): QuotaWindow[] {
  return usage.buckets.flatMap(({ id, remainingFraction, resetsAt, disabled }) =>
    remainingFraction === undefined || disabled
      ? []
      : [{ label: id, percent: (1 - remainingFraction) * 100, resetsAt }],
  );
}

/** A bucket id is its model group and its window: `gemini-5h` and `3p-weekly` are the `gemini` and `3p` groups. */
export const agyGroup = (bucketId: string): string => bucketId.replace(/-(5h|weekly)$/, "");

/**
 * The model an agy run started with `command` uses: its last `--model` (agy's flag parser keeps the last, and a spawn's
 * own `--model` follows the configured command), else the `model` agy's settings.json keeps.
 */
export function agyModel(command: readonly string[], home = agyHome()): string | undefined {
  let flagged: string | undefined;
  for (let index = 0; index < command.length; index++) {
    const word = command[index] as string;
    if (word === "--model") flagged = command[index + 1];
    else if (word.startsWith("--model=")) flagged = word.slice("--model=".length);
  }
  if (flagged !== undefined) return flagged;
  try {
    const { model } = JSON.parse(readFileSync(join(home, "settings.json"), "utf8")) as { model?: unknown };
    return typeof model === "string" && model ? model : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The quota group `model` draws on, among the groups `buckets` name. agy's status line names no model per bucket
 * (https://antigravity.google/docs/cli/statusline), so the only link is the group id the model's name starts with:
 * `agy models` lists `gemini-4-neon-high`, shown as "Gemini 4 Neon (High)", and both start with `gemini`. A model
 * whose name no group id starts, such as the third-party ones in `3p`, has no known group.
 */
export function agyModelGroup(model: string, buckets: readonly AgyBucket[]): string | undefined {
  const name = model
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return [...new Set(buckets.map(({ id }) => agyGroup(id)))].find((group) => name.startsWith(`${group}-`));
}

const statePath = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "agy-usage.json");

/** A callback without quota data leaves the previous observation available. */
export function recordAgyUsage(payload: unknown, now = Date.now(), path = statePath()): void {
  const usage = parseAgyUsage(payload, now);
  if (!usage) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${crypto.randomUUID()}`;
  writeFileSync(temporary, JSON.stringify(usage), { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

export function agyUsage(path = statePath()): AgyUsage | undefined {
  try {
    const usage = JSON.parse(readFileSync(path, "utf8")) as AgyUsage;
    return Number.isFinite(usage.observedAt) && Array.isArray(usage.buckets) ? usage : undefined;
  } catch {
    return undefined;
  }
}
