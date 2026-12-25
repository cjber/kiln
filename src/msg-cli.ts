import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { conversationReader, namedConversationReader, type Page, remoteConversation } from "./conversation";
import {
  acknowledge,
  awaySender,
  awaySessionsOf,
  handoffBox,
  handoffReceipt,
  isAway,
  isPeer,
  peekUnread,
  peerName,
  post,
  sendersTo,
  takeUnread,
  writeOutbox,
} from "./mailbox";
import {
  agentAncestor,
  callerIdentity,
  callerReplacedSessions,
  collectInBackground,
  collectReplies,
  findRecipient,
  flush,
  frame,
  heldBecause,
  interrupt,
  phoneSender,
  reachable,
  route,
  terminal,
} from "./messages";
import { isCodexExec } from "./native-sessions";
import { archiveOpencodeSession } from "./opencode";
import { isRemoteName, type Remote, remoteDirectory } from "./remotes";
import { recordClosed } from "./saved-sessions";
import { sessionComputer } from "./session-list";
import {
  agentName,
  type Discovered,
  discovery,
  isFullName,
  type Session,
  sessionAliases,
  sessionDirectory,
  sessionIdentity,
  treeParents,
} from "./sessions";
import { loadSettings } from "./settings";
import {
  reapUnclaimed,
  reportSpawnExit,
  spawnAgent,
  spawnOptions,
  spawnRemoteAgent,
  spawnUsage,
  watchSpawnExit,
} from "./spawn";
import { sessionsHidden } from "./tmux";
import { displayWidth, padToWidth, tilde } from "./tui";

const usage = `usage: kiln msg list [--json]          the sessions you can message
       kiln msg send <name|@peer|--all> <text|-> [--as <@peer>] [--json]
                                   message one session or peer, or every other session; - reads stdin
       kiln msg inbox [--as <@peer>] [--json] [--peek] [--wait <seconds>]
                                   read the messages kiln could not deliver to you
       kiln msg ack <message-id...> [--as <@peer>]
                                   acknowledge messages after forwarding them
       kiln msg handoff <receipt> [--json]  read the first acknowledgment for a Codex handoff
       kiln msg interrupt <name> [--json]  stop the session's turn in progress; follow with send to redirect it
       kiln msg view <name> [--json] [--cursor <cursor>]
                                   read a session transcript page
       kiln msg whoami [--json]        your own name and, in JSON, sessions Kiln replaced on quota failover
       ${spawnUsage.slice("usage: ".length)}`;

/** The configured device a `device/agent:id` name points at. */
function namedRemote(name: string, settings = loadSettings()): Remote | undefined {
  return isRemoteName(name) ? settings.remotes.find((remote) => name.startsWith(`${remote.name}/`)) : undefined;
}

/** The sessions that can be written to, and why a running one may be absent from them. */
async function observe(
  name?: string,
  everywhere = false,
): Promise<Pick<Discovered, "sessions" | "missing" | "problem">> {
  // A process that cannot see the sessions would list none and call each one gone, so it says why instead.
  const hidden = await sessionsHidden();
  if (hidden) throw new Error(hidden);
  // Kitty windows are only for focusing; a message never goes through one.
  const settings = loadSettings();
  const named = name === undefined ? undefined : namedRemote(name, settings);
  const remotes = everywhere ? settings.remotes : named ? [named] : [];
  const found = await discovery(undefined, 20_000)({ kitty: false, remotes });
  return { sessions: found.sessions.filter(reachable), missing: found.missing, problem: found.problem };
}

const sessions = async () => (await observe()).sessions;

/**
 * A single recipient: locally first, then by bare full name on configured remotes, then (with `peers`) the
 * `@computer:name` peer that last wrote from it. A session comes with the session list containing it, for `flush`.
 */
async function locate(
  name: string,
  { peers = false, skipRemotes = false }: { peers?: boolean; skipRemotes?: boolean } = {},
): Promise<{ session?: Session; peer?: string; sessions: Session[] }> {
  const local = await observe(name);
  try {
    return { session: findRecipient(local.sessions, name, undefined, local.missing), sessions: local.sessions };
  } catch (error) {
    if (!isFullName(name)) throw error;
    if (!skipRemotes && loadSettings().remotes.length > 0) {
      let listed: Session[] | undefined;
      try {
        listed = (await observe(undefined, true)).sessions;
      } catch {
        // A failed remote listing still falls through to awaySender.
      }
      if (listed) {
        const matches = listed.filter((session) => session.remote?.name === name);
        if (matches.length > 1)
          throw new Error(`${name} matches ${matches.map(sessionIdentity).join(", ")}; give device/name`);
        if (matches[0]) return { session: matches[0], sessions: listed };
      }
    }
    const away = peers ? awaySender(name) : undefined;
    if (away) return { peer: away, sessions: local.sessions };
    throw error;
  }
}

