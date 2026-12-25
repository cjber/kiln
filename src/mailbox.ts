import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isFullName } from "./sessions";

/** A note from one session to another. `from` and `to` are `sessionIdentity` names; a person at a shell is `terminal`. */
export type Message = {
  id: string;
  from: string;
  to: string;
  body: string;
  createdAt: number;
  /** Typed into the recipient as a prompt. */
  deliveredAt?: number;
  /** Read with `kiln msg inbox`. */
  readAt?: number;
  /** A delivery failed in a way that may still have reached the agent, so it is left for the inbox, never sent twice. */
  failedAt?: number;
};

/** A message nobody delivered or read in this long is dropped: its sender has long moved on. */
const keepMs = 7 * 24 * 60 * 60 * 1000;
/** Two agents replying to each other forever stop here. */
export const sendLimit = { count: 20, perMs: 10 * 60 * 1000 };

export const mailboxPath = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "kiln", "mailbox.sqlite");

/** A peer is a mailbox identity that is not a running session, named with a leading `@`. */
const PEER = /^@[A-Za-z0-9._:-]{1,63}$/;

/**
 * A sender or recipient that is not one of kiln's sessions.
 *
 * `--as` exists so a program outside kiln (a Nebula agent, the CLI) can hold a
 * mailbox of its own: it sends as `@name`, a session answers it with
 * `kiln msg send @name`, and reads the answer with `kiln msg inbox --as @name`.
 * The leading `@` is what keeps an override from impersonating a session, whose
 * names have no `@`.
 */
export function peerName(raw: string): string {
  if (!PEER.test(raw))
    throw new Error(`a peer is @ followed by letters, digits, ".", "_", ":" or "-" (at most 64); got ${raw}`);
  return raw;
}

/** Whether a name addresses a mailbox peer rather than a running session. */
export function isPeer(name: string): boolean {
  return name.startsWith("@");
}

/** A receipt address names a handoff across successive Codex runs. */
export function handoffBox(peer: string): string | undefined {
  return /^@handoff:(codex-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(peer)?.[1];
}

/** Only the host relay supplies the authorized address and sender. The child supplies the scope and next action. */
export function recordHandoffReceipt(
  authorized: string,
  from: string,
  to: string,
  body: string,
  path = mailboxPath(),
  now = Date.now(),
): Message | undefined {
  const box = handoffBox(to);
  if (!box || authorized !== to || !from.startsWith("codex:") || !body.trim()) return undefined;
  const receipt = post(from, to, body, path, now, `handoff:${box}`);
  // A receipt is read by id; it never waits for delivery to a peer.
  claim(receipt.id, path, now);
  return receipt;
}

/** Ordinary mail to the same address is not a receipt. Keep the same retention as the mailbox. */
export function handoffReceipt(peer: string, path = mailboxPath(), now = Date.now()): Message | undefined {
  const box = handoffBox(peer);
  const receipt = box && posted(`handoff:${box}`, path);
  if (receipt && receipt.to === peer && receipt.from.startsWith("codex:") && receipt.createdAt >= now - keepMs)
    return receipt;
}

/**
 * Where a spawned child leaves messages it sends from a sandbox that hides the sessions. Kiln grants the child this one
 * directory and its spawn's exit watcher, outside the sandbox, relays each file into the mailbox as from that child, so
 * the child never needs write access to the mailbox itself or a way to name another sender.
 */
export const outboxPath = (pane: string) => join(dirname(mailboxPath()), "outbox", pane);

/** Leave a message in an outbox; the relay reads only `.json` files, so it never sees one half written. */
export function writeOutbox(directory: string, to: string, body: string): void {
  const name = `${Date.now()}-${crypto.randomUUID()}`;
  writeFileSync(join(directory, `${name}.tmp`), JSON.stringify({ to, body }), { mode: 0o600, flag: "wx" });
  renameSync(join(directory, `${name}.tmp`), join(directory, `${name}.json`));
}

const databases = new Map<string, Database>();

/**
 * The list, the phone server and every `kiln msg` share this file, so each change is one statement or an immediate
 * transaction. The busy wait is set first, so even the journal mode waits out another process's write.
 */
function open(path: string): Database {
  let db = databases.get(path);
  if (!db) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    db = new Database(path, { create: true, strict: true });
    chmodSync(path, 0o600);
    db.exec(
      'PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, "from" TEXT NOT NULL, "to" TEXT NOT NULL, body TEXT NOT NULL, createdAt REAL NOT NULL, deliveredAt REAL, readAt REAL, failedAt REAL);',
    );
    databases.set(path, db);
  }
  return db;
}

type Row = { [Field in keyof Required<Message>]: Message[Field] | null };
const message = (row: Row): Message => ({
  ...(row as Message),
  deliveredAt: row.deliveredAt ?? undefined,
  readAt: row.readAt ?? undefined,
  failedAt: row.failedAt ?? undefined,
});

