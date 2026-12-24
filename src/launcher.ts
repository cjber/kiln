import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { accountAgents, defaultAccount, pinFor } from "./accounts";
import { claudeTranscript, findClaudeTranscript } from "./claude-inbox";
import { archiveCodexThread, CodexArchiveUnconfirmed } from "./codex";
import { focus } from "./kitty";
import { afterMuseWord } from "./muse";
import { archiveOpencodeSession, newOpencodeSessionId } from "./opencode";
import { piExtensionPath } from "./pi-status";
import {
  balancedDirectory,
  preferredRemote,
  type Remote,
  remoteCommand,
  remoteDirectory,
  remoteDirectoryFor,
  runRemote,
} from "./remotes";
import { checkoutAt, cleanCheckout, isDirectory } from "./room";
import {
  type AgentChoice,
  autoChain,
  isAgentChoice,
  ProviderStartFailed,
  type Route,
  routed,
  routeForStart,
  routeNew,
  withProviderFallback,
} from "./routing";
import { forget, restoreRow, savedRow } from "./saved-sessions";
import { localComputerName, sessionTitle } from "./session-list";
import { type Agent, agentName, listSessions, processStartTicks, type Session } from "./sessions";
import { loadSettings, type Settings } from "./settings";
import { closedHook, headlessSpawn, resumeOnAnyAccount } from "./spawn";
import { awaitStart, endedPane, exists, kill, reapEnded, respawn, start, survives, tmuxFailure } from "./tmux";
import { readTranscript } from "./transcript";
import { tilde } from "./tui";
import { recordDirectory } from "./zoxide";

/** Daemon conversations are archived on close; the other providers keep theirs without being asked. */
function archiveConversation(session: Session, id: string, terminalClosed = false): Promise<void> {
  return session.agent === "opencode" ? archiveOpencodeSession(id) : archiveCodexThread(id, terminalClosed);
}

/** How long a close waits for a session's process to exit after its terminal closed. */
const exitWaitMs = 5_000;

/** Whether `pid` is still running; a zombie has exited and released its locks, though its parent has not reaped it. */
function processRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
}

/**
 * Archive a session whose terminal has just closed. Its process holds the thread's writer lock until it exits, and the
 * provider refuses the archive while it does, so the archive waits for that process to be gone.
 */
export async function archiveClosed(
  session: Session,
  id: string,
  waitMs = exitWaitMs,
  running: (pid: number) => boolean = processRunning,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (session.pid !== undefined && running(session.pid) && Date.now() < deadline) await sleep(50);
  await archiveConversation(session, id, true);
}

/** What the view does next: hand the terminal to a tmux session, or only say something. */
export type Outcome =
  { kind: "attach"; name: string; notice?: string } | { kind: "notice"; text: string } | { kind: "done" };

const notice = (text: string): Outcome => ({ kind: "notice", text });

/** A phone matches a start response to its row by terminal, within the wire format's tmux name syntax. */
export function remoteTerminal(remote: Remote, terminal: string): string {
  return `remote-${createHash("sha256").update(`${remote.name}\0${terminal}`).digest("hex").slice(0, 32)}`;
}

function attachRemote(remote: Remote, args: string[], reference: string, title: string): Outcome {
  const name = remoteTerminal(remote, reference);
  if (
    !exists(name) &&
    !start(name, homedir(), remoteCommand(remote, ["attach", ...args], true), title) &&
    !exists(name)
  )
    return notice(`could not open a terminal for ${remote.name}: ${tmuxFailure()}`);
  return { kind: "attach", name };
}

function returnedTerminal(output: string): string {
  const value: unknown = JSON.parse(output);
  if (
    typeof value !== "object" ||
    value === null ||
    !("terminal" in value) ||
    typeof value.terminal !== "string" ||
    !/^[a-z]+-[A-Za-z0-9-]{1,64}$/.test(value.terminal)
  )
    throw new Error("remote kiln returned no terminal name");
  return value.terminal;
}

/**
 * Why a `kiln start` answered that it started nothing, or undefined when it started a terminal. `checkout` says it
 * stopped at the branch and commit asked for, before it launched anything.
 */
