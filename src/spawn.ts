import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { claimedLiveFailover } from "./account-failover";
import { type Account, claudeHome, defaultAccount, expandHome } from "./accounts";
import { agyConversationId } from "./agy";
import { claudeConfigDir, findClaudeTranscript } from "./claude-inbox";
import { claudeConfig, type LaunchOutcome, settleLaunch, trustClaudeWorkspace } from "./claude-trust";
import { askClaude, claudeTokenHash, recordClaudeLoginFailure } from "./claude-usage";
import { type CodexStartupBlocker, codexStartupBlocker } from "./codex-startup";
import { transcriptFile } from "./conversation";
import { agentCommand, claudeCommand, promptArguments } from "./launcher";
import { spendsAccount } from "./limit-scope";
import { detectLimit } from "./limits";
import {
  awaySender,
  computerRefusal,
  handoffBox,
  isPeer,
  outboxPath,
  pending,
  post,
  posted,
  recordHandoffReceipt,
  release as releaseMessage,
} from "./mailbox";
import { findRecipient, flush, route as messageRoute, reachable, spawnReportSender } from "./messages";
import { afterMuseWord, museConversationId } from "./muse";
import { codexThreadId } from "./native-sessions";
import { newOpencodeSessionId } from "./opencode";
import { piExtensionPath } from "./pi-status";
import { forgetReads, readQuota } from "./quota";
import { isRemoteName, type Remote, remoteDirectory, runRemote } from "./remotes";
import {
  type AgentChoice,
  autoChain,
  fallbackAgents,
  isAgentChoice,
  ProviderStartFailed,
  type Route,
  routeAfterLimit,
  routed,
  routeForStart,
  routeNew,
  type Selection,
  signIn,
  withProviderFallback,
} from "./routing";
import {
  continuationDigest,
  forget,
  recordClosed,
  recordSpawn,
  restoreRow,
  type Saved,
  savedRow,
  spawnRecord,
  storedSpawnRecord,
} from "./saved-sessions";
import {
  type Agent,
  agentName,
  isFullName,
  listSessions,
  processStartedAt,
  remoteIdentity,
  type Session,
  sessionIdentity,
} from "./sessions";
import { loadSettings, type Settings } from "./settings";
import { recordSpent } from "./spent";
import {
  deadPanes,
  ended,
  endedPane,
  exists,
  hasExited,
  kill,
  kiln,
  paneIdentity,
  paneOutput,
  panePid,
  paneState,
  reapEnded,
  respawn,
  screen,
  shellCommand,
  start,
  survives,
  tmuxFailure,
  tmuxServer,
  zombieStatus,
} from "./tmux";
import { readTranscript } from "./transcript";

export const spawnUsage = `usage: kiln msg spawn <agent|auto> [--dir PATH | --resume ID] [--title T] [--model M] [--effort E] [--account NAME] [--interactive] [--as <@peer>] [--json] -- <prompt>
       a Codex worker that must run git commands spawns with --dir at its linked worktree, or at the main checkout to work in any of its linked worktrees`;

export type SpawnOptions = {
  agent: Agent;
  dir: string;
  title?: string;
  model?: string;
  /** Reasoning effort for this run, passed as the agent's own flag. */
  effort?: string;
  prompt: string;
  /** Start the agent's full terminal UI, so a person can attach and watch it, instead of its headless mode. */
  interactive?: boolean;
  /** Run on this account of the agent instead of the one with the most headroom. */
  account?: string;
  /** Accounts a run of this brief already used up, which the pick skips; set by a failover. */
  tried?: string[];
  /** The generated pane and outbox name for a Claude-to-Codex handoff. */
  handoffReceipt?: string;
  /** Set only by the quota failover launcher, never by spawn arguments. */
  replacedSessions?: string;
  /** A Claude conversation to carry on, in the directory it was started in, instead of starting a new one. */
  resume?: { id: string; codeMode: boolean; title?: string };
};

/**
 * The Claude conversation `id` names: the directory Claude started it in, which `--resume` must run from, and what its
 * transcript says. Claude files it under that directory, which the id does not carry, so it is found by the id alone.
 */
function claudeConversation(
  id: string,
): { cwd: string; codeMode: boolean; title?: string; refusedAt?: number } | undefined {
  if (!/^[A-Za-z0-9-]+$/.test(id)) return undefined;
  const root = join(claudeConfigDir(), "projects");
  let path: string | undefined;
  try {
    for (const match of new Bun.Glob(`*/${id}.jsonl`).scanSync({ cwd: root, absolute: true })) path = match;
  } catch {
    // No projects directory holds no conversations.
  }
  if (!path) return undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes('"cwd"')) continue;
    try {
      const { cwd } = JSON.parse(line);
      if (typeof cwd === "string") {
        const { codeMode, title, limited } = readTranscript(path);
        return { cwd, codeMode: codeMode === true, title, refusedAt: limited?.at };
      }
    } catch {
      // A line still being written is skipped.
    }
  }
  return undefined;
}

/** A spawn as asked for: `auto` leaves the agent to {@link spawnAgent}, which resolves it before anything starts. */
export type SpawnRequest = Omit<SpawnOptions, "agent"> & { agent: AgentChoice };

/** A spawn command's flags that pick its parent and its output rather than how the child runs. */
export type SpawnCommand = SpawnRequest & {
  /** The peer that hears the child's reports and exit, in place of the calling session. */
  as?: string;
  /** Print the child's name and directory as JSON. */
  json?: boolean;
};

/** Parse one spawn command; the prompt follows `--`, so a leading dash stays text. */
export function spawnOptions(args: readonly string[], cwd = process.cwd(), settings?: Settings): SpawnCommand {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      title: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      account: { type: "string" },
      interactive: { type: "boolean" },
      resume: { type: "string" },
      as: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const [agent, ...prompt] = positionals;
  if (!agent || !isAgentChoice(agent) || !prompt.length) throw new Error(spawnUsage);
  // A model, an effort and an account name one agent's own choices, and a resume or an interactive terminal is Claude's.
  const named = ["model", "effort", "account", "resume", "interactive"].find(
    (flag) => values[flag as keyof typeof values] !== undefined,
  );
  if (agent === "auto" && named)
    throw new Error(`--${named} names one agent's own choice; spawn that agent instead of auto`);
  let resume: SpawnOptions["resume"];
  let requested = values.dir ?? ".";
  if (values.resume !== undefined) {
    if (agent !== "claude") throw new Error("--resume is supported for claude only");
    // Claude finds a conversation only from the directory it began in, so that directory is not the spawner's choice.
    if (values.dir !== undefined) throw new Error("--resume runs in the conversation's own directory; drop --dir");
    const id = values.resume.replace(/^claude:/, "");
    const found = claudeConversation(id);
    if (!found) throw new Error(`no Claude conversation ${id}`);
    // Claude runs Code Mode only in its interactive terminal, so a headless resume exits 1 after kiln reported success.
    // An interactive child reports its exit only when closed, so a headless caller would lose its report: refuse.
    if (found.codeMode && !values.interactive)
      throw new Error(
        `Claude conversation ${id} was started in Code Mode, which runs only in the interactive terminal; resume it with --interactive`,
      );
    resume = { id, codeMode: found.codeMode, title: found.title };
    requested = found.cwd;
  }
  const expanded =
    requested === "~" ? homedir() : requested.startsWith("~/") ? resolve(homedir(), requested.slice(2)) : requested;
  const dir = resolve(cwd, expanded);
  const onDevice = !resume && settings && remoteDirectory(settings, dir);
  if (!onDevice && (!existsSync(dir) || !statSync(dir).isDirectory())) throw new Error(`${dir} is not a directory`);
  // OpenCode has no effort flag; its variants ride on the model name (`--model provider/model#variant`).
  if (values.effort !== undefined && agent === "opencode")
    throw new Error("--effort is not supported for opencode; pick a variant with --model provider/model#variant");
  return {
    agent,
    dir,
    title: values.title,
    model: values.model,
    ...(values.effort === undefined ? {} : { effort: values.effort }),
    account: values.account,
    prompt: prompt.join(" "),
    interactive: values.interactive,
    ...(resume ? { resume } : {}),
    as: values.as,
    json: values.json,
  };
}

/** The device runs native spawn against its directory, agents and accounts. */
export async function spawnRemoteAgent(
  options: SpawnRequest,
  { remote, cwd }: { remote: Remote; cwd: string },
  peer?: string,
): Promise<string> {
  const output = await runRemote(
    remote,
    [
      "msg",
      "spawn",
      options.agent,
      "--json",
      `--dir=${cwd}`,
      ...(options.title === undefined ? [] : [`--title=${options.title}`]),
      ...(options.model === undefined ? [] : [`--model=${options.model}`]),
      ...(options.effort === undefined ? [] : [`--effort=${options.effort}`]),
      ...(options.account === undefined ? [] : [`--account=${options.account}`]),
      ...(options.interactive ? ["--interactive"] : []),
      ...(peer === undefined ? [] : [`--as=${peer}`]),
      "--",
      options.prompt,
    ],
    { timeout: 120_000 },
  );
  const value: unknown = JSON.parse(output);
  const name = value && typeof value === "object" && "name" in value ? value.name : undefined;
  const allowed: readonly Agent[] =
    options.agent === "auto"
      ? autoChain
      : !options.resume && options.account === undefined
        ? [options.agent, ...fallbackAgents.filter((agent) => agent !== options.agent)]
        : [options.agent];
  if (
    typeof name !== "string" ||
    !allowed.some((agent) => name.startsWith(`${agent}:`) && name.length > agent.length + 1)
  )
    throw new Error("remote kiln returned no child session name");
  return remoteIdentity(remote.name, name);
}

