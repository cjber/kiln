import { Database } from "bun:sqlite";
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

const smallRun = [
  process.execPath,
  join(import.meta.dir, "index.ts"),
  "run",
  "--memory",
  "1",
  "--disk",
  "1",
  "--cores",
  "1",
];

test("queued clients survive a writer outlasting SQLite's busy timeout", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-jobs-"));
  const env = { ...process.env, XDG_STATE_HOME: root };
  const cli = smallRun;
  const holder = Bun.spawn([...cli, "--exclusive", "--", "sh", "-c", "echo ready; read line"], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const follower = (name: string) =>
    Bun.spawn([...cli, "--max-wait", "18", "--", "echo", name], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  const waiting: ReturnType<typeof follower>[] = [];
  try {
    expect(new TextDecoder().decode((await holder.stdout.getReader().read()).value)).toBe("ready\n");
    for (const name of ["first", "second"]) {
      const child = follower(name);
      waiting.push(child);
      expect(new TextDecoder().decode((await child.stderr.getReader().read()).value)).toContain("waiting for");
    }
    const db = new Database(join(root, "kiln", "jobs.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
      // Both clients poll every 500 ms and SQLite waits up to five seconds.
      await Bun.sleep(6500);
      db.exec("COMMIT");
      holder.stdin.end();
      await holder.exited;
      expect(await Promise.all(waiting.map((child) => child.exited))).toEqual([0, 0]);
      expect(await Promise.all(waiting.map((child) => new Response(child.stdout).text()))).toEqual([
        "first\n",
        "second\n",
      ]);
      expect(db.query("SELECT id FROM jobs WHERE code=0 ORDER BY started,id").values()).toEqual([[2], [3]]);
    } finally {
      db.close();
    }
  } finally {
    holder.stdin.end();
    for (const child of waiting) if (child.exitCode === null) child.kill();
    await Promise.all([holder.exited, ...waiting.map((child) => child.exited)]);
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

test("a queued command expires while the write lock is still held", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-jobs-"));
  const env = { ...process.env, XDG_STATE_HOME: root };
  const cli = smallRun;
  try {
    expect(Bun.spawnSync([...cli, "--plan", "--", "true"], { env }).exitCode).toBe(0);
    const db = new Database(join(root, "kiln", "jobs.sqlite"));
    try {
      db.run("INSERT INTO jobs(pid,exclusive,queued,started) VALUES(?,1,1,1)", [process.pid]);
      const child = Bun.spawn([...cli, "--max-wait", "1", "--", "echo", "late"], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        expect(new TextDecoder().decode((await child.stderr.getReader().read()).value)).toContain("waiting for");
        db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE; UPDATE jobs SET ended=2 WHERE id=1");
        expect(await Promise.race([child.exited, Bun.sleep(3000)])).toBe(75);
        const plan = Bun.spawnSync([...cli, "--plan", "--json", "--", "true"], { env });
        expect(JSON.parse(plan.stdout.toString()).reason).toBe("exclusive run");
        db.exec("COMMIT");
        expect(await new Response(child.stdout).text()).toBe("");
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
