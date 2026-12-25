import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  type Account,
  type AccountAgent,
  accountAgents,
  accountDisabled,
  defaultAccount,
  expandHome,
  isAccountAgent,
  type Pin,
} from "./accounts";
import { parseCron } from "./cron";
import type { Project } from "./projects";
import { nebulaTransport, type Remote } from "./remotes";
import type { Schedule, ScheduledWork } from "./schedules";
import { type SessionSort, sessionSorts } from "./session-sort";
import { type Agent, agents } from "./sessions";
import { projectMemory } from "./state-db";

export type Settings = {
  /** tmux key syntax, e.g. `C-q` or `M-Escape`. */
  detachKey: string;
  /** Initial list order; o cycles it for the current run. */
  sort: SessionSort;
  /** One line at the bottom of an attached session with counts across every session. */
  statusBar: boolean;
  /** Rank new-session directories with zoxide, and record the ones kiln opens. */
  zoxide: boolean;
  /** Enable provider-native remote control when launching desktop sessions. */
  remoteControl: boolean;
  /** Include read-only cloud sessions: Nebula runs with `nebula`, and the Claude source `claudeCloud` opts into. */
  cloud: boolean;
  /** Native desktop notifications when a top-level session turns from working to needs input, ready or completed. */
  notifications: boolean;
  /** Opt into Claude Code's internal cloud-listing API using its existing login. */
  claudeCloud: boolean;
  /** List the signed-in person's Nebula runs, in the cloud and on every computer, through the `nebula-ai` CLI. */
  nebula: boolean;
  /** The native TUI command for each agent; [] hides an agent from the picker. */
  agents: Record<Agent, string[]>;
  /** Let paired phones start sessions and send prompts. Off by default: a phone that can do so can run code here. */
  phoneWrite: boolean;
  /** `kiln serve` messages an agent when its pull request's checks fail, it conflicts, gets a review or merges. */
  prMessages: boolean;
  /** `kiln serve` warns two running agents when both edit the same file. */
  editMessages: boolean;
  /** `kiln serve` stops the computer suspending while an agent works; the screens still blank and lock. */
  keepAwake: boolean;
  /** Extra logins of claude, codex, muse, opencode and pi, each its own config home. */
  accounts: Account[];
  /** Agents whose own default login never starts a run: an `[[accounts]]` entry named "default" with `disabled`. */
  defaultsOff: AccountAgent[];
  /** Directories whose sessions always start on one account. */
  pins: Pin[];
  remotes: Remote[];
  /** Streams of work, each with a coordinator session. */
  projects: Project[];
  /** Work `kiln serve` starts at set times. */
  schedules: Schedule[];
};

export const defaults: Settings = {
  detachKey: "C-q",
  sort: "project",
  statusBar: true,
  zoxide: true,
  remoteControl: true,
  cloud: true,
  notifications: true,
  claudeCloud: false,
  nebula: true,
  agents: {
    claude: ["claude"],
    codex: ["codex"],
    opencode: ["opencode"],
    pi: ["pi"],
    muse: ["muse"],
    agy: ["agy"],
    nebula: [],
  },
  phoneWrite: false,
  prMessages: false,
  editMessages: true,
  keepAwake: true,
  accounts: [],
  defaultsOff: [],
  pins: [],
  remotes: [],
  projects: [],
  schedules: [],
};

