import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { type Account, expandHome } from "./accounts";
import { claudeConfig, replaceConfig, withConfigLock } from "./claude-trust";

type Json = Record<string, unknown>;
/** The servers a home held when kiln last synced it, and when that was. */
type Synced = { at: number; servers: Record<string, string> };

function object(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

function readJson(path: string): Json | undefined {
  try {
    return object(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

/** kiln keeps only a hash of each server, since a server's config can hold a token. */
const hash = (server: unknown) =>
  server === undefined ? undefined : new Bun.CryptoHasher("sha256").update(JSON.stringify(server)).digest("hex");

const statePath = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "claude-mcp.json");

/** Set each server in `wanted`, or remove it where its value is undefined, leaving the rest of the config as it is. */
function writeServers(path: string, wanted: ReadonlyMap<string, unknown>, owned: () => boolean): void {
  const target = realpathSync(path);
  const config = readJson(target);
  if (!config) throw new Error(`${path} is not a JSON object, so kiln leaves it alone`);
  const servers = { ...object(config.mcpServers) };
  for (const [name, server] of wanted) {
    if (server === undefined) delete servers[name];
    else servers[name] = server;
  }
  replaceConfig(target, { ...config, mcpServers: servers }, path, owned);
}

/**
 * Keep Claude's user-scope MCP servers in step across `~/.claude.json` and every Claude account's `.claude.json`, so
 * a server added on one account reaches sessions on all of them. A hash of each server as last synced, kept per home,
 * tells a home that removed a server from one that never had it; when two homes changed the same server, the one
 * whose config was written last wins. A missing or malformed config is left alone, and a config kiln cannot write now
 * is tried again on the next launch.
 */
export async function syncClaudeMcp(
  accounts: readonly Account[],
  defaultConfig = claudeConfig({ HOME: process.env.HOME }).json,
): Promise<void> {
  const paths = new Set([
    defaultConfig,
    ...accounts.filter(({ agent }) => agent === "claude").map(({ home }) => join(expandHome(home), ".claude.json")),
  ]);
  const state = (readJson(statePath()) ?? {}) as Record<string, Synced>;
  const homes = [...paths].flatMap((path) => {
    const config = readJson(path);
    if (!config) return [];
    const servers = object(config.mcpServers) ?? {};
    // Claude keeps the key once it held a server, so a config without it is new or was recreated: it removed nothing.
    const synced = (config.mcpServers !== undefined && state[path]) || { at: 0, servers: {} };
    return [{ path, servers, synced, writtenAt: statSync(path).mtimeMs }];
  });
  if (homes.length < 2) return;
  homes.sort((left, right) => right.writtenAt - left.writtenAt);

  // A home that missed a sync, unreadable or locked then, never outvotes one that had it.
  const latest = homes.reduce((left, right) => (right.synced.at > left.synced.at ? right : left));
  const next = new Map<string, unknown>();
  for (const name of new Set(
    homes.flatMap(({ servers, synced }) => [...Object.keys(servers), ...Object.keys(synced.servers)]),
  )) {
    const source = homes.find(({ servers, synced }) => hash(servers[name]) !== synced.servers[name]) ?? latest;
    next.set(name, source.servers[name]);
  }

  const settled = Object.fromEntries(
    [...next].flatMap(([name, server]) => (server === undefined ? [] : [[name, hash(server) as string]])),
  );
  const at = Date.now();
  for (const { path, servers } of homes) {
    const changes = new Map([...next].filter(([name, server]) => hash(servers[name]) !== hash(server)));
    try {
      if (changes.size) await withConfigLock(path, (owned) => writeServers(path, changes, owned));
      state[path] = { at, servers: settled };
    } catch {
      // Its state stays as it was, so the next launch still sees what this home lacks. A launch never waits on it.
    }
  }
  const saved = statePath();
  mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
  writeFileSync(`${saved}.${process.pid}`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${saved}.${process.pid}`, saved);
}
