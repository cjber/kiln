import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopServerProcesses } from "../scripts/qa-drive";

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
  } catch {
    return false;
  }
}

test("qa-drive reaps fixture processes that ignore hangup and termination", async () => {
  const server = `kiln-qa-test-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const dir = mkdtempSync(join(tmpdir(), "kiln-qa-test-"));
  const pidFile = join(dir, "pids");
  const fixture = join(dir, "fixture.sh");
  writeFileSync(
    fixture,
    `#!/bin/sh\ntrap '' HUP TERM\nsleep 600 &\nprintf '%s\\n%s\\n' "$$" "$!" > ${JSON.stringify(pidFile)}\nwait\n`,
  );
  chmodSync(fixture, 0o755);
  const tmux = (...args: string[]) =>
    Bun.spawnSync(["tmux", "-L", server, "-f", "/dev/null", ...args], { stdout: "pipe", stderr: "pipe" });
  try {
    expect(tmux("new-session", "-d", "-s", "qa", fixture).exitCode).toBe(0);
    let recorded: number[] = [];
    for (let attempt = 0; attempt < 100 && recorded.length < 2; attempt++) {
      try {
        recorded = readFileSync(pidFile, "utf8").trim().split("\n").map(Number).filter(Boolean);
      } catch {
        // The fixture has not written its pids yet.
      }
      if (recorded.length < 2) await Bun.sleep(25);
    }
    expect(recorded).toHaveLength(2);
    expect(recorded.every(alive)).toBe(true);
    await stopServerProcesses([server]);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && recorded.some(alive)) await Bun.sleep(25);
    expect(recorded.filter(alive)).toEqual([]);
  } finally {
    Bun.spawnSync(["tmux", "-L", server, "kill-server"], { stdout: "ignore", stderr: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);
