import { readFileSync, statSync } from "node:fs";
import { freemem } from "node:os";
import { parseArgs } from "node:util";
import { unreserved } from "./jobs";

export function placementMemory() {
  return unreserved(availableMemory());
}

export function availableMemory(): number {
  try {
    const match = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s*(\d+)\s*kB$/m);
    if (match) return Number(match[1]) * 1024;
  } catch {}
  return freemem();
}

export function isDirectory(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function git(directory: string, ...args: string[]): string | undefined {
  try {
    const result = Bun.spawnSync(["git", "-C", directory, ...args], {
      timeout: 30_000,
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The branch and commit of a clean git checkout, or undefined for any other directory, including a detached one. */
export function cleanCheckout(directory: string): { branch: string; head: string } | undefined {
  if (git(directory, "status", "--porcelain", "--untracked-files=normal") !== "") return undefined;
  const branch = git(directory, "symbolic-ref", "--short", "HEAD");
  const head = git(directory, "rev-parse", "HEAD");
  return branch && head ? { branch, head } : undefined;
}

/** Bring a clean checkout of the branch to the commit, fast-forwarding only. False when it cannot be there. */
export function checkoutAt(directory: string, branch: string, at: string): boolean {
  if (!/^[0-9a-f]{40,64}$/.test(at)) return false;
  const checkout = cleanCheckout(directory);
  if (checkout?.branch !== branch) return false;
  if (checkout.head === at) return true;
  if (git(directory, "cat-file", "-e", `${at}^{commit}`) === undefined && git(directory, "fetch") === undefined)
    return false;
  // Git would otherwise replace an ignored file, such as a local .env, that the new commit tracks.
  if (git(directory, "merge", "--ff-only", "--no-overwrite-ignore", at) === undefined) return false;
  // A checkout ahead of the commit also merges cleanly, without moving.
  return git(directory, "rev-parse", "HEAD") === at;
}

/** What a balancing computer asks each device. It only reads: the device chosen brings its checkout up to date as it starts. */
export function runRoomCli(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: { dir: { type: "string" }, branch: { type: "string" }, json: { type: "boolean" } },
  });
  const { dir, branch, json } = values;
  if (!json || !dir) throw new Error("use kiln room --json --dir PATH [--branch NAME]");
  console.log(
    JSON.stringify({
      available: placementMemory(),
      directory: isDirectory(dir),
      ready: branch !== undefined && cleanCheckout(dir)?.branch === branch,
    }),
  );
  return 0;
}
