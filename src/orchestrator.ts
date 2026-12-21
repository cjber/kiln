import { homedir } from "node:os";
import { conversationReader, type Item, type Page } from "./conversation";
import { type Outcome, openSession, startSession } from "./launcher";
import { pending, post } from "./mailbox";
import { flush, orchestratorSender, reachable, replyCommand } from "./messages";
import { formatBlockerContext, type OrchestratorBlocker } from "./orchestrator-status";
import {
  claimOrchestratorBinding,
  clearOrchestratorBinding,
  type OrchestratorBinding,
  orchestratorBinding,
  saveOrchestratorBinding,
} from "./saved-sessions";
import { type Agent, answersTo, type Session, sessionIdentity } from "./sessions";
import type { Settings } from "./settings";
import { exists as paneExists } from "./tmux";

export const ORCHESTRATOR_CONTEXT_START = "\n\n<kiln-status>\n";
export const ORCHESTRATOR_CONTEXT_END = "\n</kiln-status>";
const BOOTSTRAP_MARKER = "[kiln-orchestrator-bootstrap]";
const CLAIM_TTL_MS = 30_000;
const MAX_MESSAGES = 200;

export type OrchestratorMessage = {
  id: string;
  kind: "you" | "agent" | "tool" | "notice";
  text: string;
  at?: number;
  pending?: boolean;
};

export type OrchestratorSnapshot = {
  state: "idle" | "starting" | "ready" | "error";
  session?: Session;
  identity?: string;
  pane?: string;
  agent?: Agent;
  account?: string;
  messages: readonly OrchestratorMessage[];
  busy: boolean;
  queued: number;
  error?: string;
};

export type OrchestratorDeps = {
  loadBinding?: () => OrchestratorBinding | undefined;
  saveBinding?: (binding: OrchestratorBinding) => void;
  claimBinding?: (next: OrchestratorBinding, previousStartedAt?: number) => boolean;
  clearBinding?: (expectedStartedAt?: number) => void;
  paneAlive?: (pane: string) => boolean;
  startAuto?: (cwd: string, settings: Settings, prompt: string) => Promise<Outcome>;
  resumeSession?: (session: Session, settings: Settings) => Promise<Outcome>;
  readConversation?: (session: Session) => ((cursor?: string) => Page) | undefined;
  postMessage?: (to: string, body: string) => void;
  flushMessages?: (sessions: readonly Session[]) => Promise<unknown>;
  pendingCount?: (to: string) => number;
  now?: () => number;
  kilnCommand?: string;
};

/** Remove the internal status snapshot block appended for the orchestrator before showing a prompt in the chat view. */
export function stripOrchestratorContext(text: string): string {
  const start = text.indexOf(ORCHESTRATOR_CONTEXT_START);
  if (start === -1) return text.trim();
  const end = text.indexOf(ORCHESTRATOR_CONTEXT_END, start);
  if (end === -1) return text.slice(0, start).trim();
  return `${text.slice(0, start)}${text.slice(end + ORCHESTRATOR_CONTEXT_END.length)}`.trim();
}

export function isBootstrapPrompt(text: string): boolean {
  return text.includes(BOOTSTRAP_MARKER);
}

/** Opening prompt that establishes the persistent orchestrator role and initializes providers that need a first turn. */
export function orchestratorBootstrapPrompt(command = replyCommand()): string {
  const quoted = /^[\w./-]+$/.test(command) ? command : `'${command.replaceAll("'", "'\\''")}'`;
  return [
    BOOTSTRAP_MARKER,
    "You are the user's single Kiln orchestrator managing all coding-agent sessions on this machine.",
    "Use these commands to inspect, steer, start and close sessions:",
    `- ${quoted} msg list`,
    `- ${quoted} msg view <name> --json`,
    `- ${quoted} msg send <name> "<message>"`,
    `- ${quoted} msg interrupt <name>`,
    `- ${quoted} start auto --dir <abs-path> --prompt "<prompt>" --json`,
    `- ${quoted} close <name...>`,
    "When a user message includes a <kiln-status> block, numbers like 1, 2, 3 refer to those exact numbered sessions.",
    "Keep replies brief and concrete, naming what you relayed, started or closed.",
    "Reply in one short sentence confirming you are ready.",
  ].join("\n");
}

function findBoundSession(sessions: readonly Session[], binding: OrchestratorBinding | undefined): Session | undefined {
  if (!binding) return undefined;
  if (binding.identity) {
    const byId = sessions.find((session) => answersTo(session, binding.identity as string));
    if (byId) return byId;
  }
  if (binding.pane) {
    const byPane = sessions.find((session) => session.place.kind === "kiln" && session.place.name === binding.pane);
    if (byPane) return byPane;
  }
  return undefined;
}