const template = `# kiln settings. Delete a line to use its default.

# List order: project (git repository/task groups, worktrees with their repository),
# directory (full paths),
# last_active, age (oldest first) or harness. Groups show the most recent rows first.
sort = "project"

# Leaves an attached session and returns to the list (tmux key syntax).
detach_key = "C-q"

# A one-line bar at the bottom of an attached session: working / waiting / idle.
status_bar = true

# Rank new-session directories with zoxide and record the ones kiln opens.
zoxide = true

# Enable the provider's own remote control for native desktop sessions.
remote_control = true

# Include read-only cloud sessions (see nebula and claude_cloud).
cloud = true

# Notify when a turn finishes (requires notify-send and a desktop notification service).
notifications = true

# Opt into Claude cloud listing through its internal API using the existing login.
# Enter opens the session on claude.ai. This API can change between CLI versions.
claude_cloud = false

# List your Nebula agent runs, in the cloud and on any computer, when the nebula-ai CLI is
# installed and signed in. Enter opens the run's thread.
nebula = true

# kiln serve messages an agent when its pull request's checks fail, it has merge conflicts,
# it gets a review or it merges. Needs the GitHub CLI and kiln serve running (kiln setup).
pr_messages = false

# kiln serve messages two running agents when both edit the same file, once per file and prompt.
edit_messages = true

# kiln serve stops the computer suspending while an agent is working. Screens still turn off
# and lock as usual. Needs systemd-inhibit.
keep_awake = true

# The command each agent starts with. Set one to [] to hide it from \`n\`.
[agents]
claude = ["claude"]
codex = ["codex"]
opencode = ["opencode"]
pi = ["pi"]
muse = ["muse"]
agy = ["agy"]

# More than one login of claude, codex, muse, opencode or pi: each [[accounts]] entry is a config home of its own, and
# \`kiln login <agent> <name>\` signs in inside it (\`kiln login pi <name> <provider>\`). A new session or \`kiln msg spawn\` uses the account with the
# most headroom. The agent's own home stays an account called "default". \`disabled = true\` keeps an account out of
# every choice; for the agent's own home, add an entry named "default" with only \`disabled = true\`.
# [[accounts]]
# agent = "codex"
# name = "work"
# home = "~/.local/share/kiln/accounts/codex-work"

# Sessions of an agent started in a directory, or anywhere under it, always use one account.
# [[pins]]
# dir = "~/work"
# agent = "codex"
# account = "work"

# Run sessions from these directories on another computer: a Nebula device, or with ssh = "host" in
# place of device, a host from your SSH config (or from the file ssh_config names). With balance = true, a new session in
# a clean git checkout outside these paths runs on the balancing device with the most available
# memory when it has more than this computer. With balance = "prefer" on one remote, new sessions with no computer chosen
# start there when it has the directory, whatever the memory. paths and remote_root may be left out for either.
# [[remotes]]
# name = "work"
# device = "my-device"
# paths = ["~/projects"]
# remote_root = "/root/projects"
# balance = false
# transport = ["nebula-ai", "devices", "ssh"]

# A stream of work with one coordinator session, which starts threads for it: kiln project send mods "<work>".
# Every thread starts with the goal, the instructions file and the notes kiln project remember adds.
# [[projects]]
# name = "mods"
# dir = "~/mods"
# goal = "Keep every mod working on the current game version"
# instructions = "~/mods/PROJECT.md"
# max_threads = 4

# Work kiln serve (kiln setup) starts at set times: minute hour day month weekday, in local time.
# Give it a prompt for a session of its own, a project and a prompt for that project's coordinator, or a command.
# check runs first, and exit status 3 from it means there is nothing to do.
# [[schedules]]
# name = "nightly-tests"
# at = "30 2 * * *"
# dir = "~/projects/app"
# prompt = "Find and fix the root cause of each flaky test in CI."

# Let paired phones start sessions in your directories and send prompts to running ones.
# A phone that can do this can run code on this computer.
[phone]
write = false
`;

function settingsPath(): string {
  const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(root, "kiln", "config.toml");
}

/** Create the commented settings file on first use, so `s` always opens something to edit. */
export function ensureSettingsFile(): string {
  const path = settingsPath();
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, template);
  }
  return path;
}

/** Append a `[[table]]` to the settings file, unless the file would no longer load with it. */
export function addToSettings(table: "projects" | "schedules", entry: Record<string, string>): void {
  const path = ensureSettingsFile();
  // A JSON string is a TOML basic string.
  const lines = Object.entries(entry).map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
  const source = `${readFileSync(path, "utf8").trimEnd()}\n\n[[${table}]]\n${lines.join("\n")}\n`;
  parseSettings(source, path);
  writeFileSync(path, source);
}

/** A fault in the user's file, safe to show as written. */
export class SettingsError extends Error {}

function fail(path: string, message: string): never {
  throw new SettingsError(`${path}: ${message}`);
}

function stringList(path: string, key: string, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string"))
    fail(path, `${key} must be a list of strings`);
  return value;
}

