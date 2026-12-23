import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversationReader, namedConversationReader } from "./conversation";
import { museConversationReader } from "./muse-conversation";

const sessionId = "01a22f93-35fb-7093-b1fb-f75c2a8a44b8";
const otherId = "01a22f93-35fb-7093-b1fb-f75c2a8a44b9";
const baseTime = Date.parse("2026-12-18T12:00:00Z");
const directories: string[] = [];
const initialDataHome = process.env.XDG_DATA_HOME;

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  if (initialDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = initialDataHome;
});

function record(sequence: number, payloadType: string, payload: unknown): Record<string, unknown> {
  return {
    schema_version: 1,
    id: `record-${sequence}`,
    stream: { kind: "session", id: sessionId },
    sequence,
    recorded_at: (baseTime + sequence) * 1_000,
    record_type: "event",
    durability: "durable",
    causation_id: null,
    payload_type: payloadType,
    payload_schema_version: 1,
    payload,
  };
}

const user = (sequence: number, text: string) =>
  record(sequence, "runtime.user_intent.accepted", {
    intent_id: `intent-${sequence}`,
    semantic_kind: { kind: "chat" },
    surface: "main",
    delivery_policy: "session_current",
    wake_policy: "start_once",
    bindings: [],
    source_session_id: sessionId,
    refill_blocks: [{ kind: "text", text }],
    model_messages: [{ content: [{ kind: "text", text }] }],
  });

const assistant = (sequence: number, text: string, phase?: string) =>
  record(sequence, "runtime.session", {
    kind: "run",
    run_id: "run-1",
    source_run_record_id: "record-1",
    source_run_record_sequence: 1,
    event: {
      kind: "assistant_message_committed",
      message_id: `message-${sequence}`,
      ...(phase === undefined ? {} : { phase }),
      provider_item_id: `provider-${sequence}`,
      response_id: "response-1",
      text,
    },
  });

function writeLines(path: string, entries: (unknown | string)[]): void {
  writeFileSync(
    path,
    entries
      .map((entry) => {
        if (typeof entry !== "string") return `${JSON.stringify(entry)}\n`;
        return entry.endsWith("\n") ? entry : `${entry}\n`;
      })
      .join(""),
  );
}

function fixture(entries: (unknown | string)[] = []): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), "kiln-muse-conversation-"));
  directories.push(root);
  process.env.XDG_DATA_HOME = root;
  const directory = join(root, "muse", "sessions", "2026", "12", "18", sessionId);
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "session.jsonl");
  writeLines(path, entries);
  return { root, path };
}