function toMessages(items: readonly Item[]): OrchestratorMessage[] {
  const out: OrchestratorMessage[] = [];
  for (const item of items) {
    if (item.kind === "result") continue;
    if (item.kind === "you") {
      if (isBootstrapPrompt(item.text)) continue;
      const cleaned = stripOrchestratorContext(item.text);
      if (!cleaned) continue;
      out.push({ id: item.id, kind: "you", text: cleaned, at: item.at });
    } else if (item.kind === "agent") {
      const cleaned = item.text.trim();
      if (!cleaned) continue;
      out.push({ id: item.id, kind: "agent", text: cleaned, at: item.at });
    } else if (item.kind === "tool") {
      const summary = item.text ? `${item.tool}: ${item.text}` : item.tool;
      out.push({ id: item.id, kind: "tool", text: summary, at: item.at });
    } else if (item.kind === "notice") {
      const cleaned = item.text.trim();
      if (!cleaned) continue;
      out.push({ id: item.id, kind: "notice", text: cleaned, at: item.at });
    }
  }
  return out;
}

function formatSubmission(text: string, blockers: readonly OrchestratorBlocker[]): string {
  const context = formatBlockerContext(blockers);
  if (!context) return text;
  return `${text}${ORCHESTRATOR_CONTEXT_START}${context}${ORCHESTRATOR_CONTEXT_END}`;
}

export type OrchestratorController = {
  ensure: (sessions: readonly Session[]) => Promise<void>;
  sync: (sessions: readonly Session[]) => void;
  send: (text: string, blockers: readonly OrchestratorBlocker[], sessions: readonly Session[]) => Promise<void>;
  snapshot: () => OrchestratorSnapshot;
  binding: () => OrchestratorBinding | undefined;
};