/** One `[[accounts]]` entry: a login with its home, or `agent` when it only turns that agent's default login off. */
function parseAccount(path: string, entry: unknown): Account | AccountAgent {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(path, "each [[accounts]] must be a table");
  for (const key of Object.keys(entry))
    if (!["agent", "name", "home", "disabled"].includes(key)) fail(path, `unknown setting "accounts.${key}"`);
  const { agent, name, home, disabled } = entry as Record<string, unknown>;
  if (typeof agent !== "string" || !agent) fail(path, "an [[accounts]] entry needs an agent");
  if (!isAccountAgent(agent)) fail(path, `accounts.agent "${agent}" must be ${accountAgents.join(", ")}`);
  if (disabled !== undefined && typeof disabled !== "boolean") fail(path, "accounts.disabled must be true or false");
  if (name === defaultAccount) {
    // The agent's own home is not kiln's to place, so its entry can only turn it off.
    if (home !== undefined || disabled !== true)
      fail(path, `the ${agent} "default" account takes only disabled = true; its home is the agent's own`);
    return agent;
  }
  if (typeof name !== "string" || !/^[\w.-]+$/.test(name))
    fail(path, 'accounts.name must be letters, digits, ".", "_" or "-"');
  if (typeof home !== "string" || !home) fail(path, `accounts.home is required for ${agent} "${name}"`);
  return { agent, name, home: expandHome(home), ...(disabled ? { disabled } : {}) };
}

function parsePin(path: string, entry: unknown): Pin {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(path, "each [[pins]] must be a table");
  for (const key of Object.keys(entry))
    if (!["dir", "agent", "account"].includes(key)) fail(path, `unknown setting "pins.${key}"`);
  const { dir, agent, account } = entry as Record<string, unknown>;
  if (typeof agent !== "string" || !isAccountAgent(agent)) fail(path, `pins.agent must be ${accountAgents.join(", ")}`);
  if (typeof dir !== "string" || !isAbsolute(expandHome(dir)))
    fail(path, 'pins.dir must be an absolute directory, or one under "~"');
  if (typeof account !== "string" || !account) fail(path, `pins.account is required for ${dir}`);
  return { dir: resolve(expandHome(dir)), agent, account };
}

function parseRemote(path: string, entry: unknown): Remote {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(path, "each [[remotes]] must be a table");
  for (const key of Object.keys(entry))
    if (!["name", "device", "ssh", "ssh_config", "paths", "remote_root", "transport", "balance"].includes(key))
      fail(path, `unknown setting "remotes.${key}"`);
  const { name, ssh, ssh_config, paths, remote_root, transport, balance } = entry as Record<string, unknown>;
  const device = ssh ?? (entry as Record<string, unknown>).device;
  if (typeof name !== "string" || !/^[\w.-]+$/.test(name))
    fail(path, 'remotes.name must be letters, digits, ".", "_" or "-"');
  if (typeof device !== "string" || !device.trim() || device.startsWith("-") || device.includes("\0"))
    fail(path, ssh === undefined ? "remotes.device must name a device" : "remotes.ssh must name an SSH host");
  if (ssh !== undefined && ("device" in entry || transport !== undefined))
    fail(path, "remotes.ssh replaces device and transport; remove them");
  if (ssh_config !== undefined && ssh === undefined) fail(path, "remotes.ssh_config needs remotes.ssh");
  if (
    ssh_config !== undefined &&
    (typeof ssh_config !== "string" || !isAbsolute(expandHome(ssh_config)) || ssh_config.includes("\0"))
  )
    fail(path, 'remotes.ssh_config must be an absolute file, or one under "~"');
  if (balance !== undefined && typeof balance !== "boolean" && balance !== "prefer")
    fail(path, 'remotes.balance must be true, false or "prefer"');
  const balanced = Boolean(balance);
  if (balanced && (paths === undefined) !== (remote_root === undefined))
    fail(path, `remotes.${paths === undefined ? "paths" : "remote_root"} is required when the other is given`);
  let directories: string[] = [];
  let root = "";
  if (paths !== undefined) {
    directories = stringList(path, "remotes.paths", paths).map(expandHome);
    if (!directories.length || directories.some((dir) => !isAbsolute(dir) || dir.includes("\0")))
      fail(path, 'remotes.paths must contain absolute directories, or ones under "~"');
  } else if (!balanced) {
    fail(path, "remotes.paths must be a list of strings");
  }
  if (remote_root !== undefined) {
    if (typeof remote_root !== "string" || !isAbsolute(remote_root) || remote_root.includes("\0"))
      fail(path, "remotes.remote_root must be an absolute directory on the device");
    root = resolve(remote_root);
  } else if (!balanced) {
    fail(path, "remotes.remote_root must be an absolute directory on the device");
  }
  const command = transport === undefined ? nebulaTransport : stringList(path, "remotes.transport", transport);
  if (!command[0]?.trim() || command.some((arg) => arg.includes("\0")))
    fail(path, "remotes.transport must start with an executable");
  return {
    name,
    device,
    paths: directories.map((dir) => resolve(dir)),
    remoteRoot: root,
    transport: ssh === undefined ? command : "ssh",
    ...(typeof ssh_config === "string" ? { sshConfig: expandHome(ssh_config) } : {}),
    ...(balance ? { balance } : {}),
  };
}