export function post(
  from: string,
  to: string,
  body: string,
  path = mailboxPath(),
  now = Date.now(),
  id: string = crypto.randomUUID(),
): Message {
  const db = open(path);
  // Immediate, so two senders cannot both count 19 and both insert.
  return db
    .transaction(() => {
      // A retry of a message already posted under its id is the same message, not a second one.
      const posted = db.query<Row, [string]>("SELECT * FROM messages WHERE id = ?").get(id);
      if (posted) return message(posted);
      const { sent } = db
        .query<{ sent: number }, [string, string, number]>(
          'SELECT count(*) AS sent FROM messages WHERE "from" = ? AND "to" = ? AND createdAt > ?',
        )
        .get(from, to, now - sendLimit.perMs) ?? { sent: 0 };
      if (sent >= sendLimit.count)
        throw new Error(`${sendLimit.count} messages to ${to} in ten minutes; wait before sending more`);
      const created = { id, from, to, body, createdAt: now };
      db.query('INSERT INTO messages (id, "from", "to", body, createdAt) VALUES (?, ?, ?, ?, ?)').run(
        created.id,
        from,
        to,
        body,
        now,
      );
      return created;
    })
    .immediate();
}

/** Messages nobody has delivered or read yet, oldest first, after dropping expired ones. */
export function pending(path = mailboxPath(), now = Date.now()): Message[] {
  // The list and the phone server call this every refresh; with no mailbox there is nothing to create.
  if (!existsSync(path)) return [];
  const db = open(path);
  db.query("DELETE FROM messages WHERE createdAt < ?").run(now - keepMs);
  return db
    .query<Row, []>(
      "SELECT * FROM messages WHERE deliveredAt IS NULL AND readAt IS NULL AND failedAt IS NULL ORDER BY createdAt",
    )
    .all()
    .map(message);
}

/** Only one of the list, the phone server or a `kiln msg` delivers a message, whichever claims it first. */
export function claim(id: string, path = mailboxPath(), now = Date.now()): boolean {
  return (
    open(path)
      .query(
        "UPDATE messages SET deliveredAt = ? WHERE id = ? AND deliveredAt IS NULL AND readAt IS NULL AND failedAt IS NULL",
      )
      .run(now, id).changes === 1
  );
}

/**
 * A delivery that did not happen. One kiln refused before sending goes back to waiting; one that failed on the way
 * may have arrived, so it stays for the recipient's inbox rather than risk a second copy.
 */
export function release(id: string, sent: boolean, path = mailboxPath(), now = Date.now()): void {
  open(path)
    .query("UPDATE messages SET deliveredAt = NULL, failedAt = ? WHERE id = ?")
    .run(sent ? now : null, id);
}

/** One message by its id, whatever has become of it. */
export function posted(id: string, path = mailboxPath()): Message | undefined {
  if (!existsSync(path)) return undefined;
  const row = open(path).query<Row, [string]>("SELECT * FROM messages WHERE id = ?").get(id);
  return row ? message(row) : undefined;
}

/** The latest message one sender posted, whatever has become of it. */
export function lastFrom(from: string, path = mailboxPath()): Message | undefined {
  if (!existsSync(path)) return undefined;
  const row = open(path)
    .query<Row, [string]>('SELECT * FROM messages WHERE "from" = ? ORDER BY createdAt DESC LIMIT 1')
    .get(from);
  return row ? message(row) : undefined;
}

/** Who wrote since `since` to a recipient starting with `prefix`, matched literally, never as a LIKE pattern. */
export function sendersTo(prefix: string, path = mailboxPath(), since = 0): string[] {
  if (!existsSync(path)) return [];
  return open(path)
    .query<{ from: string }, [number, string, number]>(
      'SELECT DISTINCT "from" FROM messages WHERE substr("to", 1, ?) = ? AND createdAt >= ? ORDER BY "from"',
    )
    .all(prefix.length, prefix, since)
    .map((row) => row.from);
}

/** Whether a peer writes from another computer, as `@computer:name`, so that computer collects what is sent to it. */
export const isAway = (peer: string): boolean => /^@[\w.-]+:/.test(peer) && !handoffBox(peer);

/** The session behind an `@computer:agent:id` peer, the address a session on another computer writes from. */
function awayName(peer: string): string | undefined {
  const name = /^@[\w.-]+:(.+)$/.exec(peer)?.[1];
  return name && isFullName(name) ? name : undefined;
}

/** The `@computer:agent:id` addresses sessions on `computer` have written here from, the latest writer first. */
export function awaySessionsOf(computer: string, path = mailboxPath()): string[] {
  if (!existsSync(path)) return [];
  const prefix = `@${computer}:`;
  return open(path)
    .query<{ from: string }, [number, string]>(
      'SELECT "from" FROM messages WHERE substr("from", 1, ?) = ? GROUP BY "from" ORDER BY max(createdAt) DESC',
    )
    .all(prefix.length, prefix)
    .map((row) => row.from)
    .filter((from) => awayName(from) !== undefined);
}