/**
 * A send from a process that cannot see the sessions, such as a spawned child in its agent's sandbox. Delivery needs
 * discovery, which only kiln outside the sandbox can do, so the message waits on disk for it. A spawned child leaves it
 * in the outbox its spawn granted, where its exit watcher resolves the name and relays it as from that child. Any other
 * caller posts to the mailbox, which kiln's list and phone server deliver from, and there only a full name finds anyone.
 */
function queueUnseen(
  hidden: string,
  name: string | undefined,
  body: string,
  me: string | undefined,
  outbox = process.env.KILN_OUTBOX,
): { to: string; delivered: false; reason: string } {
  if (name === undefined) throw new Error(`${hidden}; name the recipient, and kiln delivers it from outside`);
  if (name === me) throw new Error("you cannot message yourself");
  // The outbox's relay finds an away sender itself: this sandbox cannot open the mailbox.
  if (outbox) writeOutbox(outbox, name, body);
  else if (isFullName(name) || isRemoteName(name) || isPeer(name)) post(me ?? terminal, awaySender(name) ?? name, body);
  else
    throw new Error(
      `${hidden}; name the recipient in full, as agent:id or device/agent:id, and kiln delivers it from outside`,
    );
  return { to: name, delivered: false, reason: "this sandbox hides the sessions, so kiln delivers it from outside" };
}

function delivery(session: Session): string {
  const way = route(session);
  if ("push" in way) return "now";
  return "wait" in way ? `when idle (${way.wait})` : "inbox" in way ? `inbox (${way.inbox})` : `none (${way.refused})`;
}

/** Any session by its full name, or a running one by any of its names. */
async function transcriptReader(name: string): Promise<(cursor?: string) => Page | Promise<Page>> {
  const remote = namedRemote(name);
  // The device holds the transcript, and also finds a conversation that has ended there.
  if (remote) return (cursor) => remoteConversation(remote, name.slice(remote.name.length + 1), cursor);
  const named = namedConversationReader(name);
  if (named) return named;
  const { session } = await locate(name);
  if (!session) throw new Error(`no running session is called ${name}; run kiln msg list`);
  if (session.remote) {
    const { device, name: remoteName } = session.remote;
    return (cursor) => remoteConversation(device, remoteName, cursor);
  }
  const reader = conversationReader(session);
  if (!reader) throw new Error("this session has no readable transcript");
  return reader;
}

/** Whether the calling agent is a headless `codex exec` run, which reads only its brief and so never receives a reply. */
function callerIsCodexExec(): boolean {
  const ancestor = agentAncestor();
  if (ancestor?.agent !== "codex") return false;
  try {
    return isCodexExec(readFileSync(`/proc/${ancestor.pid}/cmdline`, "utf8").split("\0"));
  } catch {
    return false;
  }
}