type Table = Record<string, unknown>;

/** The entries of an array of tables, with every key checked against `keys`. */
function tables(path: string, name: string, value: unknown, keys: readonly string[]): Table[] {
  if (!Array.isArray(value)) fail(path, `${name} must be [[${name}]] tables`);
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(path, `each [[${name}]] must be a table`);
    for (const key of Object.keys(entry)) if (!keys.includes(key)) fail(path, `unknown setting "${name}.${key}"`);
    return entry as Table;
  });
}

function optionalText(path: string, key: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) fail(path, `${key} must be text`);
  return value;
}

function text(path: string, key: string, value: unknown): string {
  return optionalText(path, key, value) ?? fail(path, `${key} is required`);
}

function entryName(path: string, key: string, value: unknown): string {
  if (typeof value !== "string" || !/^[\w][\w.-]*$/.test(value))
    fail(path, `${key} must be letters, digits, ".", "_" or "-"`);
  return value;
}

function absolute(path: string, key: string, value: unknown): string {
  const place = expandHome(text(path, key, value));
  if (!isAbsolute(place)) fail(path, `${key} must be an absolute path, or one under "~"`);
  return resolve(place);
}

function argumentList(path: string, key: string, value: unknown): string[] {
  const [program, ...rest] = stringList(path, key, value);
  if (!program) fail(path, `${key} must start with an executable`);
  return [expandHome(program), ...rest.map(expandHome)];
}

const projectKeys = ["name", "dir", "goal", "instructions", "memory", "model", "effort", "max_threads"];

function parseProject(path: string, entry: Table): Project {
  const name = entryName(path, "projects.name", entry.name);
  const maxThreads = entry.max_threads ?? 4;
  if (typeof maxThreads !== "number" || !Number.isInteger(maxThreads) || maxThreads < 1)
    fail(path, "projects.max_threads must be a whole number of at least 1");
  return {
    name,
    dir: absolute(path, "projects.dir", entry.dir),
    goal: optionalText(path, "projects.goal", entry.goal),
    instructions:
      entry.instructions === undefined ? undefined : absolute(path, "projects.instructions", entry.instructions),
    memory: entry.memory === undefined ? projectMemory(name) : absolute(path, "projects.memory", entry.memory),
    model: optionalText(path, "projects.model", entry.model),
    effort: optionalText(path, "projects.effort", entry.effort),
    maxThreads,
  };
}

/** The keys that say how a schedule's own session runs, which no other kind of work takes. */
const sessionKeys = ["agent", "title", "model", "effort", "account", "interactive"];
const scheduleKeys = [
  "name",
  "at",
  "computer",
  "paused",
  "check",
  "dir",
  "prompt",
  "project",
  "command",
  ...sessionKeys,
];