/**
 * Why a bare `@computer` peer reaches nobody, when sessions on that computer have written here. A computer collects only
 * its own sessions' reply addresses, so mail to the bare name would wait forever.
 */
export function computerRefusal(peer: string, path = mailboxPath()): string | undefined {
  const sessions = peer.includes(":") ? [] : awaySessionsOf(peer.slice(1), path);
  if (sessions.length)
    return `${peer} names a computer, not a session or peer, and nothing there reads it. Message one of its sessions that has written here: ${sessions.join(", ")}`;
}

/**
 * The address a session on another computer last wrote here from, by its full name. One that has since written under
 * its plain name has moved to this computer, so it has no such address.
 */
export function awaySender(name: string, path = mailboxPath()): string | undefined {
  if (!existsSync(path)) return undefined;
  const latest = open(path)
    .query<{ from: string }, [string]>(
      'SELECT "from" FROM messages WHERE substr("from", 1, 1) = \'@\' OR "from" = ? ORDER BY createdAt DESC, rowid DESC',
    )
    .all(name)
    .find(({ from }) => from === name || awayName(from) === name)?.from;
  return latest === name ? undefined : latest;
}

/** Whether one sender has posted to one recipient at or after `since`, whatever has become of the message. */
export function sentSince(from: string, to: string, since: number, path = mailboxPath()): boolean {
  if (!existsSync(path)) return false;
  return !!open(path)
    .query<{ found: number }, [string, string, number]>(
      'SELECT 1 AS found FROM messages WHERE "from" = ? AND "to" = ? AND createdAt >= ? LIMIT 1',
    )
    .get(from, to, since);
}

/** The recipient's undelivered messages, marked read as they are handed over. */
export function takeUnread(to: string, path = mailboxPath(), now = Date.now()): Message[] {
  // A waiting inbox reads every 100 ms; only a read that finds mail takes the write lock, so idle waiters never contend.
  if (!peekUnread(to, path).length) return [];
  const db = open(path);
  // Immediate: a deferred read that then writes cannot wait for another writer, so SQLite fails it at once as locked.
  return db
    .transaction(() => {
      const rows = db
        .query<Row, [string]>(
          'SELECT * FROM messages WHERE "to" = ? AND deliveredAt IS NULL AND readAt IS NULL ORDER BY createdAt',
        )
        .all(to);
      db.query('UPDATE messages SET readAt = ? WHERE "to" = ? AND deliveredAt IS NULL AND readAt IS NULL').run(now, to);
      return rows.map((row) => ({ ...message(row), readAt: now }));
    })
    .immediate();
}

/**
 * Messages to `to` posted after mailbox position `after` (a row id; 0 is the start), whatever has become of them, with
 * each one's position, oldest first. `end` is the newest position in the mailbox, to read on from next time.
 */
export function addressedAfter(
  to: string,
  after: number,
  path = mailboxPath(),
): { messages: (Message & { position: number })[]; end: number } {
  if (!existsSync(path)) return { messages: [], end: after };
  const db = open(path);
  const { end } = db.query<{ end: number | null }, []>("SELECT max(rowid) AS end FROM messages").get() ?? { end: null };
  // Row ids count on from the newest row, so they only fall back when expiry emptied the table: read it all again.
  const from = (end ?? 0) < after ? 0 : after;
  const rows = db
    .query<Row & { position: number }, [string, number]>(
      'SELECT rowid AS position, * FROM messages WHERE "to" = ? AND rowid > ? ORDER BY rowid',
    )
    .all(to, from);
  return { messages: rows.map((row) => ({ ...message(row), position: row.position })), end: end ?? 0 };
}

/** Read pending messages without acknowledging them. The caller must ack each id after forwarding it. */
export function peekUnread(to: string, path = mailboxPath()): Message[] {
  if (!existsSync(path)) return [];
  return open(path)
    .query<Row, [string]>(
      'SELECT * FROM messages WHERE "to" = ? AND deliveredAt IS NULL AND readAt IS NULL ORDER BY createdAt',
    )
    .all(to)
    .map(message);
}

/** Acknowledge only messages owned by the recipient, leaving other mailboxes untouched. */
export function acknowledge(to: string, ids: readonly string[], path = mailboxPath(), now = Date.now()): number {
  if (!ids.length || !existsSync(path)) return 0;
  const db = open(path);
  return db
    .transaction(() => {
      let count = 0;
      for (const id of ids)
        count += db
          .query('UPDATE messages SET readAt = ? WHERE id = ? AND "to" = ? AND deliveredAt IS NULL AND readAt IS NULL')
          .run(now, id, to).changes;
      return count;
    })
    .immediate();
}
