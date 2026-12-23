import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli";

test("kiln room reports a clean checkout, fast-forwards a behind one and refuses dirty or diverged ones", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-room-"));
  const git = (dir: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const room = async (dir: string, at: string) => {
    const printed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line) => printed.push(String(line)));
    try {
      expect(await runCli(["room", "--json", `--dir=${dir}`, "--branch=main", `--at=${at}`])).toBe(0);
    } finally {
      log.mockRestore();
    }
    expect(printed).toHaveLength(1);
    return JSON.parse(printed[0] ?? "") as { available: number; ready: boolean };
  };
  try {
    const source = join(root, "source");
    mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    git(source, "config", "user.email", "a@b");
    git(source, "config", "user.name", "a");
    writeFileSync(join(source, "file.txt"), "one\n");
    git(source, "add", "file.txt");
    git(source, "commit", "-q", "-m", "one");
    const first = git(source, "rev-parse", "HEAD");
    for (const name of ["same", "behind", "diverged"]) git(root, "clone", "-q", source, join(root, name));

    const same = await room(join(root, "same"), first);
    expect(same.ready).toBe(true);
    expect(Number.isFinite(same.available)).toBe(true);
    expect(same.available).toBeGreaterThanOrEqual(0);

    writeFileSync(join(root, "same", "file.txt"), "dirty\n");
    expect((await room(join(root, "same"), first)).ready).toBe(false);

    writeFileSync(join(source, "file.txt"), "two\n");
    git(source, "add", "file.txt");
    git(source, "commit", "-q", "-m", "two");
    const second = git(source, "rev-parse", "HEAD");

    expect((await room(join(root, "behind"), second)).ready).toBe(true);
    expect(git(join(root, "behind"), "rev-parse", "HEAD")).toBe(second);

    git(join(root, "diverged"), "config", "user.email", "a@b");
    git(join(root, "diverged"), "config", "user.name", "a");
    writeFileSync(join(root, "diverged", "file.txt"), "local\n");
    git(join(root, "diverged"), "add", "file.txt");
    git(join(root, "diverged"), "commit", "-q", "-m", "local");
    const local = git(join(root, "diverged"), "rev-parse", "HEAD");
    expect((await room(join(root, "diverged"), second)).ready).toBe(false);
    expect(git(join(root, "diverged"), "rev-parse", "HEAD")).toBe(local);

    git(source, "checkout", "-q", "-b", "other");
    expect((await room(source, second)).ready).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
