import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./cli";
import { checkoutAt } from "./room";

test("kiln room only reads, and a chosen checkout is fast-forwarded without losing local work", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-room-"));
  const git = (dir: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  const room = async (dir: string, branch: string | null = "main") => {
    const printed: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line) => printed.push(String(line)));
    try {
      expect(await runCli(["room", "--json", `--dir=${dir}`, ...(branch === null ? [] : [`--branch=${branch}`])])).toBe(
        0,
      );
    } finally {
      log.mockRestore();
    }
    expect(printed).toHaveLength(1);
    return JSON.parse(printed[0] ?? "") as { available: number; directory: boolean; ready: boolean };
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
    for (const name of ["same", "behind", "ignored", "diverged"]) git(root, "clone", "-q", source, join(root, name));

    const same = await room(join(root, "same"));
    expect(checkoutAt(join(root, "same"), "main", first)).toBe(true);
    expect(same.ready).toBe(true);
    expect(same.directory).toBe(true);
    expect(Number.isFinite(same.available)).toBe(true);
    expect(same.available).toBeGreaterThanOrEqual(0);

    writeFileSync(join(root, "same", "file.txt"), "dirty\n");
    const dirty = await room(join(root, "same"));
    expect(dirty.directory).toBe(true);
    expect(dirty.ready).toBe(false);
    expect(checkoutAt(join(root, "same"), "main", first)).toBe(false);

    writeFileSync(join(source, "file.txt"), "two\n");
    writeFileSync(join(source, "local.env"), "tracked\n");
    git(source, "add", "file.txt", "local.env");
    git(source, "commit", "-q", "-m", "two");
    const second = git(source, "rev-parse", "HEAD");

    expect((await room(join(root, "behind"))).ready).toBe(true);
    expect(git(join(root, "behind"), "rev-parse", "HEAD")).toBe(first);
    expect(checkoutAt(join(root, "behind"), "main", second)).toBe(true);
    expect(git(join(root, "behind"), "rev-parse", "HEAD")).toBe(second);
    const noBranch = await room(join(root, "behind"), null);
    expect(noBranch.directory).toBe(true);
    expect(noBranch.ready).toBe(false);

    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(await room(plain, null)).toMatchObject({ directory: true, ready: false });
    expect(await room(join(root, "missing"), null)).toMatchObject({ directory: false, ready: false });

    writeFileSync(join(root, "ignored", ".git", "info", "exclude"), "local.env\n");
    writeFileSync(join(root, "ignored", "local.env"), "mine\n");
    expect(checkoutAt(join(root, "ignored"), "main", second)).toBe(false);
    expect(readFileSync(join(root, "ignored", "local.env"), "utf8")).toBe("mine\n");

    git(join(root, "diverged"), "config", "user.email", "a@b");
    git(join(root, "diverged"), "config", "user.name", "a");
    writeFileSync(join(root, "diverged", "file.txt"), "local\n");
    git(join(root, "diverged"), "add", "file.txt");
    git(join(root, "diverged"), "commit", "-q", "-m", "local");
    const local = git(join(root, "diverged"), "rev-parse", "HEAD");
    expect(checkoutAt(join(root, "diverged"), "main", second)).toBe(false);
    expect(git(join(root, "diverged"), "rev-parse", "HEAD")).toBe(local);

    git(source, "checkout", "-q", "-b", "other");
    expect((await room(source)).ready).toBe(false);
    expect(checkoutAt(source, "main", second)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
