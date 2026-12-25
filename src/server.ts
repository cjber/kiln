import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { failOverLimited } from "./account-failover";
import { accountDisabled } from "./accounts";
import { accountRows } from "./accounts-cli";
import { autopilot } from "./autopilot";
import { codexRemoteHost } from "./codex";
import { collisionWatch, warn } from "./collisions";
import { conversationReader, namedFiles, remoteConversation } from "./conversation";
import { ledgers, turnSummaries } from "./edits";
import { closeSession, isStopped, remoteTerminal, resumeStopped, startFromPhone } from "./launcher";
import { type Message, pending, post, posted } from "./mailbox";
import {
  flush,
  flushInBackground,
  heldBecause,
  interrupt,
  interruption,
  phoneSender,
  reachable,
  reportOrphan,
  route,
} from "./messages";
import { isNebulaRun } from "./nebula-runs";
import { nativeNotifications } from "./notifications";
import { opencodeLinks, opencodeToken, servedOpencodeOrigin } from "./opencode-web";
import { orphanedChildren } from "./orphans";
import type { Pairing } from "./pairing";
import { phoneHandoff } from "./phone-links";
import { moves, parsePrompt } from "./prompt";
import { type PullRequest, pullRequests, stageOf } from "./pull-requests";
import { failingAlerts, type PushAlert, pushTarget, sendPush } from "./push";
import { type QuotaAccount, readQuota, startLimitedUntil } from "./quota";
import { remoteDirectory, startComputers } from "./remotes";
import { isDirectory } from "./room";
import type { AgentChoice } from "./routing";
import { reparent } from "./saved-sessions";
import { serveFile } from "./session-files";
import { alertTitle, localComputerName, sessionComputer, sessionTitle } from "./session-list";
import {
  agents,
  answersTo,
  type Discovered,
  discovery,
  isFullName,
  type Place,
  type Session,
  sessionDirectory,
  sessionIdentity,
  sessionRepository,
  treeParents,
} from "./sessions";
import { loadSettings, type Settings, SettingsError } from "./settings";
import { spawn } from "./setup";
import { lastSeen, pick, screen, submitText } from "./tmux";
import { saveUpload, UploadsFull, uploadLimit } from "./uploads";
import { clearedCookie, cookieToken, deviceCookie, webAsset } from "./web";
import { rankedDirectories } from "./zoxide";

/** The largest first prompt or message a phone can send, in UTF-8 bytes. */
export const promptLimit = 16 * 1024;
/** Every other request body stays this small. */
const bodyLimit = 4096;

class Refusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A JSON object body of at most `limit` bytes, or a refusal saying what was wrong with it. */
async function jsonBody(request: Request, limit: number, invalid: string): Promise<Record<string, unknown>> {
  if (!request.headers.get("Content-Type")?.startsWith("application/json")) throw new Refusal(415, "Expected JSON");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > limit) throw new Refusal(413, "Request is too large");
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Refusal(400, invalid);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, invalid);
  return body as Record<string, unknown>;
}

/** Text a phone typed: present, and within `promptLimit`. */
function typedText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Refusal(400, `Write a ${name} first`);
  if (Buffer.byteLength(value) > promptLimit) throw new Refusal(413, `The ${name} is longer than 16 KB`);
  return value.trim();
}

/**
 * Where a phone may start a session, most recent first: the directories of listed sessions, then zoxide's ranking.
 * A phone only ever picks from this list; it never sends a path of its own.
 */
export function offeredDirectories(
  sessions: readonly Session[],
  ranked: readonly string[],
  exists: (path: string) => boolean = isDirectory,
): string[] {
  const recent = sessions
    .filter((session) => !session.remote && session.place.kind !== "cloud")
    .toSorted((a, b) => (b.lastActiveAt ?? b.startedAt) - (a.lastActiveAt ?? a.startedAt))
    .map(sessionDirectory);
  return [...new Set([...recent, ...ranked])].filter(exists).slice(0, 500);
}

/** What the phone can do in a session's view, and why not when it cannot. */
export function sessionAbilities(session: Session): {
  read: boolean;
  /** Present only when this session can never accept a message. */
  reply?: string;
  /** Present when a message can be posted but must wait in the mailbox. */
  inbox?: string;
  stop: boolean;
} {
  const way = route(session);
  return {
    read: session.remote ? isFullName(session.remote.name) : conversationReader(session) !== undefined,
    // A reply the agent can never take is refused; a reachable session may still wait in the mailbox.
    reply: !reachable(session)
      ? "kiln can only write to a running session that reports its id"
      : "refused" in way
        ? way.refused
        : undefined,
    inbox: "inbox" in way ? way.inbox : undefined,
    stop: session.activity === "working" && "via" in interruption(session),
  };
}

/** Phones know one `background` place; kiln's finer kinds stay off the wire so paired apps keep working. */
function wireKind(place: Place): "kiln" | "kitty" | "background" | "elsewhere" | "cloud" {
  switch (place.kind) {
    case "job":
    case "thread":
    case "saved":
    case "remote":
      return "background";
    case "kiln":
    case "kitty":
    case "elsewhere":
    case "cloud":
      return place.kind;
  }
}