test("only actual user and visible assistant text becomes items", () => {
  const { path } = fixture();
  writeLines(path, [
    {
      retained_marker: "session_events_omitted",
      schema_version: 1,
      stream: { kind: "session", id: sessionId },
      position: { id: "record-1", sequence: 1 },
      omitted_record: { record_type: "event", payload_type: "runtime.session", payload_kind: "run" },
    },
    record(1, "runtime.session", { kind: "run", event: { kind: "started", prompt: "internal run prompt" } }),
    record(2, "runtime.command_intake.received", {
      kind: "command_intake",
      record: { command: { kind: "turn_submit", prompt: "internal command prompt" } },
    }),
    record(3, "runtime.session", {
      kind: "run",
      event: { kind: "model_user_messages", messages: ["hidden model context"] },
    }),
    record(4, "runtime.user_intent.accepted", {
      intent_id: "intent-4",
      semantic_kind: { kind: "chat" },
      surface: "main",
      delivery_policy: "session_current",
      wake_policy: "start_once",
      bindings: [{ private: "ignored binding" }],
      refill_blocks: [{ kind: "text", text: "duplicated refill" }],
      source_session_id: sessionId,
      model_messages: [
        {
          content: [
            { kind: "text", text: "  first prompt  " },
            { kind: "text", text: "more" },
            { kind: "image", text: "ignored image" },
          ],
        },
      ],
    }),
    record(5, "runtime.session", {
      kind: "run",
      event: {
        kind: "reasoning_committed",
        message_id: "reasoning-5",
        text: "private reasoning",
        encrypted_content: "private encrypted reasoning",
      },
    }),
    record(6, "runtime.session", {
      kind: "run",
      event: { kind: "reasoning_summary_committed", message_id: "summary-6", text: "private summary" },
    }),
    record(7, "runtime.session", {
      kind: "run",
      event: {
        kind: "assistant_message_committed",
        message_id: "message-7",
        phase: "commentary",
        text: " visible commentary ",
      },
    }),
    record(8, "runtime.session", {
      kind: "task",
      task_id: "task-8",
      event: { kind: "output", chunk: "private tool output", final_result: true },
    }),
    record(9, "runtime.session", {
      kind: "run",
      event: {
        kind: "assistant_tool_calls_committed",
        calls: [{ name: "bash", arguments: { command: "private tool" } }],
      },
    }),
    record(10, "runtime.session", {
      kind: "run",
      event: { kind: "assistant_message_committed", message_id: "message-10", text: "final reply" },
    }),
    record(11, "peer_message.admission.settled", {
      outcomes: [{ inbox_item: { body: "private peer", summary: "private peer summary" } }],
    }),
    record(12, "runtime.session", {
      kind: "run",
      event: { kind: "assistant_message_committed", message_id: "message-12", text: "   " },
    }),
    "not json",
  ]);

  const read = museConversationReader(sessionId);
  expect(read).toBeDefined();
  if (!read) return;
  const page = read();
  expect(page.reset).toBe(true);
  expect(page.cursor).toMatch(/^\d+:\d+$/);
  expect(page.items).toEqual([
    { id: "intent-4", at: baseTime + 4, kind: "you", text: "first prompt\nmore" },
    { id: "message-7", at: baseTime + 7, kind: "agent", text: "visible commentary" },
    { id: "message-10", at: baseTime + 10, kind: "agent", text: "final reply" },
  ]);
  const shown = JSON.stringify(page.items);
  expect(shown).not.toContain("private");
  expect(shown).not.toContain("internal");
  expect(shown).not.toContain("duplicated");
});

test("text is trimmed and clipped to the phone limit", () => {
  const { path } = fixture();
  writeLines(path, [user(1, " \n hello \t"), assistant(2, "x".repeat(5_000))]);
  const read = museConversationReader(sessionId);
  expect(read).toBeDefined();
  if (!read) return;
  const page = read();
  expect(page.items.map((item) => item.text)).toEqual(["hello", `${"x".repeat(4_000)}…`]);
});

test("only a Muse session id under museDataHome is read", () => {
  const { root } = fixture([user(1, "ok")]);
  const live = conversationReader({
    agent: "muse",
    id: sessionId,
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "kiln", name: "fixture" },
  });
  expect(live?.().items.length).toBeGreaterThan(0);
  expect(namedConversationReader(`muse:${sessionId}`)?.()).toEqual(live?.());
  expect(museConversationReader(sessionId)?.().items.map((item) => item.text)).toEqual(["ok"]);
  expect(museConversationReader(`../${sessionId}`)).toBeUndefined();
  expect(museConversationReader("not-a-uuid")).toBeUndefined();
  expect(museConversationReader(otherId)).toBeUndefined();

  const outside = join(root, "outside.jsonl");
  writeLines(outside, [user(2, "outside")]);
  const linkedDirectory = join(root, "muse", "sessions", "2026", "12", "18", otherId);
  mkdirSync(linkedDirectory, { recursive: true });
  symlinkSync(outside, join(linkedDirectory, "session.jsonl"));
  expect(museConversationReader(otherId)).toBeUndefined();
});