/** Each agent's own flag for a reasoning effort; OpenCode takes none, so {@link spawnOptions} refuses it there. */
function effortFlags(agent: Agent, effort: string | undefined): string[] {
  if (!effort) return [];
  switch (agent) {
    case "claude":
    case "agy":
      return ["--effort", effort];
    case "codex":
      return ["-c", `model_reasoning_effort=${effort}`];
    case "pi":
      return ["--thinking", effort];
    case "muse":
      return ["--reasoning-effort", effort];
    case "opencode":
    case "nebula":
      return [];
  }
}

/**
 * The provider's headless command for a conversation whose id kiln already chose. `writable` is granted to Codex with
 * `--add-dir`; a Claude command carries its grant already, from {@link claudeGrants}.
 */
export function headlessCommand(
  command: readonly string[],
  agent: Agent,
  id: string,
  prompt: string,
  title?: string,
  model?: string,
  resume?: SpawnOptions["resume"],
  writable: readonly string[] = [],
  effort?: string,
): string[] {
  const chosen = [...(model ? ["--model", model] : []), ...effortFlags(agent, effort)];
  const granted = writable.flatMap((directory) => ["--add-dir", directory]);
  switch (agent) {
    case "opencode":
      return [...command, "run", "--session", id, ...(title ? ["--title", title] : []), ...chosen, prompt];
    case "claude":
      // Print mode stops background work (workflows, monitors, shells) 10 minutes after the last turn. A spawned
      // child is meant to run to completion, and its kiln row and exit report already show one that hangs.
      return [
        "env",
        "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0",
        ...claudeCodeMode(resume),
        ...claudeCommand(command, resume?.codeMode === true),
        "-p",
        ...(resume ? ["--allow-account-switch"] : []),
        ...claudeSession(id, resume),
        ...(title ? ["--name", title] : []),
        ...chosen,
        prompt,
      ];
    case "codex": {
      // Codex refuses a directory that is neither a git repository nor one its config trusts, and the spawner chose
      // this one. The flag belongs to `exec` and may appear only once, so one the configured command passes moves there.
      const skip = "--skip-git-repo-check";
      return [...command.filter((word) => word !== skip), "exec", skip, ...chosen, ...granted, prompt];
    }
    case "pi":
      return [...command, "-p", "--session-id", id, ...chosen, "-e", piExtensionPath(), prompt];
    case "agy":
      // Print mode runs one turn and exits; its answer is what the pane prints, so the exit report carries it.
      return [...command, "-p", prompt, ...chosen];
    case "muse": {
      // `exec` directly follows the muse word, after any wrapper: root options before it never start a session.
      const at = afterMuseWord(command);
      // Muse skips an untrusted workspace's AGENTS.md, project skills and delegation, which a Claude or Codex child in
      // the same folder loads. `--trust-workspace` trusts it for this run only and saves nothing.
      return [
        ...command.slice(0, at),
        "exec",
        "--trust-workspace",
        ...command.slice(at),
        "--session-id",
        id,
        ...chosen,
        prompt,
      ];
    }
    case "nebula":
      throw new Error("kiln lists Nebula runs and cannot start one");
  }
}

/**
 * Claude's interactive command for a conversation whose id kiln already chose. It stays open after its turns, so
 * its parent hears of its exit only when the session is closed. It runs with `configDir`, the Claude config dir kiln
 * trusted its folder in, or with none (the home default) when that is undefined, whatever kiln's tmux server has.
 */
export function interactiveClaudeCommand(
  command: readonly string[],
  id: string,
  prompt: string,
  title?: string,
  model?: string,
  configDir?: string,
  resume?: SpawnOptions["resume"],
  effort?: string,
): string[] {
  return [
    "env",
    ...(configDir ? [`CLAUDE_CONFIG_DIR=${configDir}`] : ["-u", "CLAUDE_CONFIG_DIR"]),
    ...(resume ? Object.entries(resumeOnAnyAccount).map(([key, value]) => `${key}=${value}`) : []),
    ...claudeCodeMode(resume),
    ...claudeCommand(command, resume?.codeMode === true),
    ...claudeSession(id, resume),
    ...(title ? ["--name", title] : []),
    ...(model ? ["--model", model] : []),
    ...effortFlags("claude", effort),
    ...promptArguments("claude", prompt),
  ];
}

/**
 * `command`, Claude's configured command, granting `writable` to the sandbox its commands run in. `--add-dir` would
 * also give the session the folder, and asks first whether to trust it whenever the folder is inside something Claude
 * takes for a repository (any parent holding a `.git`), which holds an interactive child at that prompt. The sandbox's
 * `allowWrite` asks nothing: https://code.claude.com/docs/en/sandboxing#configure-sandboxing. Claude reads only the last
 * `--settings`, so one the command already passes, inline or a file Claude would read from `dir`, carries the grant.
 */
export function claudeGrants(command: readonly string[], dir: string, writable: readonly string[]): string[] {
  if (!writable.length) return [...command];
  const at = command.findLastIndex((word) => word === "--settings" || word.startsWith("--settings="));
  const joined = at >= 0 && command[at] !== "--settings";
  const given = at < 0 ? "{}" : joined ? command[at]?.slice("--settings=".length) : command[at + 1];
  if (given === undefined) throw new Error("the Claude command in kiln's config ends with --settings and no value");
  const text = given.trimStart().startsWith("{") ? given : readFileSync(resolve(dir, given), "utf8");
  const object = (value: unknown): Record<string, unknown> => {
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    if (value === undefined) return {};
    throw new Error(`the --settings given to Claude, ${given}, is not a JSON object where kiln adds its sandbox grant`);
  };
  const settings = object(JSON.parse(text));
  const sandbox = object(settings.sandbox);
  const filesystem = object(sandbox.filesystem);
  const allowed = Array.isArray(filesystem.allowWrite) ? filesystem.allowWrite : [];
  const granted = {
    ...settings,
    sandbox: { ...sandbox, filesystem: { ...filesystem, allowWrite: [...allowed, ...writable] } },
  };
  const rest = at < 0 ? command.length : at + (joined ? 1 : 2);
  return [
    ...command.slice(0, at < 0 ? command.length : at),
    "--settings",
    JSON.stringify(granted),
    ...command.slice(rest),
  ];
}

/**
 * Every account's `projects` and `sessions` are one shared store, so a conversation resumes on any of them. Claude
 * records the account that began a conversation and, resuming on another, stops at a "This session belongs to another
 * account" dialog (copy, change login or exit), which holds an unattended failover at its prompt. This variable makes
 * the interactive resume continue the same conversation; a print-mode resume takes `--allow-account-switch` instead.
 * Claude documents only that flag; the variable is read from the installed binary (2.1.348).
 */