export async function runMsgCli(args: string[]): Promise<void> {
  const [first] = args;
  if (first === "spawn") {
    // A peer named with --as is the parent, so a program outside kiln hears the child's exit in its own mailbox.
    // Otherwise the calling session is; outside an agent session (a timer, a person's shell) the child has no parent.
    const settings = loadSettings();
    const { as, json, ...options } = spawnOptions(args.slice(1), process.cwd(), settings);
    const target = options.resume ? undefined : remoteDirectory(settings, options.dir);
    const parent = as === undefined ? (target ? undefined : callerIdentity()) : peerName(as);
    if (as === undefined && !target && callerIsCodexExec())
      console.error(
        "kiln: you are a headless codex exec run, which reads only its brief, so this child's reply cannot reach you. " +
          "Have it write its answer to a file you read once it exits.",
      );
    const name = target ? await spawnRemoteAgent(options, target, parent) : await spawnAgent(options, parent);
    console.log(json ? JSON.stringify({ name, directory: options.dir, parent: parent ?? null }, null, 2) : name);
    return;
  }
  // The pane-died hook reports exits promptly. A detached watcher covers missed hooks; both retry receipt storage
  // and sweep dead panes with no saved record (#399).
  if (first === "exit" || first === "watch") {
    const [, name, child = "", parent = "", run = ""] = args;
    try {
      if (name && (first === "watch" || (await reportSpawnExit(name, child, parent, run)) === "retry"))
        await watchSpawnExit(name, child, parent, run);
    } finally {
      await reapUnclaimed();
    }
    return;
  }
  // The server's pane-exited hook, which `start` sets, calls this when the process in a pane without an exit hook exits.
  if (first === "closed") {
    const [, pane, server] = args;
    if (pane) recordClosed(pane, Number(server));
    return;
  }

  // Older versions wrapped a spawned OpenCode run with this; keep it working for one already running.
  if (first === "archive") {
    const child = args[1] ?? "";
    const separator = child.indexOf(":");
    if (separator > 0 && child.slice(0, separator) === "opencode")
      await archiveOpencodeSession(child.slice(separator + 1));
    return;
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      all: { type: "boolean" },
      as: { type: "string" },
      peek: { type: "boolean" },
      wait: { type: "string" },
      cursor: { type: "string" },
      // Another kiln passes on the words of a person at a phone paired with it. Not in the usage: agents cannot use it.
      phone: { type: "string" },
    },
  });
  const [command, ...rest] = positionals;
  const as = values.as === undefined ? undefined : peerName(values.as);
  const me = as ?? callerIdentity();
  if (values.phone !== undefined && (command !== "send" || me || agentAncestor()))
    throw new Error("--phone is for another computer's kiln passing on a message from its paired phone");
  const from = values.phone === undefined ? (me ?? terminal) : phoneSender(values.phone);
  switch (command) {
    case "whoami":
      if (rest.length || values.all || as) break;
      if (!me) throw new Error("this shell does not belong to an agent session");
      console.log(values.json ? JSON.stringify({ name: me, replacedSessions: callerReplacedSessions(me) }) : me);
      return;
    case "list": {
      if (rest.length || values.all || as) break;
      const { sessions: found, problem } = await observe(undefined, true);
      if (problem) console.error(problem);
      const parents = treeParents(found);
      const depth = (session: Session): number => {
        let levels = 0;
        const seen = new Set<Session>([session]);
        for (let parent = parents.get(session); parent && !seen.has(parent); parent = parents.get(parent)) {
          seen.add(parent);
          levels++;
        }
        return levels;
      };
      const rows = found.map((session) => {
        const parent = parents.get(session);
        return {
          name: sessionIdentity(session),
          aliases: session.remote ? [...sessionAliases(session), session.remote.name] : sessionAliases(session),
          agent: session.agent,
          computer: sessionComputer(session),
          title: session.title,
          directory: sessionDirectory(session),
          activity: session.activity,
          turnEnded: session.turnEnded ?? false,
          paused: session.paused ?? false,
          offlineSince: session.remote?.offlineSince ?? null,
          delivery: delivery(session),
          you: me !== undefined && (sessionIdentity(session) === me || sessionAliases(session).includes(me)),
          parent: parent ? sessionIdentity(parent) : null,
          depth: depth(session),
        };
      });
      if (values.json) console.log(JSON.stringify(rows, null, 2));
      else {
        const showComputer = loadSettings().remotes.length > 0 || found.some((session) => session.remote);
        const computerWidth = Math.max(0, ...rows.map((row) => displayWidth(row.computer ?? "")));
        for (const row of rows) {
          // Claude counts a turn that ended with a background shell or subagent still running as working.
          const status =
            row.offlineSince !== null
              ? "offline"
              : row.paused
                ? "paused"
                : row.turnEnded
                  ? `${row.activity}, turn ended`
                  : (row.activity ?? "unknown");
          console.log(
            [
              `${"  ".repeat(row.depth)}${row.name}${row.you ? " (you)" : ""}`,
              agentName(row.agent),
              ...(showComputer ? [padToWidth(row.computer ?? "", computerWidth)] : []),
              status,
              tilde(row.directory),
              row.title ?? "",
              `delivery: ${row.delivery}`,
            ].join("  "),
          );
        }
      }
      return;
    }
    case "send": {
      if (values.peek || values.wait !== undefined || values.cursor !== undefined) break;
      const [name, text] = values.all ? [undefined, rest[0]] : rest;
      if (rest.length !== (values.all ? 1 : 2) || text === undefined) break;
      const body = (text === "-" ? await Bun.stdin.text() : text).trim();
      if (!body) throw new Error("the message is empty");
      const box = name && handoffBox(name);
      if (box) {
        const outbox = process.env.KILN_OUTBOX;
        if (as || !outbox || process.env.KILN_HANDOFF_RECEIPT !== name)
          throw new Error("only the Codex successor can acknowledge this handoff from its outbox");
        writeOutbox(outbox, name, body);
        const reason = "the host relay records the handoff receipt";
        console.log(
          values.json ? JSON.stringify([{ to: name, delivered: false, reason }]) : `${name}: queued; ${reason}`,
        );
        return;
      }
      // A peer is not in the roster, so it is never typed into: the message waits in its mailbox.
      const peer = name !== undefined && isPeer(name) ? peerName(name) : undefined;
      if (peer !== undefined && peer === me) throw new Error("you cannot message yourself");
      // A bare `@computer` looks like a way to reach that computer, but no kiln there reads it: it collects only the
      // reply addresses of its own sessions, so such a message would wait forever.
      const computerSessions = peer !== undefined && !peer.includes(":") ? awaySessionsOf(peer.slice(1)) : [];
      if (computerSessions.length)
        throw new Error(
          `${peer} names a computer, not a session or peer, and nothing there reads it. Message one of its sessions that has written here: ${computerSessions.join(", ")}`,
        );
      // A peer needs no discovery, but a sandboxed child cannot write the mailbox: it leaves the message in its outbox.
      const hidden = peer === undefined || process.env.KILN_OUTBOX ? await sessionsHidden() : undefined;
      if (hidden) {
        const result = queueUnseen(hidden, name, body, me);
        console.log(values.json ? JSON.stringify([result], null, 2) : `${result.to}: queued; ${result.reason}.`);
        return;
      }
      // Another kiln passed this on to a session here; a miss is its answer, not a reason to pass it on again.
      const passedOn = values.phone !== undefined || (as !== undefined && isAway(as));
      const located: Awaited<ReturnType<typeof locate>> =
        peer !== undefined
          ? { peer, sessions: [] }
          : name === undefined
            ? { sessions: await sessions() }
            : await locate(name, { peers: !passedOn, skipRemotes: passedOn });
      const { peer: peerTarget, sessions: found } = located;
      const candidates = located.session ? [located.session] : name === undefined ? found : [];
      const chosen = candidates.filter((session) => sessionIdentity(session) !== me);
      if (peerTarget !== undefined && peerTarget === me) throw new Error("you cannot message yourself");
      // A message that no transport can ever hand to a run is refused, not queued for a reader that never comes.
      const refusals = chosen.flatMap((session) => {
        const way = route(session, undefined, from);
        return "refused" in way
          ? [{ to: sessionIdentity(session), delivered: false as const, reason: way.refused }]
          : [];
      });
      const [only] = refusals;
      if (name !== undefined && only)
        throw new Error(
          `${only.to} cannot receive messages: ${only.reason}. Its exit report reaches its parent when it ends; resume it then to continue`,
        );
      // The kiln that passed it on keeps it and tries again, since none may be running here to deliver it later.
      const [target] = chosen;
      const reason = values.phone !== undefined && target ? heldBecause(target, undefined, from) : undefined;
      if (target && reason) {
        console.log(JSON.stringify([{ to: sessionIdentity(target), delivered: false, held: true, reason }]));
        return;
      }
      const recipients =
        peerTarget !== undefined
          ? [peerTarget]
          : chosen.map(sessionIdentity).filter((recipient) => !refusals.some((refusal) => refusal.to === recipient));
      if (!recipients.length && !refusals.length) throw new Error("there is no other session to message");
      const sent = recipients.map((recipient) => post(from, recipient, body));
      const outcomes = peerTarget === undefined ? await flush(found, { recipients: new Set(recipients) }) : [];
      const results = sent.map((message) => {
        const outcome = outcomes.find((item) => item.message.id === message.id);
        if (isPeer(message.to))
          return {
            to: message.to,
            delivered: false,
            reason: isAway(message.to)
              ? "queued; its computer collects it while kiln runs there"
              : "it is not a running session; it reads the message with kiln msg inbox",
          };
        return outcome && !outcome.delivered
          ? { to: message.to, delivered: false, reason: outcome.reason }
          : { to: message.to, delivered: true, reason: undefined };
      });
      if (values.json) console.log(JSON.stringify([...results, ...refusals], null, 2));
      else {
        for (const result of results)
          console.log(
            result.delivered
              ? `${result.to}: delivered`
              : isPeer(result.to)
                ? isAway(result.to)
                  ? `${result.to}: queued; its computer collects it while kiln runs there`
                  : `${result.to}: queued; read with kiln msg inbox --as ${result.to}`
                : `${result.to}: queued; ${result.reason}. It is delivered when that changes, or read with kiln msg inbox.`,
          );
        for (const refusal of refusals) console.log(`${refusal.to}: not sent; ${refusal.reason}`);
      }
      return;
    }
    case "inbox": {
      if (rest.length || values.all || values.cursor !== undefined) break;
      if (!me)
        throw new Error("this shell does not belong to an agent session, so it has no inbox; name a peer with --as");
      const waitSeconds = values.wait === undefined ? 0 : Number(values.wait);
      if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 300)
        throw new Error("--wait must be 0 to 300 seconds");
      const deadline = Date.now() + waitSeconds * 1000;
      // Other sessions write the mailbox too; a waiting inbox rides out a busy database until its own deadline.
      const read = () => {
        try {
          return values.peek ? peekUnread(me) : takeUnread(me);
        } catch (error) {
          if (Date.now() < deadline && (error as { code?: string }).code === "SQLITE_BUSY") return [];
          throw error;
        }
      };
      let messages = read();
      const sources = messages.length
        ? []
        : loadSettings().remotes.filter((remote) => sendersTo(`${remote.name}/`).includes(me));
      if (sources.length && !waitSeconds) {
        await collectReplies(sources, [me]);
        messages = read();
      }
      while (!messages.length && Date.now() < deadline) {
        for (const remote of sources) collectInBackground(remote, [me]);
        await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
        messages = read();
      }
      const found = messages.length && !values.json ? await sessions() : [];
      const sender = (from: string) => found.find((session) => sessionIdentity(session) === from);
      if (values.json) console.log(JSON.stringify(messages, null, 2));
      else if (!messages.length) console.log("no new messages");
      else console.log(messages.map((message) => frame(message, sender(message.from))).join("\n\n---\n\n"));
      return;
    }
    case "handoff": {
      const [peer] = rest;
      if (
        rest.length !== 1 ||
        values.all ||
        values.peek ||
        as ||
        values.wait !== undefined ||
        values.cursor !== undefined
      )
        break;
      if (!handoffBox(peer)) throw new Error("expected the handoff receipt address from the launch notice");
      const receipt = handoffReceipt(peer);
      console.log(
        values.json
          ? JSON.stringify(receipt ?? null)
          : receipt
            ? `${receipt.from}\n${receipt.body}`
            : "Continuation unconfirmed. No handoff receipt found.",
      );
      return;
    }
    case "ack": {
      if (
        !rest.length ||
        values.all ||
        values.json ||
        values.peek ||
        values.wait !== undefined ||
        values.cursor !== undefined
      )
        break;
      if (!me) throw new Error("this shell does not belong to an agent session; name a peer with --as");
      console.log(acknowledge(me, rest));
      return;
    }
    case "interrupt": {
      if (
        rest.length !== 1 ||
        values.all ||
        values.peek ||
        values.wait !== undefined ||
        values.cursor !== undefined ||
        as
      )
        break;
      const { session } = await locate(rest[0]);
      if (!session) throw new Error(`no running session is called ${rest[0]}; run kiln msg list`);
      const name = sessionIdentity(session);
      if (name === me) throw new Error("you cannot interrupt yourself");
      const stopped = await interrupt(session);
      if (values.json) console.log(JSON.stringify({ name, interrupted: stopped }));
      else console.log(stopped ? `${name}: interrupted` : `${name}: not working, nothing to interrupt`);
      return;
    }
    case "view": {
      if (rest.length !== 1 || values.all || values.peek || values.wait !== undefined || as) break;
      const page = await (await transcriptReader(rest[0]))(values.cursor);
      if (values.json) console.log(JSON.stringify(page, null, 2));
      else
        for (const item of page.items)
          console.log(`${item.kind}: ${item.kind === "tool" ? `${item.tool} ${item.text}` : item.text}`);
      return;
    }
  }
  throw new Error(usage);
}
