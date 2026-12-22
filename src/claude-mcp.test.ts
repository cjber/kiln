import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

test("a home that defines a server its own way keeps it, and overwrites no other home", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-mcp-own-"));
  const stateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, "state");
  try {
    const accounts = ["a", "b", "c"].map((name) => ({ agent: "claude" as const, name, home: join(dir, name) }));
    const [a, b, c] = accounts.map(({ home }) => join(home, ".claude.json")) as [string, string, string];
    for (const { home } of accounts) mkdirSync(home);
    const servers = (path: string) => JSON.parse(readFileSync(path, "utf8")).mcpServers;
    const write = (path: string, mcpServers: unknown) => writeFileSync(path, JSON.stringify({ mcpServers }));
    const token = (value: string) => ({ url: "https://example.test", headers: { Authorization: value } });
    const sync = (count: number) => syncClaudeMcp(accounts.slice(1, count), a);

    // Two homes in step, then an added account with an older definition of the same server and one of its own.
    write(a, { x: token("current") });
    write(b, {});
    await sync(2);
    write(c, { x: token("old"), y: token("y") });
    await sync(3);
    expect([a, b, c].map((path) => servers(path).x)).toEqual([token("current"), token("current"), token("old")]);
    expect(servers(a).y).toEqual(token("y"));

    // Removing the shared one does not spread the account's own, and an edit to its own stays there.
    write(a, { y: token("y") });
    write(c, { x: token("own"), y: token("y") });
    await sync(3);
    await sync(3);
    expect([a, b, c].map((path) => servers(path).x)).toEqual([undefined, undefined, token("own")]);

    // Homes that differ before the first sync both keep theirs, and share again once they agree.
    write(a, { y: token("y"), z: token("a") });
    write(b, { y: token("y"), z: token("b") });
    await sync(3);
    await sync(3);
    expect([a, b, c].map((path) => servers(path).z)).toEqual([token("a"), token("b"), undefined]);
    write(b, { y: token("y"), z: token("a") });
    await sync(3);
    expect(servers(c).z).toEqual(token("a"));
  } finally {
    if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = stateHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removing one definition of a server neither takes nor restores another", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-mcp-remove-"));
  const stateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(dir, "state");
  try {
    const homes = ["a", "b", "c", "d"].map((name) => join(dir, name));
    for (const home of homes) mkdirSync(home);
    const [a, b, c, d] = homes.map((home) => join(home, ".claude.json")) as [string, string, string, string];
    const all = [a, b, c, d];
    let written = Date.now() / 1000;
    const write = (path: string, mcpServers: unknown) => {
      writeFileSync(path, JSON.stringify({ mcpServers }));
      utimesSync(path, ++written, written);
    };
    const held = (name: string) => all.map((path) => JSON.parse(readFileSync(path, "utf8")).mcpServers[name]?.url);
    const sync = (count = 4) =>
      syncClaudeMcp(
        homes.slice(1, count).map((home) => ({ agent: "claude" as const, name: home, home })),
        a,
      );
    const shared = { url: "shared" };
    const own = { url: "own" };

    // An account that drops its own definition gets the shared one, though its config was written last.
    write(a, { x: shared });
    for (const path of [b, c, d]) write(path, {});
    await sync(2);
    write(c, { x: own });
    write(d, { x: own });
    await sync();
    expect(held("x")).toEqual(["shared", "shared", "own", "own"]);
    write(d, {});
    await sync();
    expect(held("x")).toEqual(["shared", "shared", "own", "shared"]);

    // Accounts that kept the same definition of their own do not bring a removed server back.
    write(a, { y: shared });
    write(b, { y: shared });
    await sync(2);
    write(c, { y: own });
    write(d, { y: own });
    await sync();
    write(a, {});
    await sync();
    await sync();
    expect(held("y")).toEqual([undefined, undefined, "own", "own"]);

    // While another process holds a config kiln has to write, no config changes; the next launch spreads every change.
    for (const path of all) write(path, { u: shared, v: shared });
    await sync();
    write(a, { u: { url: "edited" }, w: shared });
    write(b, { u: shared, v: shared, z: shared });
    const names = ["u", "v", "w", "z"];
    const before = names.map(held);
    for (const path of [a, b]) mkdirSync(`${path}.lock`);
    await expect(sync()).rejects.toThrow("stayed held");
    expect(names.map(held)).toEqual(before);
    for (const path of [a, b]) rmdirSync(`${path}.lock`);
    await sync();
    expect(names.map(held)).toEqual(["edited", undefined, "shared", "shared"].map((url) => Array(4).fill(url)));

    // A config kiln cannot write is left out, and holds back no other.
    chmodSync(homes[3] as string, 0o500);
    write(a, { u: shared });
    await sync();
    expect(held("u")).toEqual(["shared", "shared", "shared", "edited"]);
    chmodSync(homes[3] as string, 0o700);
    await sync();
    expect(held("u")).toEqual(Array(4).fill("shared"));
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