function parseWork(path: string, name: string, entry: Table): ScheduledWork {
  const refuse = (keys: readonly string[], kind: string) => {
    const extra = keys.find((key) => entry[key] !== undefined);
    if (extra) fail(path, `schedules "${name}": ${kind} takes no ${extra}`);
  };
  if (entry.command !== undefined) {
    refuse(["prompt", "project", ...sessionKeys], "a command");
    return {
      kind: "command",
      command: argumentList(path, "schedules.command", entry.command),
      dir: absolute(path, "schedules.dir", entry.dir ?? "~"),
    };
  }
  const prompt = text(path, "schedules.prompt", entry.prompt);
  if (entry.project !== undefined) {
    refuse(["dir", ...sessionKeys], "work for a project");
    return { kind: "project", project: text(path, "schedules.project", entry.project), prompt };
  }
  const agent = entry.agent ?? "auto";
  if (typeof agent !== "string" || (agent !== "auto" && !agents.includes(agent as Agent)))
    fail(path, `schedules.agent "${agent}" is not an agent`);
  const { interactive } = entry;
  if (interactive !== undefined && typeof interactive !== "boolean")
    fail(path, "schedules.interactive must be true or false");
  if (interactive && agent !== "claude") fail(path, "schedules.interactive is supported for claude only");
  if (agent === "auto") refuse(["model", "effort", "account"], 'agent "auto"');
  if (agent === "opencode") refuse(["effort"], 'agent "opencode"');
  return {
    kind: "agent",
    agent: agent as Agent | "auto",
    dir: absolute(path, "schedules.dir", entry.dir),
    prompt,
    title: optionalText(path, "schedules.title", entry.title) ?? `schedule ${name}`,
    model: optionalText(path, "schedules.model", entry.model),
    effort: optionalText(path, "schedules.effort", entry.effort),
    account: optionalText(path, "schedules.account", entry.account),
    interactive,
  };
}

