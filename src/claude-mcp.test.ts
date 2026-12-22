import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncClaudeMcp } from "./claude-mcp";
import * as quota from "./quota";
import { routeNew } from "./routing";
import { defaults } from "./settings";

test("an MCP server added on one Claude account reaches the others, and no config loses or changes one (#463)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-mcp-sync-"));
  const stateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, "state");
  try {
    const accounts = ["a", "b", "c", "link"].map((name) => ({ agent: "claude" as const, name, home: join(dir, name) }));
    const [a, b, c] = accounts.map(({ home }) => join(home, ".claude.json")) as [string, string, string];
    for (const { home } of accounts.slice(0, 3)) mkdirSync(home);
    // Two accounts can be configured with the same home.
    symlinkSync(join(dir, "b"), join(dir, "link"));
    const write = (path: string, mcpServers: unknown) =>
      writeFileSync(path, JSON.stringify({ theme: "dark", mcpServers }));
    const held = (name: string) =>
      [a, b, c].map((path) => JSON.parse(readFileSync(path, "utf8")).mcpServers?.[name]?.url);
    const sync = () => syncClaudeMcp(accounts.slice(1), a);
    const one = { url: "one" };
    const two = { url: "two" };

    write(a, { x: one });
    write(b, { y: two });
    writeFileSync(c, JSON.stringify({ theme: "dark" }));
    await sync();
    expect([held("x"), held("y")]).toEqual([Array(3).fill("one"), Array(3).fill("two")]);
    expect(JSON.parse(readFileSync(c, "utf8")).theme).toBe("dark");

    // Removing or editing a server on an account stays on that account.
    write(b, { x: two });
    await sync();
    await sync();
    expect([held("x"), held("y")]).toEqual([
      ["one", "two", "one"],
      ["two", undefined, "two"],
    ]);

    // Once no account holds it, adding it again reaches all of them.
    for (const path of [a, b, c]) write(path, { x: one });
    await sync();
    write(c, { x: one, y: one });
    await sync();
    expect(held("y")).toEqual(Array(3).fill("one"));

    // A recreated config gets every server back.
    writeFileSync(b, "{}");
    await sync();
    expect([held("x"), held("y")]).toEqual([Array(3).fill("one"), Array(3).fill("one")]);

    // Accounts that define a server differently keep theirs, and a third is given neither.
    write(a, { x: one, y: one, z: one });
    write(b, { x: one, y: one, z: two });
    await sync();
    expect(held("z")).toEqual(["one", "two", undefined]);

    // A malformed config is left alone, and a held one is given the server on a later launch.
    write(a, { x: one, y: one, w: one });
    writeFileSync(b, "{not json");
    mkdirSync(`${c}.lock`);
    await sync();
    expect(readFileSync(b, "utf8")).toBe("{not json");
    rmdirSync(`${c}.lock`);
    write(b, { x: one });
    await sync();
    expect(held("w")).toEqual(Array(3).fill("one"));

    // A server removed from two accounts stays removed there while the third's config cannot be read for a launch.
    for (const path of [a, b]) write(path, { x: one, y: one });
    await sync();
    const whole = readFileSync(c, "utf8");
    writeFileSync(c, "{cut");
    await sync();
    writeFileSync(c, whole);
    await sync();
    expect(held("w")).toEqual([undefined, undefined, "one"]);

    // While one of two accounts with their own token for a server cannot be read, the other's token is not copied.
    write(a, { x: one, y: one, s: one });
    write(c, { x: one, y: one, s: two });
    await sync();
    writeFileSync(c, "{cut");
    await sync();
    expect(JSON.parse(readFileSync(b, "utf8")).mcpServers.s).toBeUndefined();

    // An account dropped from the settings stops counting: a server removed everywhere can be added again.
    for (const path of [a, b, c]) write(path, { x: one, y: one, r: one });
    await sync();
    for (const path of [a, b]) write(path, { x: one, y: one });
    await syncClaudeMcp(accounts.slice(1, 2), a);
    write(a, { x: one, y: one, r: one });
    await syncClaudeMcp(accounts.slice(1, 2), a);
    expect(held("r")).toEqual(Array(3).fill("one"));

    // The same definition with its keys in another order is one definition.
    write(a, { x: one, y: one, v: { type: "http", url: "one" } });
    write(b, { x: one, y: one, v: { url: "one", type: "http" } });
    await sync();
    expect(held("v")).toEqual(Array(3).fill("one"));

    // A launch that waits for a held config does not lose what another one records meanwhile.
    write(a, { x: one, y: one, u: one });
    mkdirSync(`${c}.lock`);
    const waiting = sync();
    await Bun.sleep(50);
    write(a, { x: one, y: one, u: one, t: one });
    const second = sync().catch(() => {});
    await Bun.sleep(100);
    rmdirSync(`${c}.lock`);
    await Promise.all([waiting, second]);
    expect(held("t")).toEqual(Array(3).fill("one"));
    write(b, { x: one });
    await sync();
    expect(held("t")).toEqual(["one", undefined, "one"]);

    // Only names are recorded, since a server's config can hold a token.
    expect(readFileSync(join(dir, "state", "kiln", "claude-mcp.json"), "utf8")).not.toContain("one");
  } finally {
    if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = stateHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Claude session routed to an account finds the servers the default login has", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-mcp-route-"));
  const saved = { HOME: process.env.HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
  process.env.HOME = dir;
  process.env.XDG_STATE_HOME = join(dir, "state");
  const usage = spyOn(quota, "readQuota").mockResolvedValue([
    { agent: "claude", name: "two", windows: [{ label: "wk", percent: 10 }], source: "claude-usage" },
  ]);
  try {
    const home = join(dir, "two");
    mkdirSync(home);
    const peon = { type: "http", url: "https://example.test/mcp" };
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ mcpServers: { peon } }));
    writeFileSync(join(home, ".claude.json"), "{}");
    const route = await routeNew("claude", { ...defaults, accounts: [{ agent: "claude", name: "two", home }] });
    expect(route.name).toBe("two");
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers).toEqual({ peon });

    // Neither a config another process holds nor a state folder kiln cannot write stops or stalls the launch.
    writeFileSync(join(home, ".claude.json"), "{}");
    mkdirSync(join(home, ".claude.json.lock"));
    rmSync(join(dir, "state"), { recursive: true });
    writeFileSync(join(dir, "state"), "");
    const started = Date.now();
    expect((await routeNew("claude", { ...defaults, accounts: [{ agent: "claude", name: "two", home }] })).name).toBe(
      "two",
    );
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally {
    usage.mockRestore();
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(dir, { recursive: true, force: true });
  }
});