export const resumeOnAnyAccount = { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1" } as const;

/** Claude starts a conversation under the id kiln chose, or carries one on under its own id. */
function claudeSession(id: string, resume: SpawnOptions["resume"]): string[] {
  return [resume ? "--resume" : "--session-id", id];
}

/** Claude resumes a conversation started in Code Mode only with Code Mode on. */
function claudeCodeMode(resume: SpawnOptions["resume"]): string[] {
  return resume?.codeMode ? ["CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1"] : [];
}

/** What a Codex child may write beyond its own directory: linked worktrees' checkouts, and the git metadata under them. */
type GitGrant = { checkouts: string[]; metadata: string[] };

const grantPaths = ({ checkouts, metadata }: GitGrant) => [...checkouts, ...metadata];

/**
 * The git metadata and checkouts a Codex child may write in the repository `dir` is in, which Codex otherwise
 * keeps read-only. Fetch, merge and commit in a linked worktree write that worktree's own admin dir (its `HEAD`,
 * `index`, `FETCH_HEAD` and `ORIG_HEAD`) plus the common dir's `objects`, `refs` and `logs`, so those are granted.
 * The common dir itself is never granted: Codex's `--add-dir` names directories only, so granting it would also make
 * its `config` and `hooks` writable, and a hook or `core.fsmonitor` planted there runs unsandboxed in every later
 * checkout. Nor is the common `worktrees/` dir, which holds every worktree's admin dir.
 *
 * Spawned in a linked worktree, `dir` gets its own admin dir. Spawned in the main checkout, `dir` gets every linked
 * worktree's checkout and admin dir, found from the `gitdir` file each admin dir keeps, so the worker can work in
 * them; it still cannot run git in the main checkout itself, whose `index` and `FETCH_HEAD` are root files of the
 * common dir that a directory grant cannot name. A repository without linked worktrees, and a directory outside one,
 * get no grant.
 */
function gitGrant(dir: string): GitGrant {
  const none = { checkouts: [], metadata: [] };
  const found = Bun.spawnSync(
    ["git", "-C", dir, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
    {
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  if (found.exitCode !== 0) return none;
  const [own, common] = found.stdout.toString().trim().split("\n");
  if (!own || !common) return none;
  const worktrees = own === common ? linkedWorktrees(common) : [{ admin: own, checkout: undefined }];
  if (worktrees.length === 0) return none;
  const shared = ["objects", "refs", "logs"].map((part) => join(common, part)).filter((path) => existsSync(path));
  return {
    checkouts: worktrees.flatMap(({ checkout }) => (checkout ? [checkout] : [])),
    metadata: [...worktrees.map(({ admin }) => admin), ...shared],
  };
}

/**
 * Each linked worktree of the repository whose common git dir is `common`: its admin dir under `worktrees/` and
 * the checkout whose `.git` file the admin dir's `gitdir` file names, resolved against the admin dir since git can
 * record it relative. A child may write an admin dir it was granted, so the `gitdir` file is not trusted alone: the
 * checkout's `.git` must be a regular file that points back at the same admin dir, and the checkout must lie outside
 * the common dir. A worktree whose checkout is gone or fails that check is left out, the first for `git worktree
 * prune` to remove.
 */
function linkedWorktrees(common: string): { admin: string; checkout: string }[] {
  let names: string[];
  try {
    names = readdirSync(join(common, "worktrees")).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const admin = join(common, "worktrees", name);
    try {
      const named = readFileSync(join(admin, "gitdir"), "utf8").trim();
      if (!named) return [];
      const dotGit = resolve(admin, named);
      const checkout = dirname(dotGit);
      if (basename(dotGit) !== ".git" || !lstatSync(dotGit).isFile()) return [];
      const back = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
      if (!back || realpathSync(resolve(checkout, back)) !== realpathSync(admin)) return [];
      if (!relative(realpathSync(common), realpathSync(checkout)).startsWith("..")) return [];
      return [{ admin, checkout }];
    } catch {
      return [];
    }
  });
}

/**
 * The directories a child's agent sandbox must let it write besides its own: the outbox it sends
 * from, and for Codex the git metadata and linked worktrees {@link gitGrant} names, which Codex otherwise keeps read-only
 * so `git commit` fails. Claude's sandbox already opens a worktree's shared `.git` for a session started in the worktree. The other agents run their
 * commands unsandboxed.
 */
export function spawnGrants(agent: Agent, dir: string, outbox: string): string[] {
  switch (agent) {
    case "claude":
      return [outbox];
    case "codex":
      return [outbox, ...grantPaths(gitGrant(dir))];
    case "opencode":
    case "pi":
    case "muse":
    case "agy":
    case "nebula":
      return [];
  }
}

/** The messages a child left in its outbox, oldest first. */
function outboxFiles(box: string): string[] {
  try {
    return readdirSync(outboxPath(box))
      .filter((file) => file.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Post what a sandboxed child left in its outbox as from that child. Its sandbox hid the sessions, so the name it gave
 * is resolved here, against `sessions`; one that finds no session now waits under the name as given. Each file posts
 * under its own id, so the watcher and the exit hook relaying it together post it once.
 */
function readOutboxMessage(path: string): { to?: unknown; body?: unknown } {
  try {
    return JSON.parse(readFileSync(path, "utf8")) ?? {};
  } catch {
    // Only a finished write is renamed to .json, so one that does not parse is not a message.
    return {};
  }
}

function hasQueuedReceipt(boxes: readonly string[]): boolean {
  return boxes.some((box) =>
    outboxFiles(box).some((file) => {
      const { to, body } = readOutboxMessage(join(outboxPath(box), file));
      return typeof to === "string" && typeof body === "string" && handoffBox(to) !== undefined;
    }),
  );
}

function drainOutbox(
  box: string,
  from: string,
  sessions: readonly Session[] | undefined,
  record?: Saved | "unreadable",
) {
  let posted = 0;
  let receiptPending = false;
  let ordinaryBlocked = false;
  for (const file of outboxFiles(box)) {
    const path = join(outboxPath(box), file);
    const message = readOutboxMessage(path);
    if (typeof message.to === "string" && typeof message.body === "string") {
      if (handoffBox(message.to)) {
        if (record === "unreadable") {
          receiptPending = true;
          continue;
        }
        if (record?.agent === "codex" && record.pane === box && record.handoffReceipt) {
          try {
            if (recordHandoffReceipt(record.handoffReceipt, `codex:${record.id}`, message.to, message.body)) posted++;
          } catch {
            receiptPending = true;
            continue;
          }
        }
        rmSync(path, { force: true });
        continue;
      }
      if (ordinaryBlocked) continue;
      let [sender, to, body] = [from, message.to, message.body];
      const full = isFullName(message.to) || isRemoteName(message.to);
      // Without discovery only a full name or a peer can be addressed; any other waits in the outbox for a pass that has
      // it. A peer is a mailbox, never a session, so its name is posted as given.
      if (!sessions) {
        if (!full && !isPeer(message.to)) continue;
        to = awaySender(message.to) ?? to;
      } else if (!isPeer(message.to))
        try {
          to = sessionIdentity(findRecipient(sessions, message.to));
        } catch (error) {
          // A full name waits in the mailbox or goes to the away peer that last wrote from it here. Any other name finds
          // no one, and the child was told only that it was queued, so it hears back why the message went nowhere.
          if (!full)
            [sender, to, body] = notice(
              from,
              message.to,
              error instanceof Error ? error.message : String(error),
              message.body,
            );
          else to = awaySender(message.to) ?? to;
        }
      // Its sandbox hid the child's own name from it, so it is checked here.
      if (sender === from && to === from) [sender, to, body] = notice(from, to, "you cannot message yourself", body);
      const refusal = sender === from && isPeer(to) ? computerRefusal(to) : undefined;
      if (refusal) [sender, to, body] = notice(from, message.to, refusal, body);
      try {
        post(sender, to, body, undefined, undefined, `outbox:${box}:${file}`);
      } catch {
        // A send limit or a locked mailbox leaves it, and the rest after it, for the next pass.
        ordinaryBlocked = true;
        continue;
      }
      posted++;
    }
    rmSync(path, { force: true });
  }
  return { posted, receiptPending };
}

/** What a child that sent from its outbox hears back when its message reached no one: the reason, then what it sent. */
function notice(child: string, to: string, reason: string, body: string): [string, string, string] {
  return [spawnReportSender(child), child, `Your message to ${to} was not delivered: ${reason}\n\n${body}`];
}

/** Whether a message was posted from one of these outboxes. */
const fromOutboxes = (boxes: readonly string[]) => (message: { id: string }) =>
  boxes.some((box) => message.id.startsWith(`outbox:${box}:`));

/**
 * A run that reads only its brief never takes what a child sent it, so the message is marked failed and the child hears
 * why, rather than it waiting unread until it expires (#400). A message posted while discovery was down could not be
 * checked then, so every one still pending from these outboxes is checked against `sessions`.
 */
function returnRefused(boxes: readonly string[], sessions: readonly Session[]): void {
  for (const message of pending().filter(fromOutboxes(boxes))) {
    const session = sessions.find((session) => reachable(session) && sessionIdentity(session) === message.to);
    const way = session && messageRoute(session, undefined, message.from);
    if (!way || !("refused" in way)) continue;
    try {
      post(
        ...notice(message.from, message.to, way.refused, message.body),
        undefined,
        undefined,
        `refused:${message.id}`,
      );
    } catch {
      // A send limit or a locked mailbox leaves the message pending for the next pass.
      continue;
    }
    releaseMessage(message.id, true);
  }
}

/**
 * Relay a child's outbox and deliver what it sent. Returns whether anything still waits: a message the mailbox refused,
 * or one to a parent that is answering a question, so the watcher tries again later.
 */
async function relayOutbox(boxes: readonly string[], child: string, name: string, run: string): Promise<boolean> {
  let sessions: Session[] | undefined;
  try {
    // Only a whole list: a name that a failed listing left out would be called unknown to the child that sent to it.
    const settings = loadSettings();
    const pendingNames = pending().map((message) => message.to);
    const remotes = settings.remotes.filter((remote) =>
      pendingNames.some((name) => isRemoteName(name) && name.startsWith(`${remote.name}/`)),
    );
    sessions = await listSessions({ kitty: false, remotes }, false, true);
  } catch {
    // The messages stay in the outbox for the next pass.
  }
  let record: Saved | "unreadable" | undefined;
  try {
    record = runRecord(name, run);
  } catch {
    record = "unreadable";
  }
  // Ordinary mail can use the identity the watcher was given. Receipts still require a readable authorization.
  const from = child || (record && record !== "unreadable" ? `${record.agent}:${record.id}` : "");
  if (!from) return record === "unreadable";
  for (const box of boxes) {
    // A mailbox write failed. Leave the receipt in its outbox and retry before touching the mailbox again.
    if (drainOutbox(box, from, sessions, record).receiptPending) return true;
  }
  if (sessions) returnRefused(boxes, sessions);
  for (const box of boxes.slice(1)) releaseOutbox(box);
  // Only what these outboxes posted: an earlier run's exit report to a parent that is gone is not this watcher's to retry.
  const ours = fromOutboxes(boxes);
  const waiting = pending().filter(ours);
  const left = () => boxes.some((box) => outboxFiles(box).length > 0);
  if (!sessions || !waiting.length) return left() || waiting.length > 0;
  try {
    const outcomes = await flush(sessions, { recipients: new Set(waiting.map((message) => message.to)) });
    return left() || outcomes.some((outcome) => !outcome.delivered && ours(outcome.message));
  } catch {
    return true;
  }
}

/** Remove an outbox once it holds no message, with the mount points Codex's sandbox left in it. */
function releaseOutbox(box: string): void {
  clearMountPoints([outboxPath(box)]);
  try {
    rmdirSync(outboxPath(box));
  } catch {
    // Gone already, or holding a message kiln could not relay yet, which a resumed run relays.
  }
}

/**
 * Codex's sandbox makes an empty directory in each root it grants for every name it protects there (`.codex`,
 * `.agents`, `.git`), as a mount point, and leaves it behind. Git never gives an entry of its own a leading dot in a
 * granted git directory, and an outbox holds only messages, so an empty one there is Codex's, and goes once the child
 * has exited. Another Codex child of the same repository may still mount over one; removing it only lets that child
 * write a name git never reads. A granted checkout is a working tree, where a leading dot is no sign of Codex's and a
 * sibling child's protection may be live, so its mount points are left.
 */
function clearMountPoints(dirs: readonly string[]): void {
  for (const dir of dirs) {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries.filter((entry) => entry.startsWith(".")))
      try {
        rmdirSync(join(dir, entry));
      } catch {
        // Not empty, or not a directory: not a mount point.
      }
  }
}

/**
 * The outbox a run sends from. A resumed child keeps its pane name, so the outbox is named for the run too: the
 * previous run's reporter, clearing its own, must not remove the one the new run's sandbox was granted.
 */
const outboxKey = (pane: string, run: string) => (run ? `${pane}.${run}` : pane);

/**
 * The outboxes a run relays: its own, then any an earlier run in the pane left holding a message it could not relay.
 * A resumed child is the same conversation, so it relays those as the same sender. A pane name has no dot.
 */
function paneOutboxes(pane: string, run: string): string[] {
  const box = outboxKey(pane, run);
  try {
    return [
      box,
      ...readdirSync(dirname(outboxPath(box))).filter((entry) => entry !== box && entry.startsWith(`${pane}.`)),
    ];
  } catch {
    return [box];
  }
}

/** How long the exit watcher waits before trying again to deliver a message its child sent that could not go yet. */
const relayRetryMs = 5_000;

/** A tmux `pane-died` hook value that runs one command through a shell, quoted for tmux's own parser. */
export function exitHook(argv: readonly string[]): string {
  return `run-shell -b "${shellCommand(argv).replaceAll(/([\\"$`])/g, "\\$1")}"`;
}

/**
 * The server's `pane-exited` hook, which `start` sets for a session it opens without an exit hook. It tells the saved
 * sessions that a pane's run ended while its server ran, which a server killed later cannot be read for. tmux expands the formats when the hook
 * fires: the pane's id, which a respawn keeps, and the server's pid.
 */
export const closedHook = (): string => exitHook(exitReporter("closed", "#{hook_pane}", "#{pid}"));

/** What a spawned child's exit report says, naming the child and the reason its process printed, if any. */
export function exitMessage(
  child: string,
  title: string | undefined,
  status: number | undefined,
  output: string | undefined,
): string {
  const worked = title ? ` while working on "${title}"` : "";
  const ended =
    status === 0
      ? `Child ${child} finished${worked}.`
      : status === undefined
        ? `Child ${child} ended${worked}.`
        : `Child ${child} exited with status ${status}${worked}.`;
  const reason = output?.trim();
  return reason ? `${ended}\n\nLast output:\n\n${reason}` : ended;
}

/**
 * The mailbox id of one run's exit report. A resumed child keeps its conversation id, so the start time its spawn
 * recorded tells one run's exit from the next, while the hook and the watcher reporting the same run share one id and
 * so post one message.
 */
export function exitReportId(record: Pick<Saved, "agent" | "id" | "startedAt">): string {
  return `exit:${record.agent}:${record.id}:${record.startedAt}`;
}

/** How long a spawn waits for Codex to start its thread. It bounds a run that hangs before then. */
const codexThreadWaitMs = 30_000;

/**
 * The conversation a spawned run holds open once it starts one; an Antigravity run names its own, as Codex does. Codex
 * holds its thread's writer lock until it exits, so the lock names the thread exactly. Undefined when the process
 * exits, or hangs, first.
 */
export async function spawnedConversation(
  pid: number,
  find: (pid: number) => string | undefined,
  waitMs = codexThreadWaitMs,
): Promise<string | undefined> {
  for (const deadline = Date.now() + waitMs; ; await sleep(25)) {
    const thread = find(pid);
    // An exited run that tmux has not reaped yet is gone too, so a lost SIGCHLD does not hold the wait to its deadline.
    if (thread || hasExited(pid) !== false || Date.now() >= deadline) return thread;
  }
}

/**
 * Wait for an interactive Codex to open its thread, watching its pane for a startup prompt that waits for a person.
 * A prompt wins over a thread found in the same pass, since the thread has not begun work until the prompt is answered.
 */
async function spawnedInteractiveCodex(
  pid: number,
  name: string,
  waitMs = codexThreadWaitMs,
): Promise<{ thread?: string; blocker?: CodexStartupBlocker }> {
  for (const deadline = Date.now() + waitMs; ; await sleep(25)) {
    const blocker = codexStartupBlocker(screen(name)?.text ?? "");
    if (blocker) return { blocker };
    const thread = codexThreadId(pid);
    if (thread) return { thread };
    if (hasExited(pid) !== false || Date.now() >= deadline) return {};
  }
}

/** How long a spawn waits for tmux to read the status of a command that has exited. */
const exitReadWaitMs = 1_000;

/**
 * The exit of a pane whose command `pid` has ended, or undefined while it runs or once its session is gone. tmux learns of
 * an exit after the kernel does, so a command that has exited can still read as running, or as dead without a status (see
 * {@link paneState}); its exit is on a later read, so that is waited for. tmux clears the pid of a command it has reaped,
 * so an undefined one has ended too. A command that has exited without tmux reading it by the deadline has the status
 * the kernel still holds, or -1 as kiln reports any exit it cannot read, with what it printed.
 */
async function settledExit(
  name: string,
  pid: number | undefined,
): Promise<{ status: number; output: string } | undefined> {
  for (const deadline = Date.now() + exitReadWaitMs; ; await sleep(25)) {
    const seen = paneState(name);
    if (seen === "gone") return undefined;
    if (!("waiting" in seen)) return seen;
    if (pid !== undefined && hasExited(pid) === false) return undefined;
    if (Date.now() >= deadline)
      return { status: (pid === undefined ? undefined : zombieStatus(pid)) ?? -1, output: paneOutput(`=${name}:`) };
  }
}

/**
 * An interactive Claude in a home whose `.claude.json` exists without `hasCompletedOnboarding` opens its first-run
 * theme picker and never reads the prompt, so the spawn is refused up front with the way out. A missing or unreadable
 * file says nothing about the home and is left to the start deadline.
 */
export function assertOnboarded(json: string, configDir: string | undefined): void {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(json, "utf8"));
  } catch {
    return;
  }
  if (
    typeof config !== "object" ||
    config === null ||
    (config as Record<string, unknown>).hasCompletedOnboarding === true
  )
    return;
  throw new Error(
    `Claude's first-run setup is not finished in ${json}, so an interactive spawn would stop at its theme picker. ` +
      `Run \`${configDir ? `CLAUDE_CONFIG_DIR=${configDir} ` : ""}claude\` once and finish setup (or wait if the home is being migrated), then spawn again`,
  );
}

