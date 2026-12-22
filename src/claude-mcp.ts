import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { type Account, expandHome } from "./accounts";
import { claudeConfig, replaceConfig, withConfigLock } from "./claude-trust";

type Json = Record<string, unknown>;

/** A launch waits this long for a config another process holds; the next one tries again. */
const lockWaitMs = 500;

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

const statePath = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "claude-mcp.json");

/** Add each server the config at `path` still lacks, leaving everything it holds as it is. */
function addServers(path: string, missing: Json, owned: () => boolean): void {
  const target = realpathSync(path);
  const config = readJson(target);
  if (!config) throw new Error(`${path} is not a JSON object, so kiln leaves it alone`);
  replaceConfig(target, { ...config, mcpServers: { ...missing, ...object(config.mcpServers) } }, path, owned);
}

/**
 * Give every Claude account the user-scope MCP servers added on another, across `~/.claude.json` and each account's
 * `.claude.json`, so a server reaches sessions on all of them. This only adds: working out from two configs that a
 * server was removed or edited can lose one, so each account keeps, edits and removes its own. A server that accounts
 * define differently, as with a token each, is not copied. kiln records the names each config has held, so a server
 * removed from an account does not come back there. A missing or malformed config is left alone.
 */
export async function syncClaudeMcp(
  accounts: readonly Account[],
  defaultConfig = claudeConfig({ HOME: process.env.HOME }).json,
): Promise<void> {
  const paths = new Set([
    defaultConfig,
    ...accounts.filter(({ agent }) => agent === "claude").map(({ home }) => join(expandHome(home), ".claude.json")),
  ]);
  const state = readJson(statePath()) ?? {};
  const homes = [...paths].flatMap((path) => {
    const config = readJson(path);
    if (!config) return [];
    // Claude keeps the key once it held a server, so a config without it is new or was recreated: it removed nothing.
    const had = config.mcpServers !== undefined && state[path];
    return [{ path, servers: object(config.mcpServers) ?? {}, had: Array.isArray(had) ? (had as string[]) : [] }];
  });

  const definitions = new Map<string, Map<string, unknown>>();
  for (const { servers } of homes)
    for (const [name, server] of Object.entries(servers))
      definitions.set(name, (definitions.get(name) ?? new Map()).set(JSON.stringify(server), server));

  for (const { path, servers, had } of homes) {
    // A name no config holds any more is forgotten, so adding that server again reaches every account.
    const held = new Set([...Object.keys(servers), ...had.filter((name) => definitions.has(name))]);
    const missing: Json = {};
    for (const [name, versions] of definitions)
      if (!held.has(name) && versions.size === 1) missing[name] = [...versions.values()][0];
    const names = Object.keys(missing);
    try {
      if (names.length) await withConfigLock(path, (owned) => addServers(path, missing, owned), lockWaitMs);
      for (const name of names) held.add(name);
    } catch {
      // A config kiln cannot write now is offered the same servers on the next launch.
    }
    state[path] = [...held].sort();
  }
  const saved = statePath();
  mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
  writeFileSync(`${saved}.${process.pid}`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${saved}.${process.pid}`, saved);
}
