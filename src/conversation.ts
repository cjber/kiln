import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { agyConversationReader } from "./agy-conversation";
import { claudeConfigDir, claudeTranscript } from "./claude-inbox";
import { museConversationReader } from "./muse-conversation";
import { type Remote, runRemote } from "./remotes";
import { present, type SharedFile, sentFiles, textFiles } from "./session-files";
import { type Agent, agents, type Session } from "./sessions";

/**
 * One line of a session as the phone draws it. `result` items attach to the `tool` item named by `of`. `files` are
 * the images and sent files the line names, which the phone shows under it.
 */
export type Item = (
  | { id: string; at?: number; kind: "you" | "agent" | "notice"; text: string }
  | { id: string; at?: number; kind: "tool"; tool: string; text: string }
  | { id: string; at?: number; kind: "result"; of: string; text: string; error: boolean }
) & { files?: SharedFile[] };

export type Page = {
  items: Item[];
  /** Pass back to read only what was appended; it names the file and the offset of its last complete line. */
  cursor: string;
  /** The items replace what the phone holds: a first read, or a transcript that was replaced or truncated. */
  reset: boolean;
};

/** A first read looks at most this far back, so a long transcript costs the same as a short one. */
const tailBytes = 2 * 1024 * 1024;
/** One call reads at most this much new text; the next call continues from the cursor. */
const stepBytes = 4 * 1024 * 1024;
const textLimit = 4_000;
const resultLines = 6;

export const clip = (text: string, limit = textLimit) => (text.length > limit ? `${text.slice(0, limit)}…` : text);

/** The one field that says what a tool call does: a command, a path, a pattern or a question. */
function summary(input: Record<string, unknown>): string {
  for (const key of ["description", "command", "file_path", "path", "pattern", "url", "query", "prompt", "skill"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return clip(value.trim(), 300);
  }
  return "";
}

const withFiles = <T extends Item>(item: T, files: SharedFile[]): T => (files.length ? { ...item, files } : item);

/** A line of text someone wrote, with the images it names. */
const said = (id: string, at: number | undefined, kind: "you" | "agent" | "notice", text: string): Item =>
  withFiles({ id, at, kind, text: clip(text.trim()) }, textFiles(text));

/** The files a tool call names: what a `SendUserFile` call sends, else image paths in any of its arguments. */
const callFiles = (tool: string, input: Record<string, unknown>) =>
  tool === "SendUserFile"
    ? sentFiles(input)
    : textFiles(
        Object.values(input)
          .filter((value) => typeof value === "string")
          .join("\n"),
      );

const contentText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n")
      : "";

/** A tool's output as the phone shows it, with the images it names, found before the text is cut short. */
function resultOf(content: unknown): { text: string; files?: SharedFile[] } {
  const raw = contentText(content);
  // Terminal colour codes would show as raw text on the phone.
  const lines = Bun.stripANSI(raw).trim().split("\n");
  const text = clip(lines.slice(0, resultLines).join("\n") + (lines.length > resultLines ? "\n…" : ""), 1_000);
  const files = textFiles(raw);
  return files.length ? { text, files } : { text };
}

/** A prompt Claude itself wrote into the turn (a task notification, a command's output) reads as a notice. */
function promptKind(record: Record<string, unknown>, text: string): "you" | "notice" | undefined {
  const origin = (record.origin as { kind?: unknown } | undefined)?.kind;
  // Claude records a message from another session as a meta prompt; it is part of the conversation all the same.
  if (record.isMeta === true) return origin === "peer" ? "notice" : undefined;
  if (origin === "human" || record.promptSource === "typed") return "you";
  if (origin !== undefined || record.promptSource === "system") return "notice";
  return text.trimStart().startsWith("<") ? "notice" : "you";
}

/** The items one transcript record holds; records that are not part of the conversation hold none. */
export function recordItems(record: Record<string, unknown>): Item[] {
  if (record.isSidechain === true) return [];
  const uuid = typeof record.uuid === "string" ? record.uuid : "";
  const parsed = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  const at = Number.isNaN(parsed) ? undefined : parsed;
  const message = record.message as { content?: unknown } | undefined;
  const content = message?.content;
  if (record.type === "user") {
    if (typeof content === "string") {
      const kind = promptKind(record, content);
      return kind && content.trim() ? [said(uuid, at, kind, content)] : [];
    }
    if (!Array.isArray(content)) return [];
    return content.flatMap((part, index): Item[] => {
      if (part?.type === "tool_result" && typeof part.tool_use_id === "string")
        return [
          {
            id: `${uuid}:${index}`,
            at,
            kind: "result",
            of: part.tool_use_id,
            ...resultOf(part.content),
            error: part.is_error === true,
          },
        ];
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
        const kind = promptKind(record, part.text);
        return kind ? [said(`${uuid}:${index}`, at, kind, part.text)] : [];
      }
      return [];
    });
  }
  if (record.type === "assistant" && Array.isArray(content))
    return content.flatMap((part, index): Item[] => {
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim())
        return [said(`${uuid}:${index}`, at, "agent", part.text)];
      if (part?.type === "tool_use" && typeof part.id === "string" && typeof part.name === "string")
        return [
          withFiles(
            { id: part.id, at, kind: "tool", tool: part.name, text: summary(part.input ?? {}) },
            callFiles(part.name, part.input ?? {}),
          ),
        ];
      return [];
    });
  return [];
}