export function createOrchestrator({
  settings,
  cwd = homedir(),
  onChange = () => {},
  deps = {},
}: {
  settings: () => Settings;
  cwd?: string;
  onChange?: () => void;
  deps?: OrchestratorDeps;
}): OrchestratorController {
  const loadBinding = deps.loadBinding ?? (() => orchestratorBinding());
  const saveBinding = deps.saveBinding ?? ((binding) => saveOrchestratorBinding(binding));
  const claimBinding = deps.claimBinding ?? ((next, prev) => claimOrchestratorBinding(next, prev));
  const clearBinding = deps.clearBinding ?? ((expected) => clearOrchestratorBinding(expected));
  const paneAlive = deps.paneAlive ?? paneExists;
  const startAuto =
    deps.startAuto ?? ((dir, currentSettings, prompt) => startSession("auto", dir, currentSettings, { prompt }, true));
  const resumeSession = deps.resumeSession ?? openSession;
  const readConversation = deps.readConversation ?? conversationReader;
  const postMessage = deps.postMessage ?? ((to, body) => post(orchestratorSender, to, body));
  const flushMessages = deps.flushMessages ?? ((sessions) => flush(sessions));
  const pendingCount = deps.pendingCount ?? ((to) => pending(to).length);
  const now = deps.now ?? (() => Date.now());

  let state: OrchestratorSnapshot["state"] = "idle";
  let currentSession: Session | undefined;
  let currentBinding: OrchestratorBinding | undefined = loadBinding();
  let error: string | undefined;
  let starting: Promise<void> | undefined;
  let resumingId: string | undefined;

  // Incremental conversation reading state
  let readerIdentity: string | undefined;
  let readerCursor: string | undefined;
  let transcriptMessages: OrchestratorMessage[] = [];
  const optimistic: { id: string; text: string; at: number }[] = [];
  const outbox: { text: string; body: string }[] = [];
  let nextOptimisticId = 0;

  function trimMessages() {
    if (transcriptMessages.length > MAX_MESSAGES) {
      transcriptMessages = transcriptMessages.slice(transcriptMessages.length - MAX_MESSAGES);
    }
  }

  function reconcileOptimistic(added: readonly OrchestratorMessage[]) {
    if (!optimistic.length) return;
    for (const msg of added) {
      if (msg.kind !== "you") continue;
      const index = optimistic.findIndex((item) => item.text === msg.text);
      if (index >= 0) optimistic.splice(index, 1);
    }
  }

  function readTranscript(session: Session) {
    const id = sessionIdentity(session);
    if (readerIdentity !== id) {
      readerIdentity = id;
      readerCursor = undefined;
      transcriptMessages = [];
    }
    const read = readConversation(session);
    if (!read) return;
    try {
      const page = read(readerCursor);
      const converted = toMessages(page.items);
      if (page.reset) {
        transcriptMessages = converted;
      } else if (converted.length) {
        transcriptMessages = [...transcriptMessages, ...converted];
      }
      readerCursor = page.cursor;
      trimMessages();
      reconcileOptimistic(converted);
    } catch {
      // A transcript being initialized or rotated is retried on the next refresh tick.
    }
  }

  function flushLocalOutbox(session: Session, sessions: readonly Session[]) {
    if (!outbox.length || !reachable(session)) return;
    const to = sessionIdentity(session);
    const items = outbox.splice(0, outbox.length);
    for (const item of items) {
      try {
        postMessage(to, item.body);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    void flushMessages(sessions).catch(() => {});
  }

  function sync(sessions: readonly Session[]) {
    currentBinding = loadBinding() ?? currentBinding;
    const found = findBoundSession(sessions, currentBinding);
    currentSession = found;
    if (found) {
      const identity = found.id ? sessionIdentity(found) : undefined;
      const pane = found.place.kind === "kiln" ? found.place.name : currentBinding?.pane;
      if (
        currentBinding &&
        (identity !== currentBinding.identity ||
          pane !== currentBinding.pane ||
          found.agent !== currentBinding.agent ||
          found.account !== currentBinding.account)
      ) {
        currentBinding = {
          identity: identity ?? currentBinding.identity,
          pane,
          agent: found.agent,
          account: found.account,
          startedAt: currentBinding.startedAt,
        };
        saveBinding(currentBinding);
      }
      if (found.lifecycle === "stopped") {
        state = "starting";
        if (identity && resumingId !== identity) {
          resumingId = identity;
          void resumeSession(found, settings())
            .then((outcome) => {
              if (outcome.kind === "notice") error = outcome.text;
              else error = undefined;
            })
            .catch((err: unknown) => {
              error = err instanceof Error ? err.message : String(err);
            })
            .finally(() => {
              resumingId = undefined;
              onChange();
            });
        }
      } else {
        state = "ready";
        error = undefined;
        readTranscript(found);
        flushLocalOutbox(found, sessions);
      }
    } else if (starting) {
      state = "starting";
    } else if (currentBinding?.pane && paneAlive(currentBinding.pane)) {
      // Pane exists on kiln's tmux server; discovery has not yet published its provider id.
      state = "starting";
    } else if (currentBinding && now() - currentBinding.startedAt < CLAIM_TTL_MS && !currentBinding.pane) {
      // Another kiln process claimed startup just moments ago; wait for its pane instead of double-starting.
      state = "starting";
    } else if (state === "ready") {
      // Bound session disappeared cleanly (e.g. closed externally).
      state = "idle";
    }
    onChange();
  }

  async function ensure(sessions: readonly Session[]): Promise<void> {
    sync(sessions);
    if (currentSession) return;
    if (starting) return starting;
    if (currentBinding?.pane && paneAlive(currentBinding.pane)) return;
    if (currentBinding && now() - currentBinding.startedAt < CLAIM_TTL_MS && !currentBinding.pane) return;

    const run = (async () => {
      const startedAt = now();
      const previousStartedAt = currentBinding?.startedAt;
      const claimed = claimBinding({ startedAt }, previousStartedAt);
      if (!claimed) {
        currentBinding = loadBinding();
        state = "starting";
        onChange();
        return;
      }
      currentBinding = { startedAt };
      state = "starting";
      error = undefined;
      onChange();

      try {
        const prompt = orchestratorBootstrapPrompt(deps.kilnCommand);
        const outcome = await startAuto(cwd, settings(), prompt);
        if (outcome.kind === "attach") {
          const agentPrefix = outcome.name.split("-")[0] as Agent | undefined;
          const nextBinding: OrchestratorBinding = {
            pane: outcome.name,
            agent: agentPrefix,
            startedAt,
          };
          currentBinding = nextBinding;
          saveBinding(nextBinding);
          state = "starting";
          error = outcome.notice;
        } else {
          clearBinding(startedAt);
          currentBinding = undefined;
          state = "error";
          error = outcome.kind === "notice" ? outcome.text : "could not start orchestrator session";
        }
      } catch (err) {
        clearBinding(startedAt);
        currentBinding = undefined;
        state = "error";
        error = err instanceof Error ? err.message : String(err);
      } finally {
        starting = undefined;
        onChange();
      }
    })();

    starting = run;
    return run;
  }

  async function send(
    rawText: string,
    blockers: readonly OrchestratorBlocker[],
    sessions: readonly Session[],
  ): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    const body = formatSubmission(trimmed, blockers);
    optimistic.push({ id: `opt:${++nextOptimisticId}`, text: trimmed, at: now() });
    error = undefined;
    onChange();

    if (!currentSession) await ensure(sessions);
    if (currentSession && reachable(currentSession)) {
      try {
        postMessage(sessionIdentity(currentSession), body);
        await flushMessages(sessions);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    } else {
      // Queue locally until discovery surfaces the newly started session's provider identity.
      outbox.push({ text: trimmed, body });
    }
    onChange();
  }

  function snapshot(): OrchestratorSnapshot {
    const identity = currentSession?.id ? sessionIdentity(currentSession) : currentBinding?.identity;
    const queued = (identity ? pendingCount(identity) : 0) + outbox.length;
    const messages: OrchestratorMessage[] = [
      ...transcriptMessages,
      ...optimistic.map((item) => ({ id: item.id, kind: "you" as const, text: item.text, at: item.at, pending: true })),
    ];
    return {
      state,
      session: currentSession,
      identity,
      pane: currentSession?.place.kind === "kiln" ? currentSession.place.name : currentBinding?.pane,
      agent: currentSession?.agent ?? currentBinding?.agent,
      account: currentSession?.account ?? currentBinding?.account,
      messages,
      busy: currentSession?.activity === "working" || state === "starting",
      queued,
      error,
    };
  }

  return {
    ensure,
    sync,
    send,
    snapshot,
    binding: () => currentBinding,
  };
}
