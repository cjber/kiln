import {
  accessSync,
  constants,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { type Account, expandHome } from "./accounts";
import { claudeConfig, replaceConfig, withConfigLock } from "./claude-trust";

type Json = Record<string, unknown>;
/** What a home held when kiln last synced it, as hashes: the shared servers, and those it defines in its own way. */
type Synced = { at: number; servers: Record<string, string>; own: Record<string, string> };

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

/** kiln keeps only a hash of each server, since a server's config can hold a token. */
const hash = (server: unknown) =>
  server === undefined ? undefined : new Bun.CryptoHasher("sha256").update(JSON.stringify(server)).digest("hex");

const statePath = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "claude-mcp.json");

/** Whether kiln can lock and replace `path`, which both write to its folder. */
function writable(path: string): boolean {
  try {
    accessSync(dirname(path), constants.W_OK);
    accessSync(dirname(realpathSync(path)), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Run `work` holding the config lock of every path in `paths`. */
async function withLocks(paths: readonly string[], work: (owned: (path: string) => boolean) => void): Promise<void> {
  const held = new Map<string, () => boolean>();
  const lock = async ([path, ...rest]: readonly string[]): Promise<void> => {
    if (!path) return work((at) => held.get(at)?.() ?? false);
    await withConfigLock(
      path,
      (owned) => {
        held.set(path, owned);
        return lock(rest);
      },
      lockWaitMs,
    );
  };
  await lock(paths);
}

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
 * tells a home that removed a server from one that never had it; when two homes changed the same synced server, the
 * one whose config was written last wins. A home that already defined a server differently when kiln first met it, as
 * two accounts with their own tokens do, keeps its own until an edit makes the definitions agree; removing its own
 * gives it the shared one, if there is one. A missing, malformed or read-only config is left alone, and while
 * another process holds one kiln has to write, every config waits for the next launch.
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
    const config = writable(path) ? readJson(path) : undefined;
    if (!config) return [];
    const servers = object(config.mcpServers) ?? {};
    // Claude keeps the key once it held a server, so a config without it is new or was recreated: it removed nothing.
    const synced = { at: 0, servers: {}, own: {}, ...(config.mcpServers !== undefined && state[path]) };
    return [{ path, servers, synced, writtenAt: statSync(path).mtimeMs }];
  });
  if (homes.length < 2) return;
  homes.sort((left, right) => right.writtenAt - left.writtenAt);

  const at = Date.now();
  const settled = new Map(homes.map(({ path }) => [path, { at, servers: {}, own: {} } as Synced]));
  const changes = new Map(homes.map(({ path }) => [path, new Map<string, unknown>()]));
  for (const name of new Set(
    homes.flatMap(({ servers, synced }) => [...Object.keys(servers), ...Object.keys(synced.servers)]),
  )) {
    const value = (home: (typeof homes)[number]) => hash(home.servers[name]);
    const own = new Set(homes.filter((home) => home.synced.own[name] && value(home)));
    const sharing = homes.filter((home) => !own.has(home));
    const synced = sharing.filter((home) => home.synced.servers[name]);
    const met = sharing.filter((home) => value(home) && !home.synced.servers[name]);
    const changed = synced.find((home) => value(home) !== home.synced.servers[name]);
    let server: unknown;
    if (changed) server = changed.servers[name];
    else if (synced.length)
      // A home that missed a sync, unreadable then, never outvotes one that had it. One that just dropped
      // its own definition says nothing about the shared one.
      server = sharing
        .filter((home) => !home.synced.own[name])
        .reduce((left, right) => (right.synced.at > left.synced.at ? right : left)).servers[name];
    if (server === undefined && !changed) {
      // Homes new to a server add it unless they disagree on it. Homes that each kept their own share it once an edit
      // makes them agree; agreeing without one adds nothing, since the others may have removed it.
      const edited = own.size > 1 && [...own].some((home) => value(home) !== home.synced.own[name]);
      const adding = met.length ? met : edited ? [...own] : [];
      if (new Set(adding.map(value)).size === 1) server = adding[0]?.servers[name];
    }
    for (const home of met) if (value(home) !== hash(server)) own.add(home);
    for (const home of own) if (value(home) === hash(server)) own.delete(home);

    for (const home of homes) {
      const record = settled.get(home.path) as Synced;
      if (own.has(home)) record.own[name] = value(home) as string;
      else {
        if (server !== undefined) record.servers[name] = hash(server) as string;
        if (value(home) !== hash(server)) changes.get(home.path)?.set(name, server);
      }
    }
  }

  // Writing some homes and not others would leave no telling a change that did not spread from one that was undone, so
  // kiln writes with every lock held or not at all. A write that still fails leaves the state as it was: the next
  // launch sees the homes already written as changed, and finishes.
  const writes = homes.filter(({ path }) => changes.get(path)?.size).map(({ path }) => path);
  await withLocks(writes, (owned) => {
    for (const path of writes) writeServers(path, changes.get(path) as Map<string, unknown>, () => owned(path));
  });
  for (const [path, record] of settled) state[path] = record;
  const saved = statePath();
  mkdirSync(dirname(saved), { recursive: true, mode: 0o700 });
  writeFileSync(`${saved}.${process.pid}`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${saved}.${process.pid}`, saved);
}