test("pages at 200 items and keeps the latest items on reset", () => {
  const { path } = fixture();
  const records = (start: number, count: number) =>
    Array.from({ length: count }, (_, index) => {
      const number = start + index;
      return number % 2 === 0
        ? user(number + 1, `item-${number}`)
        : assistant(number + 1, `item-${number}`, "commentary");
    });
  writeLines(path, records(0, 205));

  const read = museConversationReader(sessionId);
  expect(read).toBeDefined();
  if (!read) return;
  const first = read();
  expect(first.reset).toBe(true);
  expect(first.items).toHaveLength(200);
  expect(first.items[0]?.text).toBe("item-5");
  expect(read("0").items[0]?.text).toBe("item-0");
  expect(first.items.at(-1)?.text).toBe("item-204");
  expect(read(first.cursor)).toEqual({ items: [], cursor: first.cursor, reset: false });

  appendFileSync(path, Buffer.from([0xff, 10]));
  appendFileSync(
    path,
    records(205, 205)
      .map((entry) => `${JSON.stringify(entry)}\n`)
      .join(""),
  );
  const second = read(first.cursor);
  expect(second.reset).toBe(false);
  expect(second.items).toHaveLength(200);
  expect(second.items[0]?.text).toBe("item-205");
  expect(second.items.at(-1)?.text).toBe("item-404");
  expect(second.cursor).not.toBe(first.cursor);
  const third = read(second.cursor);
  expect(third.reset).toBe(false);
  expect(third.items).toHaveLength(5);
  expect(third.items[0]?.text).toBe("item-405");
  expect(third.items.at(-1)?.text).toBe("item-409");
  expect(read(third.cursor)).toEqual({ items: [], cursor: third.cursor, reset: false });
});

test("reads complete appended lines, waits for a partial line, and resets for a changed file", () => {
  const { path } = fixture([user(1, "one")]);
  const read = museConversationReader(sessionId);
  expect(read).toBeDefined();
  if (!read) return;
  const first = read();
  expect(first).toMatchObject({ reset: true, items: [{ id: "intent-1", kind: "you", text: "one" }] });

  const next = JSON.stringify(assistant(2, "two"));
  appendFileSync(path, next.slice(0, 25));
  const partial = read(first.cursor);
  expect(partial).toEqual({ items: [], cursor: first.cursor, reset: false });
  appendFileSync(path, `${next.slice(25)}\n`);
  const complete = read(partial.cursor);
  expect(complete).toMatchObject({
    reset: false,
    items: [{ id: "message-2", kind: "agent", text: "two" }],
  });
  expect(complete.cursor).not.toBe(partial.cursor);

  expect(read("1:0").reset).toBe(true);
  const inode = complete.cursor.split(":")[0];
  expect(read(`${inode}:999999999`).reset).toBe(true);

  writeLines(path, [user(3, "three")]);
  expect(read(complete.cursor)).toMatchObject({
    reset: true,
    items: [{ id: "intent-3", kind: "you", text: "three" }],
  });
  const truncated = read(complete.cursor);
  const replacement = `${path}.new`;
  writeLines(replacement, [user(4, "four")]);
  renameSync(replacement, path);
  expect(read(truncated.cursor)).toMatchObject({
    reset: true,
    items: [{ id: "intent-4", kind: "you", text: "four" }],
  });
});

test("reset reads a bounded tail and skips a long line crossing chunks", () => {
  const { path } = fixture();
  writeLines(path, [
    user(1, "old"),
    record(2, "vendor.hidden", { padding: "x".repeat(2_200_000) }),
    record(3, "vendor.ignored", { padding: "y".repeat(100_000) }),
    assistant(4, "new"),
  ]);

  const read = museConversationReader(sessionId);
  expect(read).toBeDefined();
  if (!read) return;
  const page = read();
  expect(page.reset).toBe(true);
  expect(page.items.map((item) => item.text)).toEqual(["new"]);
});

test("a record spanning several buffers cannot strand later replies", () => {
  fixture([record(1, "vendor.hidden", { padding: "x".repeat(9_000_000) }), assistant(2, "visible")]);
  const read = museConversationReader(sessionId);
  if (!read) throw new Error("missing fixture");
  const first = read("0");
  const second = read(first.cursor);
  expect(second.cursor).not.toBe(first.cursor);
  expect(read(second.cursor).items.map((item) => item.text)).toEqual(["visible"]);
});