/** How long a spawn waits for an interactive Claude to start under its launcher and register its session. */
const claudeStartWaitMs = 30_000;

/** How many times a spawn starts an interactive Claude that lands on a config dir that had not trusted its folder. */
const claudeLaunches = 3;

/**
 * Make sure the interactive Claude a spawn started reads a config that trusts its folder, so it reads its prompt
 * instead of waiting at the trust dialog. Kiln trusted the folder in the config dir it passed, but a launcher such as a
 * multi-account wrapper can choose another one after it starts. When the launch reaches a config that had not trusted
 * the folder, kiln trusts it there and starts Claude again, because Claude reads trust only as it starts. Returns the
 * pane's process; throws, closing the session, when every launch lands on an untrusted config or Claude has not
 * registered its session by the deadline, which is how a startup dialog kiln does not answer holds it.
 */
export async function settleClaudeTrust(
  name: string,
  id: string,
  options: Pick<SpawnOptions, "dir" | "account">,
  argv: string[],
  title: string,
  hook: string,
  waitMs = claudeStartWaitMs,
  env: Record<string, string> = {},
): Promise<number | undefined> {
  for (let launch = 1; ; launch++) {
    const pid = await panePid(name);
    if (!pid) return pid;
    let outcome: LaunchOutcome;
    try {
      outcome = await settleLaunch(pid, id, options.dir, waitMs);
    } catch (error) {
      kill(name);
      throw error;
    }
    if (outcome === "unregistered") {
      const shown = (screen(name)?.text ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join("\n");
      kill(name);
      throw new Error(
        `Claude had not started its session after ${waitMs / 1000} s, so kiln closed it. If its screen below shows a prompt kiln does not answer, run \`claude\` once in this account's home, answer it, then spawn again. Its screen showed:\n${shown}`,
      );
    }
    // Registered or ended: every config the launch reached trusts the folder, so the dialog is not what holds it.
    if (outcome !== "untrusted") return pid;
    kill(name);
    if (launch === claudeLaunches)
      throw new Error(
        `Claude started ${launch} times under a config dir that had not trusted ${options.dir}; it is trusted in each now`,
      );
    if (
      !start(name, options.dir, argv, title, false, hook, env, undefined, {
        accountPinned: options.account !== undefined,
      })
    )
      throw new Error(`could not start ${agentName("claude")}: ${tmuxFailure()}`);
  }
}

/**
 * The command a pane's exit hook or its exit watcher runs. Neither runs in the spawner's process: the hook runs in the
 * tmux server's environment and the watcher in its own, so each is told the server that holds the pane: its name and,
 * when tmux was pointed at one, the directory its socket is in. A reporter that read another server would find no such
 * pane, and report a child it cannot see as ended without its status.
 */
export function exitReporter(...args: string[]): string[] {
  const directory = process.env.TMUX_TMPDIR ? [`TMUX_TMPDIR=${process.env.TMUX_TMPDIR}`] : [];
  return ["env", `KILN_TMUX_SERVER=${tmuxServer()}`, ...directory, kiln, "msg", ...args];
}

/** How often the exit watcher reads its pane. */
const watchIntervalMs = 500;
/** A dead pane's reporters give transient state and mailbox failures time to clear. */
const exitRetryWindowMs = 30_000;

/**
 * Report a spawned child's exit without its `pane-died` hook, which a tmux built with libutempter can miss: tmux runs
 * its utmp helper with SIGCHLD reset to its default, so a command that exits then is never reaped, the pane stays dead
 * without a status and the hook never fires. Reading the pane sends tmux the SIGCHLD it may have lost, so its exit is
 * collected and reported with its real status. It stops once the session is gone, however it went, or a respawn
 * replaces the command it watched.
 */
export async function watchSpawnExit(
  name: string,
  child: string,
  parent: string,
  run = "",
  intervalMs = watchIntervalMs,
): Promise<void> {
  let generation: string | undefined;
  const boxes = paneOutboxes(name, run);
  let retryAt: number | undefined;
  let exitRetryUntil: number | undefined;
  for (;;) {
    const seen = paneState(name);
    // A pane's session can be gone before its exit is read: a person closed it, tmux restarted, or a tmux without
    // remain-on-exit removed it as its command ended. The record still names the child and its parent, so the watcher
    // reports it as ended instead of returning silently (#240).
    // A respawn drops the pane's hook and gives it a command that belongs to whoever respawned it, so it is left alone.
    if (seen !== "gone") {
      generation ??= seen.generation;
      if (seen.generation !== generation) return;
    }
    if (seen === "gone" || !("waiting" in seen)) {
      exitRetryUntil ??= performance.now() + exitRetryWindowMs;
      if ((await reportSpawnExit(name, child, parent, run)) !== "retry") return;
      if (performance.now() + relayRetryMs >= exitRetryUntil)
        throw new Error(`could not finish reporting the exit of ${name} before the retry deadline`);
      await sleep(relayRetryMs);
      continue;
    }
    // The child runs in its agent's sandbox, which hides the sessions, so this watcher, outside it, delivers for it.
    // A failed pass waits out its retry delay rather than running discovery on every tick.
    if (retryAt === undefined ? boxes.some((box) => outboxFiles(box).length > 0) : Date.now() >= retryAt)
      retryAt = (await relayOutbox(boxes, child, name, run)) ? Date.now() + relayRetryMs : undefined;
    await sleep(intervalMs);
  }
}

/**
 * Start that watcher as its own process, so it outlives the spawner and a person's shell. The hook stays the fast path;
 * a watcher that cannot start only loses the fallback, and the hook still reports an exit it sees.
 */
function watchInBackground(name: string, child: string, parent: string, run = ""): void {
  try {
    Bun.spawn(exitReporter("watch", name, child, parent, run), {
      // Its own session, so a hangup or a group kill that ends the spawner's shell or tool call leaves it running.
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).unref();
  } catch {
    // The hook still reports an exit on a tmux that fires it; nothing else is needed here.
  }
}

/** A launched provider exited or lost its identity before Kiln could establish what it did. */
export class ProviderLaunchUnconfirmed extends Error {}

/** Start a headless agent in kiln's tmux server and record the calling agent, if any, as its parent. Returns its kiln id. */
export async function spawnAgent(request: SpawnRequest, parent?: string): Promise<string> {
  const settings = loadSettings();
  if (request.agent !== "auto" && (request.resume || request.tried?.length))
    return (await startSpawn({ ...request, agent: request.agent }, settings, parent)).child;
  const fallbacks = request.agent === "auto" ? autoChain : undefined;
  const { agent, route } = await routeForStart(request.agent, settings, {
    cwd: request.dir,
    requested: request.account,
    model: request.model,
    ...(fallbacks ? { fallbacks } : {}),
  });
  if (agent === request.agent) return (await startSpawn({ ...request, agent }, settings, parent, route)).child;
  return withProviderFallback(
    { agent, route },
    settings,
    { cwd: request.dir, ...(fallbacks ? { fallbacks } : {}) },
    async (next) =>
      (
        await startSpawn(
          { ...request, agent: next.agent, model: undefined, effort: undefined },
          settings,
          parent,
          next.route,
        )
      ).child,
  );
}

async function startSpawn(
  options: SpawnOptions,
  settings: Settings,
  parent?: string,
  selectedRoute?: Route,
): Promise<{ child: string; receipt?: string }> {
  const command = settings.agents[options.agent];
  if (!command[0] || !Bun.which(command[0]))
    throw new ProviderStartFailed(`${command[0] ?? agentName(options.agent)} is not on PATH`);
  const title = options.title ?? options.resume?.title ?? `${options.agent} · ${basename(options.dir)}`;
  // The account is chosen before anything starts: one at its limit is never picked, so a spawn can refuse here.
  const route =
    selectedRoute ??
    (await routeNew(options.agent, settings, {
      requested: options.account,
      skip: options.tried,
      cwd: options.dir,
      model: options.model,
    }));
  const account = {
    account: route.name,
    brief: options.prompt,
    handoffReceipt: options.handoffReceipt,
    replacedSessions: options.replacedSessions,
    tried: options.tried?.length ? options.tried.join(",") : undefined,
  };
  // A child in its agent's sandbox cannot see the sessions, so what it sends waits in an outbox its spawn relays.
  const outbox = (box: string) => {
    // A box this spawn did not make is another run's, which a failed start must leave alone.
    const made = mkdirSync(outboxPath(box), { recursive: true, mode: 0o700 }) !== undefined;
    return {
      release: () => made && releaseOutbox(box),
      env: { ...route.env, KILN_OUTBOX: outboxPath(box), KILN_HANDOFF_RECEIPT: options.handoffReceipt ?? "" },
      writable: spawnGrants(options.agent, options.dir, outboxPath(box)),
    };
  };

  if (options.agent === "codex" || options.agent === "agy" || (options.agent === "muse" && options.interactive)) {
    const agent = options.agent;
    const capability = options.replacedSessions ? crypto.randomUUID() : "";
    // These agents name their own conversation only after they start, so the pane is named before the id is known.
    const name = `${agent}-${crypto.randomUUID()}`;
    const { env, writable, release } = outbox(name);
    // The exit hook names the pane; the record made below supplies the id once the thread exists.
    const hook = exitHook(exitReporter("exit", name, "", parent ?? ""));
    const interactive = options.interactive;
    // Codex can strip inherited variables from tool shells. Bind the acknowledgment to this launch
    // after saving the reusable brief, so a retry cannot write to the previous pane's outbox.
    let prompt = options.prompt;
    if (agent === "codex" && options.handoffReceipt) {
      const send = shellCommand([
        "env",
        `KILN_OUTBOX=${env.KILN_OUTBOX}`,
        `KILN_HANDOFF_RECEIPT=${options.handoffReceipt}`,
        "kiln",
        "msg",
        "send",
        options.handoffReceipt,
        "-",
      ]);
      prompt += `\n\nAcknowledge the outstanding scope in your first progress update. Pass the full outstanding scope and your first concrete next action on stdin to \`${send}\`, then continue the work.`;
    }
    const argv = interactive
      ? [
          ...command,
          ...(agent === "codex" ? writable.flatMap((directory) => ["--add-dir", directory]) : []),
          ...(options.model ? ["--model", options.model] : []),
          ...effortFlags(agent, options.effort),
          ...promptArguments(agent, prompt),
        ]
      : headlessCommand(command, agent, "", prompt, undefined, options.model, undefined, writable, options.effort);
    if (
      !start(name, options.dir, argv, title, false, hook, env, undefined, {
        privateEnv: { KILN_CONTINUATION: capability },
        accountPinned: options.account !== undefined,
      })
    ) {
      release();
      throw new Error(`could not start ${agentName(agent)}: ${tmuxFailure()}`);
    }
    const pid = await panePid(name);
    const started = pid
      ? agent === "codex" && interactive
        ? await spawnedInteractiveCodex(pid, name)
        : {
            thread: await spawnedConversation(
              pid,
              { codex: codexThreadId, agy: agyConversationId, muse: museConversationId }[agent],
            ),
          }
      : {};
    if (started.blocker) {
      kill(name);
      release();
      clearMountPoints(gitGrant(options.dir).metadata);
      throw new ProviderStartFailed(`${agentName(agent)} did not start: ${started.blocker.reason}`);
    }
    const thread = started.thread;
    // A short turn can finish between two identity reads. The exit status alone cannot establish what ran.
    const failed = thread ? undefined : await settledExit(name, pid);
    // A finished agy run that exited cleanly before its conversation was seen still answered; its exit report says so.
    if (failed && (agent === "codex" || failed.status !== 0)) {
      kill(name);
      release();
      if (agent === "codex") clearMountPoints(gitGrant(options.dir).metadata);
      const reason = failed.output.trim();
      throw new ProviderLaunchUnconfirmed(
        `${agentName(agent)} exited with status ${failed.status} before Kiln identified its conversation${reason ? `:\n${reason}` : ""}`,
      );
    }
    if (!pid) {
      kill(name);
      release();
      throw new ProviderLaunchUnconfirmed(`could not find the ${agentName(agent)} process kiln started`);
    }
    const startedAt = processStartedAt(pid) ?? Date.now();
    // The thread id names the rollout, which stays readable after the process exits. A run that hangs before starting
    // its thread has no rollout, and keeps the name of its process.
    const id = thread ?? `${pid}:${startedAt}`;
    const saved = recordSpawn({
      agent,
      id,
      cwd: options.dir,
      title,
      parent,
      startedAt,
      pid,
      ...paneIdentity(name),
      pane: name,
      interactive,
      ...account,
      continuationDigest: capability ? continuationDigest(capability) : undefined,
    });
    const child = `${agent}:${id}`;
    // The launch identity can relay ordinary mail even if saving the receipt authorization failed.
    watchInBackground(name, saved ? "" : child, parent ?? "");
    if (ended(name)) {
      try {
        await reportSpawnExit(name, "", parent ?? "");
      } catch {
        // A reporting failure does not undo startup. The exit watcher owns the report.
      }
    }
    return { child, receipt: saved ? options.handoffReceipt : undefined };
  }

  const id = options.resume?.id ?? (options.agent === "opencode" ? newOpencodeSessionId() : crypto.randomUUID());
  // An interactive Claude waits at its trust dialog, never reading the prompt, in a folder its config has not trusted.
  // Only the directory the spawner named is trusted, in the config dir this spawn runs Claude with. A headless Claude
  // (`-p`) never asks, so this grants an interactive child what a headless one in the same folder already has.
  // That is the routed account's, which the command names itself, so the pane's environment cannot put it elsewhere.
  const configDir =
    route.env.CLAUDE_CONFIG_DIR ||
    (route.unset === "CLAUDE_CONFIG_DIR" ? undefined : process.env.CLAUDE_CONFIG_DIR) ||
    undefined;
  if (options.interactive && options.agent === "claude") {
    const { json } = claudeConfig({ ...process.env, CLAUDE_CONFIG_DIR: configDir });
    assertOnboarded(json, configDir);
    await trustClaudeWorkspace(options.dir, json);
  }
  const name = `${options.agent}-${id.replaceAll(/[^A-Za-z0-9]/g, "").slice(0, 20)}`;
  // A pane whose agent has exited, as one an OOM killer took stays when nothing reaped it, holds nothing to resume
  // beside: its run is reported, as its own reporters would have, and the pane closed so this run can take the name.
  // Reporting closes the pane only once its exit is posted, and only the pane it read, so a run another resume started
  // meanwhile stays.
  const left = endedPane(name);
  if (left) {
    const previousRun = spawnRecord(name);
    if (previousRun) await reportSpawnExit(name, "", "", previousRun.runBound ? String(previousRun.startedAt) : "");
    else reapEnded(left);
  }
  const unreported = endedPane(name);
  if (unreported)
    throw new Error(
      `${options.agent}:${id}'s previous run in ${name} exited with status ${unreported.status} and kiln could not report it to its parent; run the spawn again to retry`,
    );
  // A conversation still running in its pane is not resumed a second time beside it.
  if (exists(name)) throw new Error(`${options.agent}:${id} is already running in ${name}`);
  const startedAt = Date.now();
  const { env: outboxEnv, writable, release } = outbox(outboxKey(name, String(startedAt)));
  // The pane's first process is the `env` that names Claude's config dir, and until it execs Claude its environment is
  // the pane's. A trust settle reading it then would take the tmux server's config for the launch's, and trust the folder
  // there (#390), so the pane itself carries the config dir; empty reads as unset, the home default `env -u` gives.
  const env =
    options.interactive && options.agent === "claude"
      ? { ...outboxEnv, CLAUDE_CONFIG_DIR: configDir ?? "" }
      : outboxEnv;
  const launch = options.agent === "claude" ? claudeGrants(command, options.dir, writable) : command;
  // Claude titles its own session from the prompt, and that title outranks the recorded one: name it only when asked.
  const interactiveArgv = (): string[] => {
    if (options.agent === "claude")
      return interactiveClaudeCommand(
        launch,
        id,
        options.prompt,
        options.title,
        options.model,
        configDir,
        options.resume,
        options.effort,
      );
    if (options.agent === "opencode")
      return routed(
        [
          ...command,
          "--session",
          options.resume?.id ?? id,
          ...(options.model ? ["--model", options.model] : []),
          ...promptArguments("opencode", options.prompt),
        ],
        route,
      );
    // Pi's interactive mode creates a chosen id with `--session-id`, and resumes one with `--session`.
    return routed(
      [
        ...command,
        "-e",
        piExtensionPath(),
        ...(options.resume ? ["--session", options.resume.id] : ["--session-id", id]),
        ...(options.model ? ["--model", options.model] : []),
        ...effortFlags("pi", options.effort),
        ...promptArguments("pi", options.prompt),
      ],
      route,
    );
  };
  const argv = options.interactive
    ? interactiveArgv()
    : routed(
        headlessCommand(
          launch,
          options.agent,
          id,
          options.prompt,
          options.agent === "claude" ? options.title : title,
          options.model,
          options.resume,
          [],
          options.effort,
        ),
        route,
      );
  const run = {
    agent: options.agent,
    id,
    cwd: options.dir,
    title,
    parent,
    startedAt,
    pane: name,
    runBound: true,
    interactive: options.interactive || undefined,
    ...(options.agent === "claude" ? { claudeHome: configDir ? expandHome(configDir) : claudeHome() } : {}),
    ...account,
  };
  // A resumed child keeps its pane name, so its hook and watcher carry this run's start time and report only while the
  // record is still this run's: a previous run's late hook must not reap this pane or report it to that run's parent.
  const token = String(run.startedAt);
  const hook = exitHook(exitReporter("exit", name, `${options.agent}:${id}`, parent ?? "", token));
  // Record this run before its pane can exit: an exit hook that fired first would read the previous run's record and
  // so, bound to this run, report nothing. A spawn that fails puts the previous record back.
  const previous = savedRow(run);
  recordSpawn(run);
  let pid: number | undefined;
  try {
    if (
      !start(name, options.dir, argv, title, false, hook, env, undefined, {
        accountPinned: options.account !== undefined,
      })
    )
      throw new Error(`could not start ${agentName(options.agent)}: ${tmuxFailure()}`);
    pid =
      options.interactive && options.agent === "claude"
        ? await settleClaudeTrust(name, id, options, argv, title, hook, undefined, env)
        : await panePid(name);
  } catch (error) {
    if (previous) restoreRow(previous);
    else forget(run);
    // Nothing ran there long enough to leave a message, so the outbox would only be left behind.
    release();
    throw error;
  }
  recordSpawn({ ...run, pid, ...paneIdentity(name) });
  watchInBackground(name, `${options.agent}:${id}`, parent ?? "", token);
  if (ended(name)) await reportSpawnExit(name, `${options.agent}:${id}`, parent ?? "", token);
  return { child: `${options.agent}:${id}` };
}

/**
 * The record of the run a reporter was made for, or nothing when the pane has none or a later run owns it now: that
 * reporter's run was reported, or failed to start. A reporter naming no run acts only on a record whose hooks name none
 * either, from a Codex spawn or an older kiln.
 */
function runRecord(name: string, run: string): Saved | undefined {
  const record = storedSpawnRecord(name);
  // The hook can beat registration. The spawner checks for an already-ended pane after saving its record.
  if (!record) return undefined;
  return (run ? Number(run) === record.startedAt : !record.runBound) ? record : undefined;
}

/**
 * A spawned child's process has exited: tell its parent why, so a child that stops on a usage limit is not lost, then
 * close the pane kept for this report. The parent may be gone too; the message then waits in the mailbox. `run` is the
 * start time of the run the hook or watcher was made for; a Codex pane is named per run, so its reporters carry none.
 */
export async function reportSpawnExit(
  name: string,
  _child: string,
  parent: string,
  run = "",
): Promise<"retry" | undefined> {
  const boxes = paneOutboxes(name, run);
  let reported: Saved | undefined;
  try {
    reported = runRecord(name, run);
  } catch {
    return hasQueuedReceipt(boxes) ? "retry" : undefined;
  }
  if (!reported) return;
  // A spawn from a shell, a timer or a detached worker records no caller, but the parent found for it later by process
  // ancestry is in the record, so an exit report still reaches the session that started the child.
  let recipients: Session[] | undefined = [];
  if (parent || reported.parent || boxes.some((box) => outboxFiles(box).length > 0)) {
    try {
      const settings = loadSettings();
      const to = parent || reported.parent;
      const remotes =
        to && isRemoteName(to) ? settings.remotes.filter((remote) => to.startsWith(`${remote.name}/`)) : [];
      recipients = await listSessions({ kitty: false, remotes });
    } catch {
      // An unavailable discovery source must not prevent an offline mailbox report.
      recipients = undefined;
    }
  }
  // Discovery can pause long enough for another reporter to reap this run and a resumed run to exit in the same pane,
  // so the run is checked again, and the record read now names who is told. From here to the post nothing is awaited.
  let record: Saved | undefined;
  try {
    record = runRecord(name, run);
  } catch {
    return reported.handoffReceipt ? "retry" : undefined;
  }
  if (!record) return;
  const identity = `${record.agent}:${record.id}`;
  const to = parent || record.parent || "";
  // The pane is read after discovery, so a respawn while discovery ran is read as the new command it is, not reported.
  const seen = paneState(name);
  if (seen !== "gone" && "waiting" in seen) return;
  // What the child sent before it exited goes ahead of its exit report.
  let relayed = 0;
  for (const box of boxes) {
    const result = drainOutbox(box, identity, recipients, record);
    if (result.receiptPending) return "retry";
    relayed += result.posted;
  }
  if (recipients) returnRefused(boxes, recipients);
  // A pane whose session is gone has no exit left to read: a person closed it, tmux restarted, or a tmux without
  // remain-on-exit removed it (#240). Reporters close a pane only once its report is posted, or when it has nobody to
  // report to, so a pane they closed had its status reported already, and this report, under the same id, is not posted.
  const ending = seen === "gone" ? undefined : seen;
  // A run that quit on its own was closed, as a person closing it leaves it, so a server that dies later did not cut it off.
  if (ending?.status === 0 && record.server !== undefined) recordClosed(ending.pane, record.server);
  // The hook, the watcher and the spawner can each reach here; only the one that posts the exit report restarts the child.
  const firstReport = !posted(exitReportId(record));
  if (to) {
    // The message id makes the post idempotent: the hook, the watcher and the spawner can each report one exit, and the
    // first to post decides its text. A reporter that stops before posting leaves the pane, and its status, to the next.
    try {
      post(
        spawnReportSender(identity),
        to,
        exitMessage(identity, record.title, ending?.status, ending?.output),
        undefined,
        undefined,
        exitReportId(record),
      );
    } catch {
      // The pane keeps the status for a reporter that can post it.
      return;
    }
  }
  if (ending) reapEnded(ending);
  if (record.agent === "codex") clearMountPoints(gitGrant(record.cwd).metadata);
  for (const box of boxes) releaseOutbox(box);
  if (to || relayed) {
    try {
      await flush(recipients ?? []);
    } catch {
      // A parent kiln cannot reach right now can still read the message from its mailbox.
    }
  }
  if (firstReport && ending?.status !== undefined && ending.status !== 0)
    await failOver({ ...record, accountPinned: ending.accountPinned }, ending.output, to);
  // Provider conversations can be resumed independently of this pane. Exit hooks cannot
  // bind a remote interrupt/archive to its generation, so only explicit close does that.
}

/**
 * The run a pane's `pane-died` hook reports, as `exitReporter` wrote it: the start time it is bound to, empty for a run
 * named per pane, or undefined for a hook that is not a kiln exit report.
 */
export function hookRun(hook: string): string | undefined {
  const reported = hook
    .trim()
    .match(/ msg exit (.*)"$/)?.[1]
    ?.split(" ");
  if (!reported || reported.length < 3 || reported.length > 4) return undefined;
  return reported[3] ?? "";
}

/**
 * Close the dead panes of spawned runs that no reporter can claim: the run's record is gone or belongs to another run, so
 * its hook and watcher report nothing and would leave the pane open for good. A pane is first left for `reapAfterMs`
 * after it died. A state file that cannot be read stops the sweep, since it cannot tell a run with no record from one
 * whose record it failed to read. Answers how many it closed.
 */
export async function reapUnclaimed(now = Date.now()): Promise<number> {
  let reaped = 0;
  for (const dead of await deadPanes()) {
    const run = hookRun(dead.hook);
    if (run === undefined || now - dead.diedAt < reapAfterMs || runRecord(dead.name, run)) continue;
    if (reapEnded(dead)) reaped++;
  }
  return reaped;
}

/**
 * How long a dead spawn pane is left before the sweep may close it: well past the `codexThreadWaitMs` and
 * `exitReadWaitMs` a Codex or agy spawn can take to record its run, or to close the pane of one that failed to start.
 */
const reapAfterMs = 5 * 60_000;

/** Whether the kiln pane `name` holds a headless `kiln msg spawn` run, whose exit is what reports its usage limit. */
export function headlessSpawn(name: string): boolean {
  const record = spawnRecord(name);
  return record !== undefined && !record.interactive;
}

/**
 * Restart the Claude conversation `id` in the kiln pane `name` on the account `route` names. tmux replaces the old
 * process with the new one, so the conversation never runs twice, and the pane keeps its scrollback and whoever is
 * attached to it. A spawned child keeps its sandbox grant and its outbox, and its exit hook and watcher are set again
 * for the same run, so its parent still hears of its exit. Answers whether the new process is running.
 */
export async function moveClaude(
  name: string,
  id: string,
  cwd: string,
  route: Pick<Route, "name" | "env">,
  settings: Settings,
  graceMs = 5_000,
): Promise<boolean> {
  const configDir = route.env.CLAUDE_CONFIG_DIR || undefined;
  // Claude asks about a folder its config has not trusted, and the new account's config is another file.
  await trustClaudeWorkspace(cwd, claudeConfig({ ...process.env, CLAUDE_CONFIG_DIR: configDir }).json);
  const conversation = claudeConversation(id);
  const resume = { id, codeMode: conversation?.codeMode === true, title: conversation?.title };
  const record = spawnRecord(name);
  const spawned = record?.agent === "claude" && record.id === id && record.runBound ? record : undefined;
  const token = spawned ? String(spawned.startedAt) : "";
  const child = `claude:${id}`;
  // The pane's first command was given the outbox in its environment, which a replaced command does not inherit.
  const outbox = outboxPath(outboxKey(name, token));
  const command = spawned
    ? claudeGrants(settings.agents.claude, cwd, spawnGrants("claude", cwd, outbox))
    : agentCommand("claude", settings, undefined, undefined, resume.codeMode);
  const argv = interactiveClaudeCommand(command, id, resumedOnAccount, undefined, undefined, configDir, resume);
  const hook = spawned ? exitHook(exitReporter("exit", name, child, spawned.parent ?? "", token)) : undefined;
  if (!respawn(name, cwd, argv, hook, spawned ? { KILN_OUTBOX: outbox } : {})) return false;
  if (!spawned) return (await survives(name, graceMs)) === true;
  const tried = [...(spawned.tried?.split(",").filter(Boolean) ?? []), spawned.account ?? defaultAccount];
  recordSpawn({
    ...spawned,
    account: route.name,
    tried: tried.join(","),
    claudeHome: configDir ? expandHome(configDir) : claudeHome(),
    pid: await panePid(name),
    ...paneIdentity(name),
  });
  watchInBackground(name, child, spawned.parent ?? "", token);
  return true;
}

/** Give the successor a readable transcript of the source conversation as context for a fresh run. */
function handoffBrief(
  agent: Agent,
  sourceAgent: Agent,
  id: string,
  cwd: string,
  prompt?: string,
  sourceTitle?: string,
  sourceAccount?: string,
  settings?: Settings,
) {
  const configured = settings?.accounts.find(
    (account) => account.agent === sourceAgent && account.name === (sourceAccount ?? defaultAccount),
  );
  const transcript =
    sourceAgent === "claude"
      ? findClaudeTranscript(id, cwd)
      : transcriptFile({ agent: sourceAgent, id, cwd, startedAt: 0, place: { kind: "saved" } }, configured?.home)?.path;
  if (sourceAgent === "claude" && !prompt && !transcript) return undefined;
  const receipt = agent === "codex" ? `@handoff:codex-${crypto.randomUUID()}` : undefined;
  const source = sourceAgent === "claude" ? "Claude" : agentName(sourceAgent);
  const followUp =
    prompt ??
    `${source} session ${id} in ${cwd} reached its usage limit. Continue its unfinished work from the existing state.`;
  const brief = [
    followUp,
    sourceAgent === "claude"
      ? "The Claude session reached its usage limit. Continue all unfinished work from the existing state."
      : `${sourceTitle ? `"${sourceTitle}"` : `The ${source} session`} reached its usage limit. Continue all unfinished work from the existing state.`,
    !transcript &&
      ["muse", "agy", "opencode"].includes(sourceAgent) &&
      `Read the original conversation with \`kiln msg view ${sourceAgent}:${id} --json --cursor 0\`. Repeat with the returned cursor until it stops advancing.`,
    transcript &&
      `Read the full ${source} transcript in sections, including later user instructions and child reports: ${transcript}`,
    "Reconstruct the outstanding scope, including child work, current blockers, and next checks. Restore the persistent goal if the harness supports it.",
    !receipt && "State the outstanding scope and your first concrete next action, then continue the work.",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { receipt, prompt: brief };
}

/** Start the successor in its own pane with the source conversation. */
export async function moveToProvider(
  agent: Agent,
  name: string,
  id: string,
  cwd: string,
  route: Route,
  settings: Settings,
  sourceAgent: Agent = "claude",
  sourceTitle?: string,
  sourceAccount?: string,
): Promise<{ child: string; receipt?: string } | undefined> {
  if (!exists(name) || ended(name)) return undefined;
  const record = spawnRecord(name);
  const handoff = handoffBrief(agent, sourceAgent, id, cwd, record?.brief, sourceTitle, sourceAccount, settings);
  if (!handoff) return undefined;
  const launch = await startSpawn(
    {
      agent,
      dir: cwd,
      title: record?.title ?? sourceTitle ?? (sourceAgent === "claude" ? claudeConversation(id)?.title : undefined),
      prompt: handoff.prompt,
      handoffReceipt: handoff.receipt,
      replacedSessions: agent === "codex" ? `${sourceAgent}:${id}` : undefined,
      interactive: true,
    },
    settings,
    record?.parent,
    route,
  );
  if (record?.parent) {
    try {
      post(
        spawnReportSender(`${sourceAgent}:${id}`),
        record.parent,
        `Child ${sourceAgent}:${id} reached its usage limit. ${agentName(agent)} handoff started as ${launch.child}. Continuation unconfirmed.${agent === "codex" ? ` ${handoffReceiptNotice(launch.receipt)}` : ""}`,
      );
      await flush([]);
    } catch {
      // A report that could not be delivered does not undo the handoff.
    }
  }
  return launch;
}

export function handoffReceiptNotice(receipt?: string): string {
  return receipt
    ? `Check the first acknowledgment for this handoff with kiln msg handoff ${receipt}`
    : "Kiln could not register a handoff receipt.";
}

/** When the Claude conversation `id` was refused on its usage limit, if nothing has been said to it since. */
export const claudeRefusedAt = (id: string): number | undefined => claudeConversation(id)?.refusedAt;

/** What a Claude conversation resumed on another account is told; it already holds its own history. */
export const resumedOnAccount =
  "Your previous run stopped because its account reached its usage limit. Continue the task where you left off.";

/**
 * The Claude config home for a spawn record made before the home was recorded, mirroring
 * {@link spawnAgent}'s config dir: a named account's home, the default `~/.claude` when named
 * accounts exist, and for an unnamed run the `CLAUDE_CONFIG_DIR` kiln itself was started with,
 * whether or not named accounts exist. An unnamed run is the route {@link routeNew} leaves
 * unnamed when its quota read fails, and {@link spawnAgent} runs it in that config dir. Undefined
 * when the run named an account that is no longer in settings: that account is unknown, and no
 * other home's login may be marked for it. New records carry `claudeHome`, which outranks this.
 */
export function claudeRunHome(account: string | undefined, accounts: readonly Account[]): string | undefined {
  const named = accounts.filter((candidate) => candidate.agent === "claude");
  if (account && account !== defaultAccount) {
    const found = named.find((candidate) => candidate.name === account);
    return found ? expandHome(found.home) : undefined;
  }
  if (account === defaultAccount && named.length) return claudeHome();
  return process.env.CLAUDE_CONFIG_DIR ? expandHome(process.env.CLAUDE_CONFIG_DIR) : claudeHome();
}

/** What a restarted child is told. */
function handoffPrompt(record: Saved, output: string | undefined, resumed: boolean): string {
  if (resumed) return resumedOnAccount;
  const last = output?.trim();
  return [
    record.brief,
    `A previous run of this task stopped because its ${record.agent} account${record.account ? ` ${record.account}` : ""} reached its usage limit. Continue from where it stopped, without redoing finished work.`,
    last ? `Its last output:\n\n${last}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Restart a stopped child on the next usable account and tell its parent which way it went: `stopped` says why
 * it stopped, `promptFor` what the restarted child is told once it is known whether its conversation resumes,
 * and `notRestarted` why a failed restart was not one. Claude resumes the same conversation, since its accounts
 * share one transcript store; the other agents start fresh.
 */
async function restartOnNextAccount(
  record: Saved & { accountPinned?: boolean },
  settings: Settings,
  to: string,
  stopped: string,
  promptFor: (resumed: boolean) => string,
  notRestarted: (error: unknown) => string,
  now?: number,
): Promise<void> {
  const identity = `${record.agent}:${record.id}`;
  const tried = [...(record.tried?.split(",").filter(Boolean) ?? []), record.account ?? defaultAccount];
  let report: string;
  try {
    if (record.accountPinned)
      throw new Error(`this run is pinned to ${record.agent} account ${record.account ?? defaultAccount}`);
    const options = { skip: tried, now: now ?? Date.now(), cwd: record.cwd };
    const next = await routeAfterLimit(record.agent, settings, options);
    const restart = async ({ agent, route }: Selection) => {
      const switched = agent !== record.agent;
      const conversation =
        agent === "claude"
          ? claudeConversation(record.id)
          : agent === "pi" && record.agent === "pi"
            ? { codeMode: false, title: record.title }
            : undefined;
      const resume = conversation
        ? { id: record.id, codeMode: conversation.codeMode, title: conversation.title }
        : undefined;
      const prompt = promptFor(resume !== undefined);
      const handoff = switched
        ? handoffBrief(agent, record.agent, record.id, record.cwd, prompt, record.title, record.account, settings)
        : undefined;
      const receipt = handoff?.receipt ?? record.handoffReceipt;
      const launch = await startSpawn(
        {
          agent,
          dir: record.cwd,
          title: record.title,
          prompt: handoff?.prompt ?? prompt,
          handoffReceipt: receipt,
          replacedSessions:
            agent === "codex"
              ? [
                  ...new Set([
                    ...(record.replacedSessions?.split(",") ?? []),
                    identity,
                    ...(record.agent === "codex" && record.pid ? [`codex:${record.pid}:${record.startedAt}`] : []),
                  ]),
                ].join(",")
              : undefined,
          tried: switched ? undefined : tried,
          resume,
          // A child a person may be watching comes back the way it was started.
          interactive: record.interactive,
        },
        settings,
        to || undefined,
        route,
      );
      const account = `${agentName(agent)} account ${route.name ?? defaultAccount}`;
      return receipt
        ? `${stopped} Handoff started on ${account} as ${launch.child}. This run's progress is unconfirmed. ${handoffReceiptNotice(launch.receipt)}`
        : `${stopped} Restarted on ${account} as ${launch.child}: ${
            resume
              ? "the same conversation resumed, since Claude accounts share their transcripts"
              : "a fresh run given the original brief and the child's last output, since this agent keeps conversations per account"
          }.`;
    };
    report =
      next.agent === record.agent ? await restart(next) : await withProviderFallback(next, settings, options, restart);
  } catch (error) {
    report = `${stopped} It was not restarted: ${notRestarted(error)}`;
  }
  if (!to) return;
  try {
    post(spawnReportSender(identity), to, report, undefined, undefined, `failover:${exitReportId(record)}`);
    await flush([]);
  } catch {
    // The report stays in the mailbox for the parent to read.
  }
}

async function failOver(
  record: Saved & { accountPinned?: boolean },
  output: string | undefined,
  to: string,
): Promise<void> {
  // Only a spawn with its brief can be restarted; a record without one is reported, not replaced.
  if (record.brief === undefined) return;
  const settings = loadSettings();
  // A Claude login is ended only when the CLI itself says so for the home the run used: pane text mentions
  // authentication for many other reasons. Mark it first, so routing stops calling it usable (even when it has
  // no quota windows), then restart on a usable account or say how to sign in again. An account no longer in
  // settings is unknown: its home cannot be resolved, so nothing is asked or marked for it.
  if (record.agent === "claude") {
    const home = record.claudeHome ?? claudeRunHome(record.account, settings.accounts);
    // The ask can take up to 30 s, so the token is snapshotted first: a login completed while it
    // ran writes a different token, and that fresh login is not the failure the ask answered for.
    const snapshot = home === undefined ? undefined : (claudeTokenHash(home) ?? null);
    if (
      home !== undefined &&
      (await askClaude(home)) === false &&
      recordClaudeLoginFailure(home, undefined, snapshot)
    ) {
      forgetReads();
      const account = record.account ?? defaultAccount;
      await restartOnNextAccount(
        record,
        settings,
        to,
        `Child ${record.agent}:${record.id} stopped because its claude account ${account} login has ended.`,
        (resumed) =>
          resumed
            ? "Your previous run stopped because its account login had ended. Continue the task where you left off."
            : [
                record.brief,
                `A previous run of this task stopped because its claude account${record.account ? ` ${record.account}` : ""} login had ended. Continue from where it stopped, without redoing finished work.`,
              ]
                .filter(Boolean)
                .join("\n\n"),
        (error) =>
          `claude account ${account} is signed out; ${signIn({ agent: "claude", name: record.account })} (${error instanceof Error ? error.message : String(error)})`,
      );
      return;
    }
  }
  forgetReads();
  const now = Date.now();
  const quota = await readQuota(now, settings.accounts, settings.agents.agy).catch(() => []);
  const hit = detectLimit(record, now, quota, output, settings.accounts);
  if (!hit) return;
  if (hit.observedAt !== undefined) hit.observedAt = Math.trunc(hit.observedAt);
  const claimId = record.agent === "claude" ? record.id : `${record.agent}-${record.id}`;
  if (record.interactive && hit.observedAt !== undefined && claimedLiveFailover(claimId, hit.observedAt)) return;
  // A limit that refuses one model leaves the rest of the account working, so only a whole-account limit spends it.
  if (hit.resetsAt !== undefined && spendsAccount(hit.limit)) {
    const window = hit.quotaWindow ?? hit.limit?.window;
    recordSpent(
      record.agent,
      record.account,
      hit.resetsAt,
      undefined,
      window && hit.observedAt !== undefined ? { observedAt: hit.observedAt, window } : undefined,
    );
  }
  const reset = hit.resetsAt === undefined ? "" : `, which resets ${new Date(hit.resetsAt).toISOString()}`;
  await restartOnNextAccount(
    record,
    settings,
    to,
    `Child ${record.agent}:${record.id} stopped on the ${hit.limit?.label ?? "usage limit"} of its ${record.agent} account${record.account ? ` ${record.account}` : ""}${reset}.`,
    (resumed) => handoffPrompt(record, output, resumed),
    (error) => (error instanceof Error ? error.message : String(error)),
    now,
  );
}