function parseSchedule(path: string, entry: Table): Schedule {
  const name = entryName(path, "schedules.name", entry.name);
  const at = text(path, "schedules.at", entry.at);
  const paused = entry.paused ?? false;
  if (typeof paused !== "boolean") fail(path, "schedules.paused must be true or false");
  let cron: Schedule["cron"];
  try {
    cron = parseCron(at);
  } catch (error) {
    fail(path, `schedules "${name}": ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    name,
    at,
    cron,
    computer: optionalText(path, "schedules.computer", entry.computer),
    paused,
    check: entry.check === undefined ? undefined : argumentList(path, "schedules.check", entry.check),
    work: parseWork(path, name, entry),
  };
}

/** A typo in the file is an error, not a silent default: a setting that does nothing is worse than a message. */
export function parseSettings(source: string, path = settingsPath()): Settings {
  const raw = Bun.TOML.parse(source) as Record<string, unknown>;
  const settings: Settings = {
    ...defaults,
    agents: { ...defaults.agents },
    accounts: [],
    defaultsOff: [],
    pins: [],
    projects: [],
    schedules: [],
  };
  for (const [key, value] of Object.entries(raw)) {
    switch (key) {
      case "sort":
        if (!sessionSorts.includes(value as SessionSort)) fail(path, `sort must be one of ${sessionSorts.join(", ")}`);
        settings.sort = value as SessionSort;
        break;
      case "detach_key":
        if (typeof value !== "string" || !value) fail(path, 'detach_key must be a tmux key such as "C-q"');
        settings.detachKey = value;
        break;
      case "status_bar":
      case "zoxide":
      case "remote_control":
        if (typeof value !== "boolean") fail(path, `${key} must be true or false`);
        settings[key === "status_bar" ? "statusBar" : key === "remote_control" ? "remoteControl" : "zoxide"] = value;
        break;
      // Retired with the dashboard; an existing config that still sets it starts normally.
      case "dashboard_window":
        break;
      case "cloud":
        if (typeof value !== "boolean") fail(path, "cloud must be true or false");
        settings.cloud = value;
        break;
      case "claude_cloud":
        if (typeof value !== "boolean") fail(path, "claude_cloud must be true or false");
        settings.claudeCloud = value;
        break;
      case "nebula":
        if (typeof value !== "boolean") fail(path, "nebula must be true or false");
        settings.nebula = value;
        break;
      case "notifications":
        if (typeof value !== "boolean") fail(path, "notifications must be true or false");
        settings.notifications = value;
        break;
      case "edit_messages":
        if (typeof value !== "boolean") fail(path, "edit_messages must be true or false");
        settings.editMessages = value;
        break;
      case "keep_awake":
        if (typeof value !== "boolean") fail(path, "keep_awake must be true or false");
        settings.keepAwake = value;
        break;
      case "pr_messages":
        if (typeof value !== "boolean") fail(path, "pr_messages must be true or false");
        settings.prMessages = value;
        break;
      case "agents":
        if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "[agents] must be a table");
        for (const [agent, command] of Object.entries(value)) {
          if (!agents.includes(agent as Agent))
            fail(path, `unknown agent "${agent}"; kiln supports ${agents.join(", ")}`);
          settings.agents[agent as Agent] = stringList(path, `agents.${agent}`, command);
        }
        break;
      case "accounts":
        if (!Array.isArray(value)) fail(path, "accounts must be [[accounts]] tables");
        for (const account of value.map((entry) => parseAccount(path, entry))) {
          if (typeof account !== "string") settings.accounts.push(account);
          else if (settings.defaultsOff.includes(account)) fail(path, `${account} account "default" is listed twice`);
          else settings.defaultsOff.push(account);
        }
        break;
      case "pins":
        if (!Array.isArray(value)) fail(path, "pins must be [[pins]] tables");
        settings.pins = value.map((entry) => parsePin(path, entry));
        break;
      case "remotes":
        if (!Array.isArray(value)) fail(path, "remotes must be [[remotes]] tables");
        settings.remotes = value.map((entry) => parseRemote(path, entry));
        break;
      case "projects":
        settings.projects = tables(path, key, value, projectKeys).map((entry) => parseProject(path, entry));
        break;
      case "schedules":
        settings.schedules = tables(path, key, value, scheduleKeys).map((entry) => parseSchedule(path, entry));
        break;
      case "phone":
        if (!value || typeof value !== "object" || Array.isArray(value)) fail(path, "[phone] must be a table");
        for (const [name, setting] of Object.entries(value)) {
          if (name !== "write") fail(path, `unknown setting "phone.${name}"`);
          if (typeof setting !== "boolean") fail(path, "phone.write must be true or false");
          settings.phoneWrite = setting;
        }
        break;
      default:
        fail(path, `unknown setting "${key}"`);
    }
  }
  const seen = new Set<string>();
  for (const account of settings.accounts) {
    const key = `${account.agent}:${account.name}`;
    if (seen.has(key)) fail(path, `${account.agent} account "${account.name}" is listed twice`);
    seen.add(key);
  }
  const pinned = new Set<string>();
  for (const pin of settings.pins) {
    const known =
      pin.account === defaultAccount ||
      settings.accounts.some((account) => account.agent === pin.agent && account.name === pin.account);
    if (!known) fail(path, `pins: no ${pin.agent} account "${pin.account}" for ${pin.dir}`);
    if (accountDisabled(settings, pin.agent, pin.account))
      fail(path, `pins: ${pin.agent} account "${pin.account}" is disabled, so ${pin.dir} cannot be pinned to it`);
    const key = `${pin.agent}:${pin.dir}`;
    if (pinned.has(key)) fail(path, `pins: ${pin.dir} is pinned twice for ${pin.agent}`);
    pinned.add(key);
  }
  for (const [kind, entries] of [
    ["project", settings.projects],
    ["schedule", settings.schedules],
  ] as const) {
    const names = entries.map((entry) => entry.name);
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice) fail(path, `${kind} "${twice}" is listed twice`);
  }
  for (const { name, work } of settings.schedules)
    if (work.kind === "project" && !settings.projects.some((project) => project.name === work.project))
      fail(path, `schedules "${name}": no project "${work.project}"`);
  const remoteNames = new Set<string>();
  const remotePaths = new Set<string>();
  let preferred: string | undefined;
  for (const remote of settings.remotes) {
    if (remoteNames.has(remote.name)) fail(path, `remote "${remote.name}" is listed twice`);
    remoteNames.add(remote.name);
    if (remote.balance === "prefer") {
      if (preferred !== undefined) fail(path, 'only one remote can have balance = "prefer"');
      preferred = remote.name;
    }
    for (const directory of remote.paths) {
      if (remotePaths.has(directory)) fail(path, `remotes: ${directory} is listed twice`);
      remotePaths.add(directory);
    }
  }
  return settings;
}

export function loadSettings(): Settings {
  const path = settingsPath();
  return existsSync(path) ? parseSettings(readFileSync(path, "utf8"), path) : defaults;
}
