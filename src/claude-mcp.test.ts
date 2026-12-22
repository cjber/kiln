import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncClaudeMcp } from "./claude-mcp";
import * as quota from "./quota";
import { routeNew } from "./routing";
import { defaults } from "./settings";

test("Claude user-scope MCP servers stay in step across the default and configured homes (#463)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-mcp-sync-"));
  const stateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, "state");
  try {
    const defaultConfig = join(dir, ".claude.json");
    const aHome = join(dir, "a");
    const bHome = join(dir, "b");
    mkdirSync(aHome);
    mkdirSync(bHome);
    const aConfig = join(aHome, ".claude.json");
    const bConfig = join(bHome, ".claude.json");
    const state = join(dir, "state", "kiln", "claude-mcp.json");
    const accounts = [
      { agent: "claude" as const, name: "a", home: aHome },
      { agent: "claude" as const, name: "b", home: bHome },
    ];
    const read = (path: string) =>
      JSON.parse(readFileSync(path, "utf8")) as {
        theme?: string;
        other?: number;
        mcpServers: Record<string, unknown>;
      };
    const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
    write(defaultConfig, { theme: "dark", mcpServers: { shared: { command: "one" } } });
    write(aConfig, { other: 1, mcpServers: { kiln: { command: "kiln", args: ["mcp"] } } });
    write(bConfig, { mcpServers: { stripe: { type: "http", url: "https://example.test" } } });

    await syncClaudeMcp(accounts, defaultConfig);

    for (const path of [defaultConfig, aConfig, bConfig])
      expect(Object.keys(read(path).mcpServers).toSorted()).toEqual(["kiln", "shared", "stripe"]);
    expect(read(defaultConfig).theme).toBe("dark");
    expect(read(aConfig).other).toBe(1);
    expect(statSync(state).mode & 0o777).toBe(0o600);

    // A server added in one home appears in the others.
    const a = read(aConfig);
    a.mcpServers.added = { command: "added" };
    write(aConfig, a);
    await syncClaudeMcp(accounts, defaultConfig);
    expect(read(defaultConfig).mcpServers.added).toEqual({ command: "added" });
    expect(read(bConfig).mcpServers.added).toEqual({ command: "added" });

    // A server removed from one home is removed from all.
    const d = read(defaultConfig);
    delete d.mcpServers.shared;
    write(defaultConfig, d);
    await syncClaudeMcp(accounts, defaultConfig);
    expect(read(aConfig).mcpServers.shared).toBeUndefined();
    expect(read(bConfig).mcpServers.shared).toBeUndefined();

    // A malformed home is left untouched, while the valid homes still sync.
    writeFileSync(bConfig, "{not json");
    const a2 = read(aConfig);
    a2.mcpServers.afterMalformed = { command: "yes" };
    write(aConfig, a2);
    await syncClaudeMcp(accounts, defaultConfig);
    expect(readFileSync(bConfig, "utf8")).toBe("{not json");
    expect(read(defaultConfig).mcpServers.afterMalformed).toEqual({ command: "yes" });

    // A home whose config was recreated without servers removed nothing: it takes the others' servers again.
    write(aConfig, { other: 2 });
    await syncClaudeMcp(accounts, defaultConfig);
    expect(read(aConfig).mcpServers).toEqual(read(defaultConfig).mcpServers);

    // A home that was unreadable while a server was removed does not bring it back.
    writeFileSync(bConfig, "{not json");
    const d2 = read(defaultConfig);
    delete d2.mcpServers.added;
    write(defaultConfig, d2);
    await syncClaudeMcp(accounts, defaultConfig);
    write(bConfig, { mcpServers: { ...read(defaultConfig).mcpServers, added: { command: "added" } } });
    await syncClaudeMcp(accounts, defaultConfig);
    for (const path of [defaultConfig, aConfig, bConfig]) expect(read(path).mcpServers.added).toBeUndefined();

    // When two homes changed the same server differently, the more recently modified file wins.
    write(bConfig, { mcpServers: read(aConfig).mcpServers });
    const old = read(aConfig);
    old.mcpServers.afterMalformed = { command: "older" };
    write(aConfig, old);
    utimesSync(aConfig, new Date(1_000), new Date(1_000));
    const newer = read(defaultConfig);
    newer.mcpServers.afterMalformed = { command: "newer" };
    write(defaultConfig, newer);
    utimesSync(defaultConfig, new Date(2_000), new Date(2_000));
    await syncClaudeMcp(accounts, defaultConfig);
    expect(read(aConfig).mcpServers.afterMalformed).toEqual({ command: "newer" });
    expect(read(bConfig).mcpServers.afterMalformed).toEqual({ command: "newer" });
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
  } finally {
    usage.mockRestore();
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(dir, { recursive: true, force: true });
  }
});