export function phoneSession(
  session: Session,
  parent?: Session,
  codexHost?: string,
  opencodeLink?: (id: string) => string,
  seenAt?: number,
  prs: PullRequest[] = [],
) {
  return {
    id: sessionIdentity(session),
    parentId: parent ? sessionIdentity(parent) : undefined,
    agent: session.agent,
    title: sessionTitle(session),
    /** The computer the session runs on: this machine's short hostname, a remote device's configured name, or a Nebula run's own computer. Other cloud tasks have none. */
    computer: sessionComputer(session),
    cwd: sessionDirectory(session),
    /** The repository a worktree belongs to, which the phone groups by as the list does. */
    repository: session.place.kind === "cloud" ? undefined : sessionRepository(session),
    branch: session.branch,
    /** Which of its agent's accounts it runs on, when the agent has more than one. */
    account: session.account,
    activity: session.activity,
    lifecycle: session.lifecycle,
    startedAt: session.startedAt,
    lastActiveAt: session.lastActiveAt,
    where: wireKind(session.place),
    /** Kiln's tmux name, which a phone matches against the session it just started. */
    terminal:
      session.place.kind === "kiln"
        ? session.place.name
        : session.remote?.terminal
          ? remoteTerminal(session.remote.device, session.remote.terminal)
          : undefined,
    /** A restart stopped it, and resuming starts its conversation again in kiln's tmux while it is online. */
    resumable: isStopped(session) && Boolean(session.id) && session.remote?.offlineSince === undefined,
    /** When a computer that cannot be reached last answered; absent while it answers. */
    offlineSince: session.remote?.offlineSince,
    /** When the person last attached to or typed in its terminal here, so a phone clears what they have read. */
    seenAt,
    handoff: phoneHandoff(session, codexHost, opencodeLink),
    /** A Nebula run's Channel or workspace, and its Nebula agent and that agent's current step. */
    group: session.place.kind === "cloud" ? session.place.nebula?.group : undefined,
    doing: session.place.kind === "cloud" ? session.place.nebula?.doing : undefined,
    /** How far its branch has got: no pull request yet, its checks, or merged. Cloud tasks have none. */
    stage: session.place.kind === "cloud" ? undefined : stageOf(prs[0]),
    /** The most urgent of `prs`, for phones that show one. */
    pr: prs[0],
    /** Every pull request its branch has or it opened, most urgent first. */
    prs,
  };
}

/** Settings are re-read each refresh, so an edit applies without restarting the server. */
function settingsDiscovery(): () => Promise<Discovered> {
  const discover = discovery();
  return () => discover(loadSettings());
}

/** The agents a phone may start: `auto` first, choosing the provider with the most allowance, then each enabled agent. */
function offeredAgents(current: Settings): AgentChoice[] {
  const enabled = agents.filter((agent) => current.agents[agent].length);
  return enabled.length ? ["auto", ...enabled] : [];
}