function parseCursor(cursor: string | undefined): { inode: number; offset: number } | undefined {
  const match = cursor?.match(/^(\d+):(\d+)$/);
  return match ? { inode: Number(match[1]), offset: Number(match[2]) } : undefined;
}

/**
 * Read a JSONL transcript as phone items. With no cursor, or one for another file or past its end, it returns the
 * last `limit` items of the transcript's tail as a reset; with a cursor, only the complete lines appended since.
 */
export function readConversation(
  path: string,
  cursor?: string,
  limit = 200,
  toItems: (record: Record<string, unknown>) => Item[] = recordItems,
  appendLimit = Infinity,
): Page {
  const info = statSync(path);
  const from = cursor === "0" ? { inode: info.ino, offset: 0 } : parseCursor(cursor);
  const resume = from && from.inode === info.ino && from.offset <= info.size;
  let start = resume ? from.offset : Math.max(0, info.size - tailBytes);
  const end = Math.min(info.size, start + stepBytes);
  // Include the preceding byte so a cursor within an oversized record cannot parse its suffix as a message.
  const offset = Math.max(0, start - 1);
  const bytes = Buffer.alloc(end - offset);
  const fd = openSync(path, "r");
  try {
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(fd, bytes, read, bytes.length - read, offset + read);
      if (!count) break;
      read += count;
    }
  } finally {
    closeSync(fd);
  }
  let body = bytes.subarray(start - offset);
  if (start > 0 && bytes[0] !== 10) {
    const newline = body.indexOf(10);
    body = newline === -1 ? body.subarray(body.length) : body.subarray(newline + 1);
    start = end - body.length;
  }
  // Only complete lines are consumed; a line still being written is read on the next call.
  const items: Item[] = [];
  let consumed = 0;
  while (consumed < body.length) {
    const newline = body.indexOf(10, consumed);
    if (newline === -1) {
      // Retry incomplete lines at EOF. Skip a full buffer of a larger record in bounded reads.
      if (consumed === 0 && end < info.size) consumed = body.length;
      break;
    }
    const line = body.toString("utf8", consumed, newline);
    consumed = newline + 1;
    if (!line) continue;
    try {
      items.push(...toItems(JSON.parse(line)));
      if (resume && items.length >= appendLimit) break;
    } catch {
      // A malformed line holds nothing to show.
    }
  }
  return {
    items: resume ? items : items.slice(-limit),
    cursor: `${info.ino}:${start + consumed}`,
    reset: !resume,
  };
}

export const texts = (content: unknown, type: string): string[] =>
  typeof content === "string"
    ? [content]
    : Array.isArray(content)
      ? content.flatMap((part) => (part?.type === type && typeof part.text === "string" ? [part.text] : []))
      : [];

const timestamp = (value: unknown) => {
  const parsed = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : Number.NaN;
  return Number.isNaN(parsed) ? undefined : parsed;
};

