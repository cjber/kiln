import { readFileSync } from "node:fs";
import { freemem } from "node:os";
import { parseArgs } from "node:util";

export function availableMemory(): number {
  try {
    const match = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s*(\d+)\s*kB$/m);
    if (match) return Number(match[1]) * 1024;
  } catch {}
  return freemem();
}

function git(directory: string, ...args: string[]): string | undefined {
  try {
    const result = Bun.spawnSync(["git", "-C", directory, ...args], {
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
  if (git(directory, "status", "--porcelain") !== "") return undefined;
  const branch = git(directory, "symbolic-ref", "--short", "HEAD");
  const head = git(directory, "rev-parse", "HEAD");
  return branch && head ? { branch, head } : undefined;
}

/** Whether a clean checkout is on the same branch at the commit, fast-forwarding it there when it is only behind. */
function roomReady(directory: string, branch: string, at: string): boolean {
  const checkout = cleanCheckout(directory);
  // On another branch a session would commit to the wrong one, and a fast-forward would move that branch.
  if (checkout?.branch !== branch) return false;
  if (checkout.head === at) return true;
  if (git(directory, "fetch") === undefined || git(directory, "merge", "--ff-only", at) === undefined) return false;
  // A checkout ahead of the commit also merges cleanly, without moving.
  return cleanCheckout(directory)?.head === at;
}

export function runRoomCli(args: string[]): number {
  const { values } = parseArgs({
    args,
    options: { dir: { type: "string" }, branch: { type: "string" }, at: { type: "string" }, json: { type: "boolean" } },
  });
  const { dir, branch, at, json } = values;
  if (!json || !dir || !branch || !at || !/^[0-9a-f]{40,64}$/.test(at))
    throw new Error("use kiln room --json --dir PATH --branch NAME --at COMMIT");
  console.log(JSON.stringify({ available: availableMemory(), ready: roomReady(dir, branch, at) }));
  return 0;
}
