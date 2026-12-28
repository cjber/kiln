import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blocked } from "./jobs";

test("a reservation protects startup even before the child uses its resources", () => {
  const job = { device: 1, memory: 1024, disk: 512, cores: 2, exclusive: false };
  const host = { device: 1, memory: 2560, disk: 2048, cores: 4 };
  expect(blocked(host, [job], job)).toBeUndefined();
  expect(blocked({ ...host, memory: 2559 }, [job], job)).toBe("memory");
  expect(blocked({ ...host, disk: 2047 }, [job], job)).toBe("disk");
  expect(blocked({ ...host, disk: 1536 }, [{ ...job, device: 2 }], job)).toBeUndefined();
  expect(blocked({ ...host, cores: 3 }, [job], job)).toBe("CPU slots");
  expect(blocked({ ...host, battery: 19 }, [], job)).toBe("low battery");
  const bench = { ...job, exclusive: true };
  expect(blocked(host, [job], bench)).toBe("exclusive run");
  expect(blocked(host, [bench], job)).toBe("exclusive run");
});

test("separate clients plan, time out and release an exclusive reservation", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-jobs-"));
  const env = { ...process.env, XDG_STATE_HOME: root };
  const cli = [process.execPath, join(import.meta.dir, "index.ts")];
  const run = (...args: string[]) => Bun.spawnSync([...cli, ...args], { env });
  const small = ["run", "--memory", "1", "--disk", "1", "--cores", "1", "--max-wait", "0"];
  const first = Bun.spawn([...cli, ...small, "--exclusive", "--", "sh", "-c", "echo ready; read line; exit 17"], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const reader = first.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
    expect(JSON.parse(run("room", "--json", "--dir=.").stdout.toString()).available).toBe(0);
    expect(JSON.parse(run(...small, "--plan", "--json", "--", "false").stdout.toString()).reason).toBe("exclusive run");
    expect(run(...small, "--", "true").exitCode).toBe(75);
    expect(JSON.parse(run("room", "--json").stdout.toString()).queue).toHaveLength(1);
    first.stdin.end();
    expect(await first.exited).toBe(17);
    expect(JSON.parse(run("room", "--last", "--json").stdout.toString())).toMatchObject([{ code: 17 }]);
    const next = run(...small, "--", "printf", "%s", "a b;$HOME");
    expect(next.exitCode).toBe(0);
    expect(next.stdout.toString()).toBe("a b;$HOME");
  } finally {
    first.stdin.end();
    await first.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