export function startServer({
  port,
  pairing,
  origin: webOrigin,
  discover = settingsDiscovery(),
  interval = 2_000,
  idleInterval = 60_000,
  pushInterval = 10_000,
  sendWait = 5_000,
  opencode = opencodeLinks((origin) => opencodeToken(origin, spawn)),
  tls,
  push = sendPush,
  settings = loadSettings,
  start = startFromPhone,
  resume = resumeStopped,
  deliver = flush,
  seen = lastSeen,
  offer = (sessions, current) =>
    offeredDirectories(
      sessions,
      [...current.remotes.flatMap((remote) => remote.paths), ...(current.zoxide ? rankedDirectories() : [])],
      (directory) => Boolean(remoteDirectory(current, directory)) || isDirectory(directory),
    ),
  prs = pullRequests(),
  tell = autopilot(),
  edits = ledgers(),
  collide = collisionWatch(),
  warnEdits = warn,
  awake = () => {},
  quota = readQuota,
  quotaInterval = 60_000,
  orphans = orphanedChildren(
    (child) => void closeSession(child).catch(() => {}),
    (child, parent, grandparent) => {
      reparent(child, grandparent);
      reportOrphan(child, parent, grandparent);
    },
  ),
}: {
  port: number;
  pairing: Pairing;
  /** The HTTPS origin this server is reached at; with one, it serves the web client and takes requests from it. */
  origin?: string;
  discover?: () => Promise<Discovered>;
  opencode?: ReturnType<typeof opencodeLinks>;
  interval?: number;
  /** Refresh period with no phone connected; it keeps the saved-session records current. */
  idleInterval?: number;
  /** Refresh period with no phone connected but a phone registered for pushes. */
  pushInterval?: number;
  /** The most time sending a prompt from the phone waits for delivery before answering it is on its way. */
  sendWait?: number;
  /** Only the QA harness serves TLS itself; a real server sits behind Tailscale Serve or the user's tunnel. */
  tls?: Bun.TLSOptions;
  push?: (target: Parameters<typeof sendPush>[0], alert: PushAlert) => ReturnType<typeof sendPush>;
  /** Read on each write request and refresh, so turning phone writes on or off needs no restart. */
  settings?: () => Settings;
  start?: typeof startFromPhone;
  resume?: (session: Session, settings: Settings) => ReturnType<typeof resumeStopped>;
  deliver?: (sessions: readonly Session[], options?: { recipients?: ReadonlySet<string> }) => ReturnType<typeof flush>;
  /** When the person last looked at each kiln terminal, by tmux name. */
  seen?: () => Promise<Map<string, number>>;
  /** The directories a phone may start in, given the listed sessions. */
  offer?: (sessions: readonly Session[], settings: Settings) => string[];
  /** Each session's pull requests; `gh` is asked only while a phone watches or `pr_messages` is on. */
  prs?: ReturnType<typeof pullRequests>;
  /** Close the idle children of an exited parent, and hand its working ones to their grandparent. */
  orphans?: (sessions: readonly Session[]) => void;
  /** Posts what changed on each session's pull requests to its agent, when `pr_messages` is on. */
  tell?: ReturnType<typeof autopilot>;
  /** Each session's edits, read incrementally from its transcript. */
  edits?: ReturnType<typeof ledgers>;
  /** Finds running sessions editing the same file, when `edit_messages` is on. */
  collide?: ReturnType<typeof collisionWatch>;
  warnEdits?: typeof warn;
  /** Holds off suspend while `working` is true; `kiln serve` passes `keepAwake()`, see `keep_awake`. */
  awake?: (working: boolean) => void;
  /** Every agent account's usage, for the accounts a phone may start on and the push when one has allowance again. */
  quota?: typeof readQuota;
  /** The least time between two of those reads made for notifications. */
  quotaInterval?: number;
}) {
  const writable = () => {
    try {
      return settings().phoneWrite;
    } catch {
      return false;
    }
  };
  const prMessages = () => {
    try {
      return settings().prMessages;
    } catch {
      return false;
    }
  };
  const keepingAwake = () => {
    try {
      return settings().keepAwake;
    } catch {
      return false;
    }
  };
  const editMessages = () => {
    try {
      return settings().editMessages;
    } catch {
      return false;
    }
  };
  /** The list order configured here, so the phone opens in the order the terminal list does. */
  const order = () => {
    try {
      return settings().sort;
    } catch {
      return "project" as const;
    }
  };
  const instance = randomUUID();
  let snapshot = {
    version: 1,
    instance,
    sequence: 0,
    host: hostname(),
    updatedAt: 0,
    problem: "Loading sessions",
    /** Whether this computer takes new sessions and prompts from its phones. */
    write: writable(),
    sort: order(),
    sessions: [] as ReturnType<typeof phoneSession>[],
    /** Nebula runs, apart from the sessions because an app from before them refuses a whole list naming an unknown agent. */
    runs: [] as ReturnType<typeof phoneSession>[],
  };
  let listed: Session[] = [];
  const offered = () => offer(listed, settings());
  /** Each write route first checks that writes are on; a phone with an old snapshot learns it here. */
  const writeSettings = () => {
    const current = settings();
    if (!current.phoneWrite)
      throw new Refusal(403, "This computer does not take sessions from the phone; set write = true under [phone]");
    return current;
  };
  const startSession = async (device: { id: string }, request: Request) => {
    const current = writeSettings();
    const body = await jsonBody(request, 4 * promptLimit, "Invalid session request");
    const agent = body.agent as AgentChoice;
    if (!offeredAgents(current).includes(agent)) throw new Refusal(400, "That agent is not enabled on this computer");
    if (typeof body.directory !== "string" || !offered().includes(body.directory))
      throw new Refusal(400, "Pick a directory from the list");
    const prompt = typedText(body.prompt, "prompt");
    const account = body.account;
    if (account !== undefined && (typeof account !== "string" || !account || account.length > 64))
      throw new Refusal(400, "Invalid account");
    const computers = startComputers(current);
    const computer = body.computer;
    if (computer !== undefined && (typeof computer !== "string" || !computers.includes(computer)))
      throw new Refusal(400, "Pick a computer from the list");
    // A pin and its account names are on this computer; an explicit remote takes its own accounts.
    const certainlyRemote =
      computer === undefined
        ? remoteDirectory(current, body.directory) !== undefined
        : computer !== localComputerName();
    // Refused before the start is counted, with the reason the sheet shows for that account.
    if (account !== undefined && !certainlyRemote) {
      const found = (await offeredAccounts(current)).find((row) => row.agent === agent && row.name === account);
      if (found?.state !== "ok")
        throw new Refusal(
          400,
          found ? `Account ${account} cannot start a session now` : `No ${agent} account ${account}`,
        );
    }
    try {
      pairing.recordStart(device.id, agent, body.directory);
    } catch (error) {
      throw new Refusal(429, error instanceof Error ? error.message : "Too many sessions started");
    }
    const outcome = await start(agent, body.directory, prompt, current, account, computer);
    if (outcome.kind !== "attach") throw new Refusal(500, outcome.kind === "notice" ? outcome.text : "Not started");
    void refresh();
    return { terminal: outcome.name };
  };
  const quotaWait = 3_000;
  /** The named accounts a phone may start a session on, each with whether a run can start on it now. */
  const offeredAccounts = async (current: Settings) => {
    try {
      const now = Date.now();
      // The sheet waits on this answer, so a provider that does not answer in time leaves it without accounts.
      const read = await Promise.race([
        quota(now, current.accounts, current.agents.agy),
        sleep(quotaWait).then((): QuotaAccount[] => {
          throw new Error("quota read timed out");
        }),
      ]);
      return accountRows(read, current, now).flatMap(({ agent, name, state, until }) =>
        name === undefined ? [] : [{ agent, name, state, until }],
      );
    } catch {
      return [];
    }
  };
  /**
   * Phone messages still being sent after their answer, or whose delivery failed, by id. The mailbox no longer lists
   * either as waiting, so the phone sees them from here until they arrive, or until it sends again after a failure.
   */
  const unsettled = new Map<string, { message: Message; reason: string; failed: boolean }>();
  const sendMessage = async (device: { id: string; name: string }, id: string, request: Request) => {
    writeSettings();
    const body = await jsonBody(request, 4 * promptLimit, "Invalid message");
    const text = typedText(body.text, "message");
    // A phone that retries after a dropped response sends the same id, and the message is posted once.
    if (body.id !== undefined && (typeof body.id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(body.id)))
      throw new Refusal(400, "Invalid message id");
    const recipient = listed.find((session) => reachable(session) && answersTo(session, id));
    if (!recipient) throw new Refusal(404, "That session is not running");
    const way = route(recipient, undefined, phoneSender(device.name));
    if ("refused" in way) throw new Refusal(409, `That session cannot receive messages: ${way.refused}`);
    const identity = sessionIdentity(recipient);
    let message: ReturnType<typeof post>;
    try {
      const key = body.id === undefined ? undefined : `phone-${device.id}-${body.id}`;
      // The mailbox is read under the session's identity, whichever of its names the phone still holds.
      message = post(phoneSender(device.name), identity, text, undefined, undefined, key);
    } catch (error) {
      throw new Refusal(429, error instanceof Error ? error.message : "Too many messages");
    }
    const known = unsettled.get(message.id);
    if (known) return { delivered: false, reason: known.reason };
    for (const [key, entry] of unsettled)
      if (entry.failed && entry.message.to === identity && entry.message.from === message.from) unsettled.delete(key);
    const settle = (outcomes: Awaited<ReturnType<typeof deliver>>) => {
      const outcome = outcomes.find((item) => item.message.id === message.id);
      // One that was refused rather than failed waits in the mailbox, and the view lists it from there.
      if (outcome && !outcome.delivered && posted(message.id)?.failedAt)
        unsettled.set(message.id, { message, reason: outcome.reason, failed: true });
      return outcome;
    };
    // SSH delivery to another computer can take minutes, past Bun's quiet timeout and the phone's own.
    const delivery = Promise.resolve().then(() => deliver(listed, { recipients: new Set([identity]) }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcomes = await Promise.race([
        delivery,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), sendWait);
        }),
      ]);
      if (!outcomes) {
        const reason = recipient.remote ? `It is on its way to ${recipient.remote.device.name}` : "It is on its way";
        unsettled.set(message.id, { message, reason, failed: false });
        void delivery
          .finally(() => unsettled.delete(message.id))
          .then(settle)
          .catch(() => {});
        return { delivered: false, reason };
      }
      const outcome = settle(outcomes);
      // Another pass claimed it first, which is a delivery too, as `kiln msg send` reports it.
      if (outcome && !outcome.delivered) return { delivered: false, reason: outcome.reason };
      // Claude frames a message on its inbox socket as another session's, so it will not take it as the owner's approval.
      return "push" in way && way.push === "claude"
        ? {
            delivered: true,
            note: "This session reads it as another agent's message and cannot take it as an approval. Resume it through kiln to approve from the phone.",
          }
        : { delivered: true };
    } finally {
      clearTimeout(timer);
    }
  };
  const resumeSession = async (id: string) => {
    const current = writeSettings();
    const session = listed.find((row) => answersTo(row, id));
    if (!session || !isStopped(session)) throw new Refusal(404, "That session is not stopped");
    // As with a session the phone starts, remote control is on, since the phone follows it there.
    const result = await resume(session, { ...current, remoteControl: true });
    if ("problem" in result) throw new Refusal(500, result.problem);
    void refresh();
    return { terminal: result.name };
  };
  const listedSession = (id: string) => {
    writeSettings();
    const session = listed.find((row) => answersTo(row, id));
    if (!session) throw new Refusal(404, "That session is not listed");
    return session;
  };
  /** The menu a session in kiln's tmux is waiting on, read off its screen. */
  const waitingOn = (session: Session) => {
    if (session.place.kind !== "kiln") return undefined;
    const shown = screen(session.place.name);
    return shown && parsePrompt(shown.text, shown.width);
  };
  /** What each prompt changed: files and line counts only, never file contents, so phone writes need not be on. */
  const sessionEdits = (id: string) => {
    const session = listed.find((row) => answersTo(row, id));
    if (!session) throw new Refusal(404, "That session is not listed");
    return { turns: turnSummaries(edits.of(session)) };
  };
  const viewSession = async (id: string, cursor: string | null) => {
    const session = listedSession(id);
    const abilities = sessionAbilities(session);
    const prompt = waitingOn(session) ?? null;
    const identity = sessionIdentity(session);
    // Mailbox messages are separate from the provider transcript until delivery, so the phone can show them now.
    const held = pending().filter((message) => message.to === identity);
    const sending = [...unsettled.values()].filter(
      ({ message }) => message.to === identity && !held.some((item) => item.id === message.id),
    );
    const queued = [
      ...sending.flatMap(({ message, reason, failed }) => {
        // Reading it in the inbox settles a failed one.
        const row = posted(message.id);
        if (failed && (!row || row.readAt)) return [];
        return [{ message, unconfirmed: failed ? reason : undefined }];
      }),
      ...held.map((message) => ({ message, unconfirmed: undefined })),
    ].map(({ message: { id: messageId, from, body, createdAt: at }, unconfirmed }) =>
      unconfirmed === undefined
        ? { id: messageId, from, text: body, at }
        : // `text` carries the words for apps that tag every queued item "queued"; newer ones tag it and show `tagged`.
          {
            id: messageId,
            from,
            text: `${body}\n\n(Not confirmed: ${unconfirmed})`,
            failed: true,
            tagged: `${body}\n\n(${unconfirmed})`,
            at,
          },
    );
    // Why they wait, so the phone can say they send by themselves; read only while something waits.
    const waiting =
      sending.find((item) => !item.failed)?.reason ??
      (held.length ? (heldBecause(session, undefined, held[0]?.from) ?? null) : null);
    if (session.remote && abilities.read) {
      const { device, name } = session.remote;
      try {
        const page = await remoteConversation(device, name, cursor ?? undefined, 15_000);
        return { abilities, prompt, queued, waiting, ...page };
      } catch {
        throw new Refusal(504, `${device.name} could not send this conversation; trying again`);
      }
    }
    const read = conversationReader(session);
    try {
      if (read) return { abilities, prompt, queued, waiting, ...read(cursor ?? undefined) };
    } catch {
      // A transcript not written yet, or unreadable, shows as an empty conversation.
    }
    return { abilities, prompt, queued, waiting, items: [], cursor: "", reset: true };
  };
  const answerPrompt = async (id: string, request: Request) => {
    const session = listedSession(id);
    const body = await jsonBody(request, promptLimit + bodyLimit, "Invalid answer");
    const prompt = waitingOn(session);
    // The menu is read again here, so an answer only lands on the question the phone showed.
    if (!prompt || session.place.kind !== "kiln" || body.key !== prompt.key)
      throw new Refusal(409, "That question is no longer waiting");
    const option = prompt.options.find((item) => item.number === body.option);
    if (!option) throw new Refusal(400, "Pick one of the options");
    const text = option.typed ? typedText(body.text, "answer") : undefined;
    try {
      if (option.typed === "after") {
        await pick(session.place.name, moves(prompt, option.number));
        await sleep(800);
        await submitText(session.place.name, text ?? "");
      } else await pick(session.place.name, moves(prompt, option.number), text);
    } catch {
      throw new Refusal(409, "Its terminal has closed");
    }
    return { answered: true };
  };
  const uploadFile = async (id: string, request: Request) => {
    if (listedSession(id).remote) throw new Refusal(409, "Upload files on the device running this session");
    const name = new URL(request.url).searchParams.get("name");
    if (!name) throw new Refusal(400, "Name the file");
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength) throw new Refusal(400, "The file is empty");
    if (bytes.byteLength > uploadLimit) throw new Refusal(413, "Files up to 20 MB can be attached");
    try {
      return { path: await saveUpload(name, bytes) };
    } catch (error) {
      if (error instanceof UploadsFull) throw new Refusal(507, error.message);
      throw error;
    }
  };
  /** A file the session's own conversation names, and nothing else, whatever path or URL the phone asks for. */
  const sessionFile = async (id: string, ref: string | null) => {
    const session = listedSession(id);
    if (!ref) throw new Refusal(400, "Name the file");
    const file = (await namedFiles(session)).get(ref);
    if (!file) throw new Refusal(404, "That file is not part of this session");
    const served = await serveFile(file);
    if (served.kind === "refused") throw new Refusal(served.status, served.error);
    const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (served.kind === "image")
      return new Response(served.bytes, { headers: { ...headers, "Content-Type": "image/webp" } });
    return new Response(served.body, {
      headers: {
        ...headers,
        "Content-Length": String(served.size),
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(served.name)}`,
      },
    });
  };
  const stopTurn = async (id: string) => {
    const session = listedSession(id);
    if (!sessionAbilities(session).stop) throw new Refusal(409, "This session cannot be stopped from the phone");
    try {
      if (!(await interrupt(session))) throw new Refusal(409, "It has no turn in progress");
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new Refusal(409, error instanceof Error ? error.message : String(error));
    }
    return { stopped: true };
  };
  let refreshing = false;
  let refreshedAt = 0;
  let quotaReadAt = 0;
  const refreshIfOld = () => {
    if (Date.now() - refreshedAt >= interval) void refresh();
  };
  let attempts = 0;
  let windowStart = Date.now();
  const sockets = new Set<Bun.ServerWebSocket<{ token: string }>>();
  const response = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  const server = Bun.serve<{ token: string }>({
    hostname: "127.0.0.1",
    port,
    tls,
    maxRequestBodySize: uploadLimit,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      // The phone opens this in its browser; the one-use code in the path is the authorization.
      const opencodeCode = path.match(/^\/opencode\/([A-Za-z0-9_-]{32})$/)?.[1];
      if (opencodeCode && request.method === "GET") return opencode.open(opencodeCode, await servedOpencodeOrigin());
      const origin = request.headers.get("Origin");
      // A browser names the page that sent each request; only the web client served from this origin may call.
      // That also refuses a page on another name that DNS rebinding points here, and `Origin: null`.
      if (origin !== null && origin !== webOrigin)
        return response({ error: "Requests from other sites are refused" }, 403);
      if (request.method === "GET") {
        const asset = webOrigin ? webAsset(path) : undefined;
        if (asset) return asset;
        // Without an origin of its own there is no web client, and the address explains itself.
        if (path === "/")
          return new Response(
            "This is the kiln phone server. Open the kiln app on your phone to see your sessions, or start kiln serve with an HTTPS origin to use it from a browser. To pair, run kiln pair on this computer.\n",
            { headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" } },
          );
      }
      if (path === "/v1/pair" && request.method === "POST") {
        if (Date.now() - windowStart >= 60_000) {
          attempts = 0;
          windowStart = Date.now();
        }
        if (++attempts > 10) return response({ error: "Too many pairing attempts; wait a minute" }, 429);
        let body: Record<string, unknown>;
        try {
          body = await jsonBody(request, bodyLimit, "Invalid pairing request");
        } catch (error) {
          if (error instanceof Refusal) return response({ error: error.message }, error.status);
          throw error;
        }
        if (typeof body.code !== "string" || typeof body.name !== "string")
          return response({ error: "Invalid pairing request" }, 400);
        const paired = pairing.exchange(body.code, body.name);
        if (!paired) return response({ error: "Pairing code is invalid, expired or already used" }, 401);
        // A browser keeps its token only in the HttpOnly cookie, so no page script ever reads it.
        if (origin === null) return response({ ...paired, host: hostname() });
        const answer = response({ device: paired.device, host: hostname() });
        answer.headers.set("Set-Cookie", deviceCookie(paired.token));
        return answer;
      }
      const bearer = request.headers.get("Authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      const token = bearer ?? cookieToken(request);
      const device = token ? pairing.authenticate(token) : null;
      if (!token || !device) return response({ error: "Device is not paired" }, 401);
      // SameSite=Strict keeps other sites from sending the cookie; a matching Origin on every write and on the event
      // stream is the CSRF check that does not depend on the browser's cookie rules.
      if (!bearer && origin === null && (request.method !== "GET" || path === "/v1/events"))
        return response({ error: "Browser requests must come from the kiln web client" }, 403);
      if (path === "/v1/unpair" && request.method === "POST") {
        pairing.revoke(device.id);
        const unpaired = response({ ok: true });
        unpaired.headers.set("Set-Cookie", clearedCookie);
        return unpaired;
      }
      if (request.method === "GET" && path === "/v1/sessions") {
        refreshIfOld();
        return response(snapshot);
      }
      if (path === "/v1/push" && request.method === "DELETE") {
        pairing.deletePush(device.id);
        return response({ ok: true });
      }
      if (path === "/v1/push" && request.method === "POST") {
        let target: ReturnType<typeof pushTarget>;
        try {
          target = pushTarget(await jsonBody(request, bodyLimit, "Invalid push registration"));
        } catch (error) {
          if (error instanceof Refusal) return response({ error: error.message }, error.status);
          throw error;
        }
        if (!target) return response({ error: "Invalid push registration" }, 400);
        pairing.setPush(device.id, target);
        return response({ ok: true });
      }
      if (request.method === "GET" && path === "/v1/events") {
        if (server.upgrade(request, { data: { token } })) return;
        return response({ error: "Expected WebSocket" }, 400);
      }
      try {
        if (request.method === "GET" && path === "/v1/directories") {
          const current = writeSettings();
          return response({
            directories: offered(),
            agents: offeredAgents(current),
            accounts: await offeredAccounts(current),
            computers: startComputers(current),
          });
        }
        // A start or resume can take minutes, and Bun closes a connection that is quiet for ten seconds.
        if (request.method === "POST" && path === "/v1/sessions") {
          server.timeout(request, 0);
          return response(await startSession(device, request));
        }
        const messages = path.match(/^\/v1\/sessions\/([^/]+)\/messages$/)?.[1];
        if (request.method === "POST" && messages)
          return response(await sendMessage(device, decodeURIComponent(messages), request));
        const action = path.match(/^\/v1\/sessions\/([^/]+)\/(view|interrupt|prompt|files|file|resume|edits)$/);
        if (action?.[1] && action[2] === "edits" && request.method === "GET")
          return response(sessionEdits(decodeURIComponent(action[1])));
        if (action?.[1] && action[2] === "resume" && request.method === "POST") {
          server.timeout(request, 0);
          return response(await resumeSession(decodeURIComponent(action[1])));
        }
        if (action?.[1] && action[2] === "view" && request.method === "GET")
          return response(
            await viewSession(decodeURIComponent(action[1]), new URL(request.url).searchParams.get("cursor")),
          );
        if (action?.[1] && action[2] === "file" && request.method === "GET")
          return await sessionFile(decodeURIComponent(action[1]), new URL(request.url).searchParams.get("ref"));
        if (action?.[1] && action[2] === "interrupt" && request.method === "POST")
          return response(await stopTurn(decodeURIComponent(action[1])));
        if (action?.[1] && action[2] === "prompt" && request.method === "POST")
          return response(await answerPrompt(decodeURIComponent(action[1]), request));
        if (action?.[1] && action[2] === "files" && request.method === "POST")
          return response(await uploadFile(decodeURIComponent(action[1]), request));
      } catch (error) {
        if (error instanceof Refusal) return response({ error: error.message }, error.status);
        if (error instanceof URIError) return response({ error: "Invalid session name" }, 400);
        if (error instanceof SettingsError) return response({ error: error.message }, 500);
        throw error;
      }
      return response({ error: "Route not found" }, 404);
    },
    websocket: {
      maxPayloadLength: 1024,
      idleTimeout: 30,
      sendPings: true,
      open(socket) {
        sockets.add(socket);
        socket.send(JSON.stringify(snapshot));
        refreshIfOld();
      },
      message(socket) {
        socket.close(1008, "This stream is read-only");
      },
      close(socket) {
        sockets.delete(socket);
        if (!sockets.size && !prMessages() && !pushing()) prs.cancel();
      },
    },
  });
  const publish = () => {
    const source = JSON.stringify(snapshot);
    for (const socket of sockets) {
      if (!pairing.authenticate(socket.data.token)) socket.close(4001, "Device pairing revoked");
      else if (socket.send(source) === -1) socket.close(1013, "Client is too slow");
    }
  };
  const pushAll = (alert: Omit<PushAlert, "machine">) => {
    for (const target of pairing.pushTargets())
      void push(target, { ...alert, machine: target.machine })
        .then((result) => {
          if (result === "gone") pairing.deletePush(target.device, target.endpoint);
        })
        .catch(() => {});
  };
  /** Alerts pushed and not yet read here, by session; reading one clears it on the phones. */
  const unread = new Map<string, Omit<PushAlert, "machine">>();
  // The desktop's transition check; each change becomes an encrypted push to every registered phone.
  const transitions = nativeNotifications((session) => {
    const alert: Omit<PushAlert, "machine"> = {
      v: 1,
      host: snapshot.host,
      session: sessionIdentity(session),
      title: alertTitle(sessionTitle(session), session.remote?.device.name),
      agent: session.agent,
      cwd: sessionDirectory(session),
      transition: session.activity === "waiting" ? "input" : "finished",
      at: snapshot.updatedAt,
    };
    unread.set(alert.session, alert);
    pushAll(alert);
  });
  /** A session that is working again, was looked at after its alert, or has closed, has been read. */
  const clearRead = () => {
    for (const [id, alert] of unread) {
      const row = snapshot.sessions.find((session) => session.id === id);
      if (row && row.activity !== "working" && (row.seenAt ?? 0) <= alert.at) continue;
      unread.delete(id);
      pushAll({ ...alert, transition: "read" });
    }
  };
  /**
   * The account each session was last seen on; a session listed on another one runs there now, moved by a usage
   * limit or resumed there. A cloud row is skipped: it is named after whichever login listed it first.
   */
  const onAccount = new Map<string, string>();
  const pushMoved = () => {
    for (const row of snapshot.sessions) {
      if (!row.account || row.where === "cloud") continue;
      const before = onAccount.get(row.id);
      onAccount.set(row.id, row.account);
      if (before === undefined || before === row.account) continue;
      pushAll({
        v: 1,
        host: snapshot.host,
        session: row.id,
        title: alertTitle(row.title, row.computer === localComputerName() ? undefined : row.computer),
        agent: row.agent,
        cwd: row.cwd,
        transition: "moved",
        account: row.account,
        at: snapshot.updatedAt,
      });
    }
  };
  /** The accounts the last quota read found at their limit; one no longer there has allowance again. */
  let spent = new Set<string>();
  const pushAvailable = (accounts: readonly QuotaAccount[], at: number) => {
    // An account this read does not answer for (signed out, or not listed) keeps what the last one said of it.
    const now = new Set(spent);
    for (const account of accounts) {
      if (account.needsLogin) continue;
      const key = `${account.agent}:${account.name ?? ""}`;
      if (startLimitedUntil(account, at) !== undefined) {
        now.add(key);
        continue;
      }
      if (account.source === "none") continue;
      now.delete(key);
      if (spent.has(key))
        pushAll({
          v: 1,
          host: snapshot.host,
          session: `account:${key}`,
          title: "",
          agent: account.agent,
          cwd: "",
          transition: "available",
          account: account.name,
          at,
        });
    }
    spent = now;
  };
  // Pull request checks turning red, pushed under their own alert so a turn alert never replaces them.
  const failing = failingAlerts();
  function pushing() {
    try {
      return pairing.pushTargets().length > 0;
    } catch {
      return false;
    }
  }
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    refreshedAt = Date.now();
    try {
      const { sessions, problem, stale, native } = await discover();
      const nativeStale = native?.stale ?? stale;
      listed = sessions;
      if (!nativeStale) {
        flushInBackground(sessions);
        const current = settings();
        void failOverLimited(sessions, current).catch(() => {});
        if (pushing() && Date.now() - quotaReadAt >= quotaInterval) {
          const readAt = Date.now();
          quotaReadAt = readAt;
          void quota(readAt, current.accounts, current.agents.agy)
            .then((read) => {
              const usable = read.filter((account) => !accountDisabled(current, account.agent, account.name));
              pushAvailable(usable, readAt);
            })
            // A read that failed, or a pairing closed under it, leaves the last comparison standing.
            .catch(() => {});
        }
        // A list that failed to load keeps the last decision rather than letting the computer sleep mid-turn.
        awake(
          keepingAwake() &&
            sessions.some(
              (session) => !session.remote && session.place.kind !== "cloud" && session.activity === "working",
            ),
        );
      }
      const codexHost = sessions.some((row) => !row.remote && row.agent === "codex" && row.place.kind !== "cloud")
        ? await codexRemoteHost()
        : {};
      const opencodeLink =
        sessions.some((row) => row.opencodeService) && (await servedOpencodeOrigin())
          ? (id: string) => opencode.path(id)
          : undefined;
      const parents = treeParents(sessions);
      const looked = sessions.some((row) => row.place.kind === "kiln") ? await seen() : new Map<string, number>();
      const watched = sockets.size > 0;
      const messaging = prMessages();
      const alerting = pushing();
      // Still at most one lookup a minute per branch, whichever of these wants it.
      const lookUp = watched || messaging || alerting;
      const found = new Map(sessions.map((session) => [session, prs.of(session, lookUp)]));
      snapshot = {
        ...snapshot,
        sequence: snapshot.sequence + 1,
        // Phones time freshness from this, so it moves only on a full successful load.
        updatedAt: nativeStale ? snapshot.updatedAt : Date.now(),
        sessions: sessions
          .filter((session) => !isNebulaRun(session))
          .map((session) =>
            phoneSession(
              session,
              parents.get(session),
              codexHost.id,
              opencodeLink,
              session.place.kind === "kiln" ? looked.get(session.place.name) : undefined,
              found.get(session),
            ),
          ),
        runs: sessions.filter(isNebulaRun).map((session) => phoneSession(session)),
        problem,
        write: writable(),
        sort: order(),
      };
      // Unwatched refreshes only read the cache, so they keep what a phone will want next time.
      if (lookUp) prs.sweep();
      // Posted messages wait in the mailbox until their agent can take them; the next flush delivers them.
      if (messaging && !nativeStale)
        try {
          if (tell(found)) flushInBackground(sessions);
        } catch {
          // A broken mailbox never fails a refresh.
        }
      // Running agents editing one file hear about it once per file and pair of prompts.
      if (!nativeStale)
        try {
          if (editMessages() && warnEdits(collide(sessions, edits.of))) flushInBackground(sessions);
          edits.sweep(sessions);
        } catch {
          // A broken mailbox or an unreadable transcript never fails a refresh.
        }
      if (!nativeStale)
        try {
          orphans(sessions);
        } catch {
          // Closing an orphan is housekeeping and never fails a refresh.
        }
      try {
        transitions(sessions, alerting);
        if (!nativeStale) {
          clearRead();
          pushMoved();
          for (const alert of failing(snapshot.sessions, snapshot.host, snapshot.updatedAt, alerting)) pushAll(alert);
        }
      } catch {
        // Push is best effort and never fails a refresh.
      }
    } catch (error) {
      snapshot = {
        ...snapshot,
        sequence: snapshot.sequence + 1,
        // A settings file edited while serving names its own fault; other failures stay generic.
        problem: `${error instanceof SettingsError ? error.message : "Session discovery unavailable"}; showing the last successful list`,
        sessions: snapshot.sessions.map((session) =>
          session.where !== "cloud" ? { ...session, activity: undefined } : session,
        ),
      };
    } finally {
      refreshing = false;
      publish();
    }
  };
  // Discovery starts several provider CLIs, so it runs every interval only while a phone watches,
  // or while a session works and a phone waits for its push. With pushes on and nothing working it
  // still looks every `pushInterval`, so a turn that starts and ends between idle checks is caught.
  // Keeping awake looks as often, so a turn that starts takes the sleep lock within seconds, not a minute.
  const timer = setInterval(() => {
    publish();
    const working = snapshot.sessions.some((row) => row.where !== "cloud" && row.activity === "working");
    const since = Date.now() - refreshedAt;
    const looking = pushing() || keepingAwake();
    if (sockets.size || (pushing() && working) || (looking && since >= pushInterval) || since >= idleInterval)
      void refresh();
  }, interval);
  void refresh();
  return {
    port: server.port,
    stop() {
      clearInterval(timer);
      awake(false);
      for (const socket of sockets) socket.close(1001, "Server stopped");
      server.stop(true);
    },
  };
}