function startRefused(output: string): { reason: string; checkout: boolean } | undefined {
  const value: unknown = JSON.parse(output);
  if (typeof value !== "object" || value === null || !("refused" in value)) return undefined;
  return {
    reason: typeof value.refused === "string" ? value.refused : "not started",
    checkout: "checkout" in value && value.checkout === true,
  };
}

/** Give a session with no terminal one of kiln's, reusing the pane from an earlier open. */
function attachNative(session: Session, id: string, attach: string[]): Outcome {
  const name = `${session.agent}-bg-${id.slice(0, 16)}`;
  if (!exists(name)) {
    if (!attach[0] || !Bun.which(attach[0])) return notice(`${agentName(session.agent)} is not on PATH`);
    if (!isDirectory(session.cwd)) return notice(`${tilde(session.cwd)} is not a directory`);
    if (!start(name, session.cwd, attach, sessionTitle(session)))
      return notice(`could not attach to ${agentName(session.agent)}`);
  }
  return { kind: "attach", name };
}

export async function openSession(session: Session, settings: Settings): Promise<Outcome> {
  if (session.remote) {
    const { device, name, terminal } = session.remote;
    return attachRemote(device, [name], terminal ?? name, sessionTitle(session));
  }
  // A muse exec run's pane only streams its output and takes no input, so opening it resumes the conversation
  // interactively instead, in a pane of its own that a second open reuses, whatever terminal the run was found
  // in. The pane is kept, so a resume Muse refuses at once (for instance while the exec run is still writing)
  // leaves its refusal on screen.
  if (session.agent === "muse" && session.museExec) {
    if (!session.id) return notice("this session has no conversation to resume");
    return launch(session.agent, session.cwd, settings, sessionTitle(session), session.id, undefined, true);
  }
  const place = session.place;
  switch (place.kind) {
    case "kiln":
      return { kind: "attach", name: place.name };
    case "kitty":
      return focus(place.socket, place.windowId) ? { kind: "done" } : notice("kitty could not focus this session");
    case "job":
    case "thread":
      return attachNative(session, place.id, place.attach);
    case "saved": {
      if (!session.id) return notice("this session has no conversation to resume");
      // The row stays until the resumed conversation is seen running, so a resume that fails can be tried again.
      let route: Awaited<ReturnType<typeof resumeRoute>>;
      try {
        route = await resumeRoute(session.agent, session.cwd, settings, session.account);
      } catch (error) {
        return notice(error instanceof Error ? error.message : "could not choose an account");
      }
      return launch(session.agent, session.cwd, settings, sessionTitle(session), session.id, undefined, false, route);
    }
    case "elsewhere":
      return notice(`Open this session in its terminal · ${place.source ?? session.id ?? "unknown"}`);
    case "remote":
      return notice("no remote device for this session");
    case "cloud": {
      const what = place.nebula ? "Nebula run" : "Claude cloud session";
      if (!place.url) return notice(`this ${what} has no verified link`);
      if (!Bun.which("xdg-open")) return notice(`opening a ${what} needs xdg-open on PATH`);
      const child = Bun.spawn(["xdg-open", place.url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      return (await child.exited) === 0 ? { kind: "done" } : notice(`could not open this ${what} in the browser`);
    }
  }
}

/** Codex Remote Control is a daemon feature; a failure to start it is reported but does not block the session. */
async function startCodexRemoteControl(): Promise<string | undefined> {
  const child = Bun.spawn(["codex", "remote-control", "start"], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 5000);
  try {
    const [problem, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    return code ? problem.trim() || "Codex Remote Control did not start" : undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The first prompt as the agent's own argument. `--` keeps a prompt that starts with a dash from reading as an option.
 * Claude still runs a subcommand named by a lone word after `--`, so a one-word prompt gets a trailing newline, which
 * no subcommand name has and the prompt box ignores.
 */
export function promptArguments(agent: Agent, prompt: string | undefined): string[] {
  if (!prompt) return [];
  switch (agent) {
    case "claude":
      return ["--", /\s/.test(prompt) ? prompt : `${prompt}\n`];
    case "codex":
    case "pi":
    case "muse":
      return ["--", prompt];
    case "opencode":
      return [`--prompt=${prompt}`];
    case "agy":
      return [`--prompt-interactive=${prompt}`];
    case "nebula":
      return [];
  }
}

/**
 * The configured Claude command for a run in or out of Code Mode. Claude refuses to resume a Code Mode conversation with
 * Remote Control on, so `codeMode` leaves it off, configured or not.
 */
export function claudeCommand(command: readonly string[], codeMode: boolean): string[] {
  return codeMode ? command.filter((word) => word !== "--remote-control") : [...command];
}

/**
 * The agent's configured command; `resume` continues a provider conversation instead of starting one, and `codeMode`
 * runs Claude as {@link claudeCommand} does.
 */
export function agentCommand(
  agent: Agent,
  settings: Settings,
  resume?: string,
  prompt?: string,
  codeMode = false,
): string[] {
  const command = settings.agents[agent];
  const first = promptArguments(agent, prompt);
  switch (agent) {
    case "claude":
      return [
        ...claudeCommand(command, codeMode),
        ...(!codeMode && settings.remoteControl && !command.includes("--remote-control") ? ["--remote-control"] : []),
        ...(resume ? ["--resume", resume] : []),
        ...first,
      ];
    case "codex": {
      if (!resume) return [...command, ...first];
      // `resume <id>` directly follows codex, after any wrapper: discovery reads a resumed thread's identity from there.
      const at = command.findIndex((word) => basename(word) === "codex") + 1 || 1;
      return [...command.slice(0, at), "resume", resume, ...command.slice(at), ...first];
    }
    // The id kiln chooses is what discovery reads back from argv; OpenCode creates it on the first prompt.
    case "opencode":
      return [...command, "--session", resume ?? newOpencodeSessionId(), ...first];
    case "pi":
      return [...command, "-e", piExtensionPath(), ...(resume ? ["--session", resume] : []), ...first];
    case "muse": {
      if (!resume) return [...command, ...first];
      // `resume <id>` directly follows the muse word, after any wrapper: root options before it would start a new run.
      // Muse's resume takes no prompt at all; `resumeStopped` refuses one rather than dropping it here.
      const at = afterMuseWord(command);
      return [...command.slice(0, at), "resume", resume, ...command.slice(at)];
    }
    case "agy":
      return [...command, ...(resume ? ["--conversation", resume] : []), ...first];
    case "nebula":
      throw new Error("kiln lists Nebula runs and cannot start one");
  }
}

/** kiln's tmux name for a session: a resumed conversation always gets the same one. */
function sessionName(agent: Agent, resume?: string): string {
  return `${agent}-${resume ? createHash("sha256").update(resume).digest("hex").slice(0, 16) : crypto.randomUUID()}`;
}

/** Start an agent in a session on kiln's tmux server. A resumed conversation has one session, named after it, that a second open reuses. */
async function launch(
  agent: Agent,
  cwd: string,
  settings: Settings,
  title: string,
  resume?: string,
  prompt?: string,
  keep = false,
  route: Pick<Route, "env" | "unset"> = { env: {} },
  { accountPinned, fallback }: { accountPinned?: boolean; fallback?: boolean } = {},
): Promise<Outcome> {
  const name = sessionName(agent, resume);
  if (resume && exists(name)) {
    const left = endedPane(name);
    // A kept pane whose agent exited holds only its exit status, and attaching to it would show a dead screen. Only the
    // pane read is closed, so one another resume started meanwhile is attached to.
    if (!left || (!reapEnded(left) && exists(name))) return { kind: "attach", name };
  }
  if (!isDirectory(cwd)) return notice(`${tilde(cwd)} is not a directory`);
  let attempted = false;
  try {
    const command = settings.agents[agent];
    if (!command[0] || !Bun.which(command[0])) throw new Error(`${command[0] ?? agentName(agent)} is not on PATH`);
    const remoteProblem = agent === "codex" && settings.remoteControl ? await startCodexRemoteControl() : undefined;
    const codeMode = agent === "claude" && resume !== undefined && claudeCodeMode(cwd, resume);
    // A resumed Claude session keeps the account it last ran on when that account can start a run.
    const env = {
      ...route.env,
      ...(codeMode ? { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } : {}),
      ...(agent === "claude" && resume ? resumeOnAnyAccount : {}),
    };
    const argv = routed(agentCommand(agent, settings, resume, prompt, codeMode), route);
    // A tmux setup command can fail after its new-session command has already launched the provider.
    attempted = true;
    if (!start(name, cwd, argv, title, keep, undefined, env, closedHook(), { accountPinned }))
      throw new Error(`could not start ${agentName(agent)}: ${tmuxFailure()}`);
    if (settings.zoxide) recordDirectory(cwd);
    return { kind: "attach", name, notice: remoteProblem };
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Could not start session";
    if (fallback && !attempted) throw new ProviderStartFailed(reason);
    return notice(reason);
  }
}

/** Whether Claude recorded the conversation as started in Code Mode, which it resumes only with Code Mode on. */
function claudeCodeMode(cwd: string, id: string): boolean {
  const path = claudeTranscript(cwd, id);
  return path !== undefined && readTranscript(path).codeMode === true;
}

/** Whether kiln's discovery lists the conversation running in the tmux session `name`, which is what makes it resumed. */
async function runsIn(session: Session, name: string): Promise<boolean> {
  try {
    return (await listSessions({ kitty: false })).some(
      (found) =>
        found.agent === session.agent &&
        found.id === session.id &&
        found.place.kind === "kiln" &&
        found.place.name === name,
    );
  } catch {
    // A stale listing says nothing either way; the next poll asks again.
    return false;
  }
}

/** How a resume tells that its agent started: `started` defaults to discovery listing it in its pane. */
export type StartWatch = {
  started?: (name: string) => Promise<boolean>;
  timeoutMs?: number;
  pollMs?: number;
};

export function isStopped(session: Session): boolean {
  return session.place.kind === "saved" || (session.remote !== undefined && session.lifecycle === "stopped");
}

/**
 * Resume a `stopped` session without attaching, as `Enter` would, with an optional first prompt. It counts as resumed
 * once discovery lists the conversation running in its pane; the pane is kept until then, so an agent that quits first,
 * however late, is caught with its exit status. One that quits is started once more, since agents started at the
 * same moment can race over their shared login and config, and then reported with what it printed. `timeoutMs` only
 * bounds a launch that hangs. A failed resume leaves the session stopped, even if a refresh saw it run for a moment.
 */
export async function resumeStopped(
  session: Session,
  settings: Settings,
  prompt?: string,
  { started = (name) => runsIn(session, name), timeoutMs = 120_000, pollMs = 1_000 }: StartWatch = {},
): Promise<{ name: string } | { problem: string }> {
  if (session.remote && isStopped(session)) {
    const { device, name } = session.remote;
    try {
      const output = await runRemote(
        device,
        ["resume", "--json", ...(prompt === undefined ? [] : [`--prompt=${prompt}`]), "--", name],
        { timeout: 250_000 },
      );
      return { name: remoteTerminal(device, returnedTerminal(output)) };
    } catch (error) {
      return { problem: error instanceof Error ? error.message : String(error) };
    }
  }
  if (session.place.kind !== "saved" || !session.id) return { problem: "this session is not stopped" };
  // Muse's resume command takes no prompt; sending it afterwards reaches the session instead.
  if (session.agent === "muse" && prompt)
    return { problem: "Muse cannot take a prompt on resume; resume it, then send the prompt with kiln msg send" };
  const name = sessionName(session.agent, session.id);
  if (exists(name) && !endedPane(name)) return { name };
  // Claude would exit at once with no reason given; there is no conversation to carry on.
  if (session.agent === "claude" && !findClaudeTranscript(session.id, session.cwd))
    return { problem: `Claude has no conversation ${session.id} to resume` };
  const row = savedRow(session);
  const failed = (problem: string) => {
    if (row) restoreRow(row);
    return { problem };
  };
  let problem = "";
  let route: Awaited<ReturnType<typeof resumeRoute>>;
  try {
    route = await resumeRoute(session.agent, session.cwd, settings, session.account);
  } catch (error) {
    return failed(error instanceof Error ? error.message : "could not choose an account");
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const outcome = await launch(
      session.agent,
      session.cwd,
      settings,
      sessionTitle(session),
      session.id,
      prompt,
      true,
      route,
    );
    if (outcome.kind !== "attach") return failed(outcome.kind === "notice" ? outcome.text : "not started");
    const result = await awaitStart(name, () => started(name), timeoutMs, pollMs);
    if (result === true) {
      // A session cut off in this boot was listed by the dead spawn pane nothing reaped; the conversation runs here now.
      const left = row?.pane === undefined || row.pane === name ? undefined : endedPane(row.pane);
      if (left) reapEnded(left);
      return { name };
    }
    if ("hung" in result)
      return failed(`${agentName(session.agent)} did not start${result.hung ? `: ${result.hung}` : ""}`);
    problem = `${agentName(session.agent)} exited with status ${result.status}${result.output ? `: ${result.output}` : ""}`;
  }
  return failed(problem);
}

/** Reconnect a Codex pane whose daemon status is unavailable, reusing its thread id and tmux session. */
export async function reconnectCodex(
  session: Session,
  _settings: Settings,
  graceMs = 5_000,
): Promise<{ name: string } | { problem: string }> {
  if (session.agent !== "codex" || !session.id) return { problem: "only a Codex thread can be reconnected" };
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(session.id))
    return { problem: "the Codex session has no authoritative thread id" };
  if (session.activity !== undefined) return { problem: "the Codex status is available; reconnect is refused" };
  if (session.place.kind !== "kiln") return { problem: "the Codex thread has no live Kiln pane" };
  const command = codexReconnectCommand(_settings, session.id);
  if (!respawn(session.place.name, session.cwd, command)) return { problem: "could not restart the Codex pane" };
  const result = await survives(session.place.name, graceMs);
  if (result !== true)
    return { problem: `Codex exited with status ${result.status}${result.output ? `: ${result.output}` : ""}` };
  return { name: session.place.name };
}

/** Exact provider argv used by reconnect, kept separate so callers and tests can verify thread preservation. */
export function codexReconnectCommand(settings: Settings, threadId: string): string[] {
  return [...agentCommand("codex", settings, threadId), "--remote", "unix://"];
}

/**
 * The account a conversation is resumed on. A pinned directory keeps its account. Claude's accounts share one
 * transcript store, so a conversation stays on the account it last ran on when `routeNew` accepts it, and takes the
 * account with the most headroom when that one is at its limit, signed out, disabled or no longer configured, or when
 * none is recorded, else kiln's own. Another agent's conversation lives in the account home it began in, so that
 * account is asked for when it is configured.
 */
async function resumeRoute(
  agent: Agent,
  cwd: string,
  settings: Settings,
  account?: string,
): Promise<Pick<Route, "env" | "unset">> {
  if (agent === "claude") {
    const pinned = pinFor(settings, agent, cwd);
    if (!pinned && account !== undefined) {
      try {
        return await routeNew(agent, settings, { cwd, requested: account });
      } catch {
        // The recorded account cannot start a run; take the one with the most headroom, else kiln's own.
      }
    }
    try {
      return await routeNew(agent, settings, { cwd });
    } catch (error) {
      // A pinned directory's sessions run on its account or not at all.
      if (pinned) throw error;
      return { env: {} };
    }
  }
  const own = settings.accounts.filter((candidate) => candidate.agent === agent);
  if (!own.length) return { env: {} };
  return routeNew(agent, settings, { cwd, requested: account ?? defaultAccount });
}

/** Start a new conversation on the account selected for this directory, or on the computer named. */
export async function createSession(
  agent: AgentChoice,
  cwd: string,
  settings: Settings,
  computer?: string,
): Promise<Outcome> {
  return startSession(agent, cwd, settings, { computer });
}

/**
 * A session a phone asked for, with its first prompt. It always has the provider's remote control on, since the
 * phone follows it there rather than showing a transcript of its own.
 */
export async function startFromPhone(
  agent: AgentChoice,
  cwd: string,
  prompt: string,
  settings: Settings,
  account?: string,
  computer?: string,
): Promise<Outcome> {
  return startSession(agent, cwd, settings, { prompt, account, phone: true, computer });
}

type RemoteStart = {
  remote: Remote;
  cwd: string;
  checkout?: { branch: string; head: string };
  explicit: boolean;
};

/** Start on a remote computer. Explicit starts never fall back here; a balanced refusal returns undefined to start here. */
async function startRemote(
  agent: AgentChoice,
  target: RemoteStart,
  { from, prompt, account, phone }: { from: string; prompt?: string; account?: string; phone?: boolean },
): Promise<Outcome | undefined> {
  const { remote, checkout, explicit } = target;
  const args = (branch?: { branch: string; head: string }) => [
    "start",
    agent,
    `--dir=${target.cwd}`,
    "--json",
    ...(account === undefined ? [] : [`--account=${account}`]),
    ...(prompt === undefined ? [] : [`--prompt=${prompt}`]),
    ...(phone ? ["--phone"] : []),
    ...(branch ? [`--branch=${branch.branch}`, `--at=${branch.head}`] : []),
  ];
  try {
    let output = await runRemote(remote, args(checkout), { timeout: 120_000 });
    let refused = startRefused(output);
    if (refused && checkout && !explicit) return undefined;
    // Only a refused checkout shows that nothing launched there; after any other answer a second start could double it.
    if (refused?.checkout) {
      output = await runRemote(remote, args(), { timeout: 120_000 });
      refused = startRefused(output);
    }
    if (refused) return notice(`${remote.name}: ${refused.reason}`);
    const terminal = returnedTerminal(output);
    return phone
      ? { kind: "attach", name: remoteTerminal(remote, terminal) }
      : attachRemote(remote, ["--pane", terminal], terminal, `${terminal.split("-")[0]} · ${from}`);
  } catch (error) {
    return notice(error instanceof Error ? error.message : String(error));
  }
}

export async function startSession(
  agent: AgentChoice,
  cwd: string,
  settings: Settings,
  { prompt, account, phone, computer }: { prompt?: string; account?: string; phone?: boolean; computer?: string } = {},
  local = false,
): Promise<Outcome> {
  try {
    let target: RemoteStart | undefined;
    let here = local;
    if (computer !== undefined) {
      if (computer === localComputerName()) here = true;
      else {
        const remote = settings.remotes.find((candidate) => candidate.name === computer);
        if (!remote) return notice(`unknown computer ${computer}`);
        const mapped = remoteDirectoryFor(remote, cwd);
        if (mapped !== undefined) target = { remote, cwd: mapped, explicit: true };
        else if (remote.balance) {
          const path = resolve(cwd);
          target = { remote, cwd: path, checkout: cleanCheckout(path), explicit: true };
        } else return notice(`${remote.name} has no copy of ${cwd}`);
      }
    }
    if (!target && !here) {
      const routed = remoteDirectory(settings, cwd);
      if (routed) target = { remote: routed.remote, cwd: routed.cwd, explicit: false };
      else {
        // A pin names an account on this computer, which the device may not have.
        const pinned = (agent === "auto" ? accountAgents : [agent]).some((choice) => pinFor(settings, choice, cwd));
        if (!pinned && account === undefined) {
          const path = resolve(cwd);
          const preferred = await preferredRemote(settings, path);
          if (preferred) target = { remote: preferred, cwd: path, checkout: cleanCheckout(path), explicit: true };
          else {
            const balanced = await balancedDirectory(settings, cwd);
            if (balanced)
              target = { remote: balanced.remote, cwd: balanced.cwd, checkout: balanced.checkout, explicit: false };
          }
        }
      }
    }
    if (target) {
      const outcome = await startRemote(agent, target, { from: cwd, prompt, account, phone });
      if (outcome) return outcome;
    }
    const fallbacks = agent === "auto" ? autoChain : undefined;
    const options = { cwd, requested: account, ...(fallbacks ? { fallbacks } : {}) };
    const next = await routeForStart(agent, settings, options);
    const startSelected = (selected: typeof next) =>
      launch(
        selected.agent,
        cwd,
        phone ? { ...settings, remoteControl: true } : settings,
        `${selected.agent} · ${cwd}`,
        undefined,
        prompt,
        false,
        selected.route,
        {
          accountPinned: account !== undefined,
          fallback: agent === "auto" || selected.agent !== agent,
        },
      );
    return next.agent === agent
      ? await startSelected(next)
      : await withProviderFallback(next, settings, options, startSelected);
  } catch (error) {
    return notice(error instanceof Error ? error.message : "Could not choose an account");
  }
}

/** Machine entry point for a fresh interactive terminal. The caller has already resolved placement. */
export async function runStartCli(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      dir: { type: "string" },
      prompt: { type: "string" },
      account: { type: "string" },
      phone: { type: "boolean" },
      branch: { type: "string" },
      at: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const agent = positionals[0] as AgentChoice | undefined;
  if (
    positionals.length !== 1 ||
    !agent ||
    !isAgentChoice(agent) ||
    !values.dir ||
    !isAbsolute(values.dir) ||
    !values.json ||
    (values.branch === undefined) !== (values.at === undefined)
  )
    throw new Error(
      "usage: kiln start <agent> --dir PATH [--prompt TEXT] [--account NAME] [--phone] [--branch NAME --at COMMIT] --json",
    );
  const { dir, branch, at } = values;
  const balanced = branch !== undefined && at !== undefined;
  if (balanced && !checkoutAt(dir, branch, at)) {
    console.log(JSON.stringify({ refused: `${dir} cannot be brought to ${branch} at ${at}`, checkout: true }));
    return 0;
  }
  const outcome = await startSession(agent, dir, loadSettings(), values, true);
  if (outcome.kind !== "attach") {
    const reason = outcome.kind === "notice" ? outcome.text : "not started";
    if (!balanced) throw new Error(reason);
    console.log(JSON.stringify({ refused: reason }));
    return 0;
  }
  console.log(JSON.stringify({ terminal: outcome.name }));
  return 0;
}

export type SessionAction = { verb: "close" | "archive" | "delete" | "forget" } | { reason: string };

export function sessionAction(session: Session): SessionAction {
  const place = session.place;
  switch (place.kind) {
    case "kiln":
      return { verb: "close" };
    case "thread":
      return { verb: "archive" };
    case "job":
      // `claude rm` removes the job and its worktree, and refuses while that worktree has unpushed work.
      return session.lifecycle || place.stop
        ? { verb: "delete" }
        : { reason: "Close this session in its native terminal" };
    case "saved":
      // Only kiln's row goes; the provider keeps the conversation.
      return { verb: "forget" };
    case "kitty":
    case "elsewhere":
      return { reason: "Close this session in its native terminal" };
    case "remote":
      return { verb: isStopped(session) ? "forget" : "close" };
    case "cloud":
      return {
        reason: place.nebula
          ? "Nebula runs are read-only here; stop one in its thread"
          : "cloud tasks are read-only and cannot be closed here",
      };
  }
}

export async function closeSession(session: Session): Promise<true | string> {
  const action = sessionAction(session);
  if ("reason" in action) return action.reason;
  const place = session.place;
  try {
    if (session.remote) {
      await runRemote(session.remote.device, ["close", session.remote.name]);
      return true;
    }
    switch (place.kind) {
      case "kiln": {
        // A headless Codex child is resumed by id with `codex exec resume`, which refuses an archived thread.
        const resumable = session.agent === "codex" && (session.codexExec === true || headlessSpawn(place.name));
        if (!kill(place.name)) throw new Error("tmux could not close this session");
        if ((session.agent === "codex" || session.agent === "opencode") && session.id && !resumable) {
          try {
            await archiveClosed(session, session.id);
          } catch (error) {
            if (error instanceof CodexArchiveUnconfirmed) return `the session stopped; ${error.message}`;
            throw new Error(
              `the session stopped; only archiving failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        break;
      }
      case "thread":
        await archiveConversation(session, place.id);
        break;
      case "job":
        if (!session.lifecycle && place.stop) {
          const child = Bun.spawn(place.stop, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
          if (await child.exited) throw new Error("provider could not stop this session");
        }
        {
          const child = Bun.spawn(["claude", "rm", place.id], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
          const [output, problem, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          if (code) throw new Error((problem || output).trim().split("\n")[0] || "claude rm failed");
        }
        break;
      case "saved":
        break;
      case "kitty":
      case "elsewhere":
      case "cloud":
      case "remote":
        return "this session is not managed by kiln";
      default:
        return place satisfies never;
    }
    // A private OpenCode run can keep holding the archived conversation outside the shared service.
    if (
      session.agent === "opencode" &&
      (place.kind === "thread" || (place.kind === "kiln" && session.id)) &&
      session.pid !== undefined &&
      processRunning(session.pid) &&
      (session.processStart === undefined || session.processStart === processStartTicks(session.pid))
    ) {
      return `OpenCode process ${session.pid} is still running after the archive request`;
    }
    // A session closed on purpose is not one for a restart to bring back.
    forget(session);
    return true;
  } catch (error) {
    if (error instanceof CodexArchiveUnconfirmed) return error.message;
    return `could not ${action.verb} ${agentName(session.agent)}: ${error instanceof Error ? error.message : String(error)}`;
  }
}