/** Text Codex puts in front of the conversation: AGENTS.md, the environment, skill and plugin listings. */
const codexContext = (text: string) => /^\s*(<|# AGENTS\.md)/.test(text);

/** The command a Codex code-mode `exec` call runs, or the first line of the script. */
function codexScript(input: string): string {
  const command = input.match(/\bcmd:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  if (command)
    try {
      return clip(JSON.parse(`"${command}"`), 300);
    } catch {
      // A command with an escape JSON does not share is shown as written.
    }
  const patched = [...input.matchAll(/\*\*\* (?:Update|Add|Delete) File: ([^\n"\\]+)/g)].map((match) => match[1]);
  if (patched.length) return clip(`Edit ${patched.join(", ")}`, 300);
  return clip(input.trim().split("\n")[0] ?? "", 300);
}

function codexOutput(output: unknown): { text: string; files?: SharedFile[]; error: boolean } {
  let error = false;
  const parts = (typeof output === "string" ? [output] : texts(output, "input_text"))
    // Code mode wraps every result in a status header that says nothing about the command.
    .map((part) => part.replace(/^(Script completed\n)?(Wall time[^\n]*\n)?(Output:\n)?/, "").trim())
    .map((part) => {
      // A command run through code mode returns its chunk as JSON, with the output in `output`.
      try {
        const chunk = JSON.parse(part);
        if (typeof chunk?.output === "string") {
          error ||= typeof chunk.exit_code === "number" && chunk.exit_code !== 0;
          return chunk.output.trim();
        }
        if (chunk && typeof chunk === "object" && !Object.keys(chunk).length) return "";
      } catch {
        // Plain text, or a chunk Codex cut short.
      }
      return part;
    })
    .filter(Boolean);
  return { ...resultOf(parts.join("\n")), error };
}

/** The items one Codex rollout record holds. */
export function codexItems(record: Record<string, unknown>): Item[] {
  if (record.type !== "response_item") return [];
  const payload = (record.payload ?? {}) as Record<string, unknown>;
  const at = timestamp(record.timestamp);
  const id = typeof payload.id === "string" ? payload.id : `${record.timestamp}`;
  const call = typeof payload.call_id === "string" ? payload.call_id : undefined;
  switch (payload.type) {
    case "message":
      if (payload.role === "user")
        return texts(payload.content, "input_text")
          .filter((text) => text.trim() && !codexContext(text))
          .map((text, index) => said(`${id}:${index}`, at, "you", text));
      if (payload.role === "assistant")
        return texts(payload.content, "output_text")
          .filter((text) => text.trim())
          .map((text, index) => said(`${id}:${index}`, at, "agent", text));
      return [];
    case "function_call": {
      if (!call || typeof payload.name !== "string") return [];
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(String(payload.arguments));
      } catch {
        // Arguments that are not JSON leave the tool name alone.
      }
      return [
        withFiles(
          { id: call, at, kind: "tool", tool: payload.name, text: summary(input) },
          callFiles(payload.name, input),
        ),
      ];
    }
    case "custom_tool_call":
      if (!call || typeof payload.name !== "string") return [];
      return [
        withFiles(
          { id: call, at, kind: "tool", tool: payload.name, text: codexScript(String(payload.input ?? "")) },
          textFiles(String(payload.input ?? "")),
        ),
      ];
    case "function_call_output":
    case "custom_tool_call_output":
      return call ? [{ id: `${id}:result`, at, kind: "result", of: call, ...codexOutput(payload.output) }] : [];
    default:
      return [];
  }
}

/** The items one Pi session record holds. */
export function piItems(record: Record<string, unknown>): Item[] {
  if (record.type !== "message") return [];
  const message = (record.message ?? {}) as Record<string, unknown>;
  const at = timestamp(record.timestamp ?? message.timestamp);
  const id = typeof record.id === "string" ? record.id : `${at}`;
  if (message.role === "user")
    return texts(message.content, "text")
      .filter((text) => text.trim())
      .map((text, index) => said(`${id}:${index}`, at, "you", text));
  if (message.role === "assistant" && Array.isArray(message.content))
    return message.content.flatMap((part, index): Item[] => {
      if (part?.type === "text" && typeof part.text === "string" && part.text.trim())
        return [said(`${id}:${index}`, at, "agent", part.text)];
      if (part?.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string")
        return [
          withFiles(
            { id: part.id, at, kind: "tool", tool: part.name, text: summary(part.arguments ?? {}) },
            callFiles(part.name, part.arguments ?? {}),
          ),
        ];
      return [];
    });
  if (message.role === "toolResult" && typeof message.toolCallId === "string")
    return [
      {
        id: `${id}:result`,
        at,
        kind: "result",
        of: message.toolCallId,
        ...resultOf(message.content),
        error: message.isError === true,
      },
    ];
  return [];
}

/** The items one OpenCode message holds, or undefined while it is still being written. */
export function opencodeItems(id: string, type: string, data: Record<string, unknown>): Item[] | undefined {
  const time = (data.time ?? {}) as { created?: number; completed?: number };
  const at = timestamp(time.created);
  if (type === "user")
    return typeof data.text === "string" && data.text.trim()
      ? [withFiles({ id, at, kind: "you", text: clip(data.text.trim()) }, textFiles(data.text))]
      : [];
  if (type !== "assistant") return [];
  if (time.completed === undefined) return undefined;
  const content = Array.isArray(data.content) ? data.content : [];
  return content.flatMap((part, index): Item[] => {
    if (part?.type === "text" && typeof part.text === "string" && part.text.trim())
      return [said(`${id}:${index}`, at, "agent", part.text)];
    if (part?.type !== "tool" || typeof part.id !== "string" || typeof part.name !== "string") return [];
    const state = (part.state ?? {}) as {
      status?: string;
      input?: Record<string, unknown>;
      content?: unknown;
      error?: unknown;
    };
    const tool: Item = withFiles(
      { id: part.id, at, kind: "tool", tool: part.name, text: summary(state.input ?? {}) },
      callFiles(part.name, state.input ?? {}),
    );
    if (state.status === "error") {
      const error = state.error as { message?: unknown } | string | undefined;
      const text = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : "Failed";
      return [tool, { id: `${part.id}:result`, at, kind: "result", of: part.id, ...resultOf(text), error: true }];
    }
    if (state.status === "completed")
      return [
        tool,
        { id: `${part.id}:result`, at, kind: "result", of: part.id, ...resultOf(state.content), error: false },
      ];
    return [tool];
  });
}

/**
 * The parts OpenCode 2.5 and later store in `session_part`, by message, in order. Earlier versions kept them inline as
 * the message's `content`, and those rows have none here.
 */
export function messageParts(
  db: Database,
  session: string,
  rows: readonly { id: string; type: string }[],
): Map<string, unknown[]> {
  const parts = new Map<string, unknown[]>();
  const ids = rows.filter((row) => row.type === "assistant").map((row) => row.id);
  if (!ids.length || !db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_part'").get())
    return parts;
  // Chunked so a long session's first read stays under SQLite's limit on bound variables.
  const found: { message_id: string; data: string }[] = [];
  for (let start = 0; start < ids.length; start += 500) {
    const chunk = ids.slice(start, start + 500);
    found.push(
      ...db
        .query<{ message_id: string; data: string }, string[]>(
          `SELECT message_id, data FROM session_part WHERE session_id = ? AND message_id IN (${chunk.map(() => "?").join(", ")}) ORDER BY message_id, ordinal`,
        )
        .all(session, ...chunk),
    );
  }
  for (const { message_id, data } of found) {
    let part: unknown;
    try {
      part = JSON.parse(data);
    } catch {
      // A malformed part holds nothing to show.
      continue;
    }
    parts.set(message_id, [...(parts.get(message_id) ?? []), part]);
  }
  return parts;
}

/**
 * Read an OpenCode session from its database, from the message after `cursor` (its sequence number). A message still
 * being written ends the read, so it is read whole on a later call.
 */
export function readOpencodeConversation(path: string, session: string, cursor?: string, limit = 200): Page {
  const db = new Database(path, { readonly: true });
  try {
    const resume = cursor !== undefined && /^\d+$/.test(cursor);
    type Row = { seq: number; id: string; type: string; data: string };
    const rows = resume
      ? db
          .query<Row, [string, number]>(
            "SELECT seq, id, type, data FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT 500",
          )
          .all(session, Number(cursor))
      : db
          .query<Row, [string, number]>(
            "SELECT seq, id, type, data FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT ?",
          )
          .all(session, limit * 2)
          .reverse();
    const items: Item[] = [];
    let last = resume ? Number(cursor) : (rows[0]?.seq ?? 1) - 1;
    const parts = messageParts(db, session, rows);
    for (const row of rows) {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(row.data);
      } catch {
        // A malformed message holds nothing to show.
      }
      const stored = parts.get(row.id);
      if (stored) data.content = stored;
      const next = opencodeItems(row.id, row.type, data);
      if (!next) break;
      items.push(...next);
      last = row.seq;
    }
    return { items: resume ? items : items.slice(-limit), cursor: String(last), reset: !resume };
  } finally {
    db.close();
  }
}

const found = new Map<string, { path?: string; at: number }>();

/** A session file found by a glob, remembered while it exists; a miss is looked for again after half a minute. */
function sessionFile(root: string, pattern: string, now = Date.now()): string | undefined {
  const key = join(root, pattern);
  const known = found.get(key);
  if (known?.path && existsSync(known.path)) return known.path;
  if (known && !known.path && now - known.at < 30_000) return undefined;
  let path: string | undefined;
  try {
    for (const match of new Bun.Glob(pattern).scanSync({ cwd: root, absolute: true })) path = match;
  } catch {
    // A missing directory has no sessions.
  }
  found.set(key, { path, at: now });
  return path;
}

const dataHome = () => process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");

/** The database OpenCode keeps every session's messages in. */
export const opencodeDatabase = () => join(dataHome(), "opencode", "opencode.db");

/** The JSONL transcript a local Claude, Codex or Pi session writes, or undefined when it has none kiln can find. */
export function transcriptFile(
  session: Session,
  home?: string,
): { path: string; agent: "claude" | "codex" | "pi" } | undefined {
  const id = session.id;
  if (!id || session.remote || session.place.kind === "cloud") return undefined;
  // An id becomes part of a glob, so only the characters provider ids use are accepted.
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
  let path: string | undefined;
  switch (session.agent) {
    case "claude":
      path = claudeTranscript(session.cwd, id);
      break;
    case "codex":
      path = sessionFile(
        join(home ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions"),
        // The timestamp before the id has a fixed width, so a suffix of a longer id cannot match.
        `*/*/*/rollout-????-??-??T??-??-??-${id}.jsonl`,
      );
      break;
    case "pi":
      path = sessionFile(
        join(home ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "sessions"),
        `*/*_${id}.jsonl`,
      );
      break;
    default:
      return undefined;
  }
  return path ? { path, agent: session.agent } : undefined;
}

/** Where a session's conversation is read from, and the cursor that reads it from its first record. */
type Source = { key: string; read: (cursor?: string) => Page; start: () => string };

function conversationSource(session: Session): Source | undefined {
  if (session.remote) return undefined;
  if (session.agent === "opencode") {
    if (!session.id || session.place.kind === "cloud" || !/^[A-Za-z0-9_-]+$/.test(session.id)) return undefined;
    const path = opencodeDatabase();
    const id = session.id;
    if (!existsSync(path)) return undefined;
    return { key: `opencode:${id}`, read: (cursor) => readOpencodeConversation(path, id, cursor), start: () => "0" };
  }
  const file = transcriptFile(session);
  if (!file) return undefined;
  const toItems = { claude: recordItems, codex: codexItems, pi: piItems }[file.agent];
  return {
    key: file.path,
    read: (cursor) => readConversation(file.path, cursor, undefined, toItems),
    start: () => `${statSync(file.path).ino}:0`,
  };
}

/** A page of a conversation another computer holds. Its files are on that computer, so only web images are kept. */
export async function remoteConversation(remote: Remote, name: string, cursor?: string, timeout?: number) {
  const args = ["msg", "view", "--json", ...(cursor === undefined ? [] : [`--cursor=${cursor}`]), "--", name];
  const page = JSON.parse(await runRemote(remote, args, { timeout })) as Page;
  const items = page.items.map(({ files, ...item }) => {
    const web = files?.filter((file) => file.via === "web");
    return web?.length ? { ...item, files: web } : item;
  });
  return { ...page, items } as Page;
}

/** A page as the phone gets it: only the files that are on this computer now. */
function shown(page: Page): Page {
  const items = page.items.map((item) => {
    if (!item.files) return item;
    const { files, ...rest } = item;
    const here = present(files);
    return here.length ? { ...rest, files: here } : rest;
  });
  return { ...page, items };
}

/** How to read a session's conversation from what its agent writes to disk, or undefined when kiln cannot. */
export function conversationReader(session: Session): ((cursor?: string) => Page) | undefined {
  if (session.remote || session.place.kind === "cloud" || !session.id) return undefined;
  if (session.agent === "agy") return agyConversationReader(session.id);
  if (session.agent === "muse") return museConversationReader(session.id);
  const source = conversationSource(session);
  return source && ((cursor) => shown(source.read(cursor)));
}

const scans = new Map<string, { cursor: string; files: Map<string, SharedFile> }>();
const scanning = new Map<string, Promise<ReadonlyMap<string, SharedFile>>>();

/**
 * Every file a session's conversation names, from its first record, by ref: the only files the phone server sends
 * for it. Each call reads only what was appended since the last; a replaced or truncated transcript is read again.
 * A long transcript is read a page at a time, yielding between pages so other requests are answered meanwhile.
 */
export function namedFiles(session: Session): Promise<ReadonlyMap<string, SharedFile>> {
  const source = conversationSource(session);
  if (!source) return Promise.resolve(new Map());
  const running = scanning.get(source.key);
  if (running) return running;
  const scan = (async () => {
    let state = scans.get(source.key) ?? { cursor: source.start(), files: new Map() };
    for (let pages = 0; pages < 1_000; pages++) {
      if (pages) await sleep(0);
      const page = source.read(state.cursor);
      if (page.reset) {
        state = { cursor: source.start(), files: new Map() };
        continue;
      }
      for (const item of page.items) for (const file of item.files ?? []) state.files.set(file.ref, file);
      if (page.cursor === state.cursor) break;
      state.cursor = page.cursor;
    }
    scans.set(source.key, state);
    return state.files;
  })().finally(() => scanning.delete(source.key));
  scanning.set(source.key, scan);
  return scan;
}

/**
 * Read a session by its full name (`agent:id`), from the transcript its provider keeps, without listing the sessions:
 * on a busy computer a listing takes many seconds, and a phone polls this. It also finds a headless child that has
 * exited and so is not listed. kiln keeps no copy, so a conversation stays readable for as long as its transcript.
 */
export function namedConversationReader(name: string): ((cursor?: string) => Page) | undefined {
  const separator = name.indexOf(":");
  const agent = name.slice(0, separator) as Agent;
  const id = name.slice(separator + 1);
  if (separator <= 0 || !agents.includes(agent) || !/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
  switch (agent) {
    case "claude": {
      // Claude files a transcript under its directory, which the name does not carry; the id is unique on its own.
      const path = sessionFile(join(claudeConfigDir(), "projects"), `*/${id}.jsonl`);
      return path ? (cursor) => shown(readConversation(path, cursor, undefined, recordItems)) : undefined;
    }
    case "opencode": {
      const path = opencodeDatabase();
      if (!existsSync(path)) return undefined;
      const db = new Database(path, { readonly: true });
      try {
        if (!db.query("SELECT 1 FROM session_message WHERE session_id = ? LIMIT 1").get(id)) return undefined;
      } finally {
        db.close();
      }
      return (cursor) => shown(readOpencodeConversation(path, id, cursor));
    }
    case "codex":
    case "pi":
    case "agy":
    case "muse":
      return conversationReader({ agent, id, cwd: "", startedAt: 0, place: { kind: "saved" } });
  }
}
