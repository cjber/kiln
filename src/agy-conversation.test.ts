import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyConversationLimit, agyConversationReader } from "./agy-conversation";
import { conversationReader, namedConversationReader } from "./conversation";

const directories: string[] = [];
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function setup(): { conversations: string } {
  const root = mkdtempSync(join(tmpdir(), "kiln-agy-conversation-"));
  directories.push(root);
  process.env.HOME = root;
  const conversations = join(root, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(conversations, { recursive: true });
  return { conversations };
}

function concat(...parts: (number[] | Uint8Array)[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function varint(value: number | bigint): Uint8Array {
  let n = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n) byte |= 0x80;
    out.push(byte);
  } while (n);
  return Uint8Array.from(out);
}

function varintField(field: number, value: number | bigint): Uint8Array {
  return concat(varint(BigInt(field) << 3n), varint(value));
}

function bytesField(field: number, value: Uint8Array): Uint8Array {
  return concat(varint((BigInt(field) << 3n) | 2n), varint(value.length), value);
}

function textField(field: number, text: string): Uint8Array {
  return bytesField(field, new TextEncoder().encode(text));
}

function metadataField(seconds?: number, nanos = 0): Uint8Array[] {
  if (seconds === undefined) return [];
  const timestamp = concat(varintField(1, seconds), varintField(2, nanos));
  return [bytesField(5, bytesField(1, timestamp))];
}

function step(stepType: number, status: number, body: Uint8Array, seconds?: number, nanos = 0): Uint8Array {
  return concat(varintField(1, stepType), varintField(4, status), ...metadataField(seconds, nanos), body);
}

function userStep(
  options: { status?: number; text?: string; query?: string; created?: number; nanos?: number } = {},
): Uint8Array {
  const body: Uint8Array[] = [];
  if (options.query !== undefined) body.push(textField(1, options.query));
  if (options.text !== undefined) body.push(textField(2, options.text));
  body.push(bytesField(3, concat(textField(1, "scope-text-secret"), bytesField(2, textField(1, "/scope/path")))));
  body.push(bytesField(12, textField(1, "config-secret")));
  return step(14, options.status ?? 3, bytesField(19, concat(...body)), options.created, options.nanos);
}

function assistantStep(
  options: {
    status?: number;
    response?: string;
    modified?: string;
    thinking?: string;
    tool?: string;
    created?: number;
    nanos?: number;
  } = {},
): Uint8Array {
  const body: Uint8Array[] = [];
  if (options.response !== undefined) body.push(textField(1, options.response));
  if (options.modified !== undefined) body.push(textField(8, options.modified));
  body.push(textField(3, options.thinking ?? "thinking-secret"));
  body.push(textField(16, "raw-thinking-secret"));
  body.push(textField(4, "signature-secret"));
  body.push(
    bytesField(
      7,
      concat(
        textField(1, "tool-id-secret"),
        textField(2, "read_file"),
        textField(3, JSON.stringify({ path: options.tool ?? "/tool/path-secret" })),
      ),
    ),
  );
  return step(15, options.status ?? 3, bytesField(20, concat(...body)), options.created, options.nanos);
}

function errorStep(
  options: {
    status?: number;
    code?: number;
    infos?: { reason?: string; reset?: string }[];
    created?: number;
    nanos?: number;
  } = {},
): Uint8Array {
  const details = [
    textField(1, "Quota limit reached (Gemini Teams Standard)"),
    varintField(7, options.code ?? 429),
    ...(options.infos ?? [{ reason: "QUOTA_EXHAUSTED", reset: "2026-12-28T14:32:24Z" }]).map((info) =>
      textField(
        10,
        JSON.stringify({
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: info.reason ?? "QUOTA_EXHAUSTED",
          domain: "cloudcode-pa.googleapis.com",
          metadata: {
            model: "gemini-4-neon-high",
            ...(info.reset === undefined ? {} : { quotaResetTimeStamp: info.reset }),
            uiMessage: "true",
          },
        }),
      ),
    ),
  ];
  const errorMessage = bytesField(3, concat(...details));
  return step(17, options.status ?? 3, bytesField(24, errorMessage), options.created ?? 1_700_000_000, options.nanos);
}

function otherStep(stepType: number, bodyField: number, bodyText: string): Uint8Array {
  const body =
    stepType === 101
      ? bytesField(bodyField, textField(1, bodyText))
      : bytesField(bodyField, bytesField(2, textField(1, bodyText)));
  return step(stepType, 3, body, 1);
}

function createDb(conversations: string, id: string): Database {
  const db = new Database(join(conversations, `${id}.db`));
  db.run(`CREATE TABLE steps (
    idx INTEGER PRIMARY KEY,
    step_type INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 0,
    has_subtrajectory NUMERIC NOT NULL DEFAULT false,
    metadata BLOB,
    error_details BLOB,
    permissions BLOB,
    task_details BLOB,
    render_info BLOB,
    step_payload BLOB,
    step_format INTEGER NOT NULL DEFAULT 0
  )`);
  return db;
}

function add(db: Database, idx: number, payload: Uint8Array, stepType: number, status: number): void {
  db.run("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)", [
    idx,
    stepType,
    status,
    payload,
  ]);
}

function openReader(id: string): NonNullable<ReturnType<typeof agyConversationReader>> {
  const read = agyConversationReader(id);
  if (!read) throw new Error(`no reader for ${id}`);
  return read;
}

test("reads actual user text and visible replies, ignoring reasoning, tools, private fields and other steps", () => {
  const { conversations } = setup();
  const id = "11111111-1111-4111-8111-111111111111";
  const db = createDb(conversations, id);
  try {
    add(
      db,
      0,
      userStep({ text: "hello", query: "stale-query-secret", created: 1_700_000_000, nanos: 500_000_000 }),
      14,
      3,
    );
    add(
      db,
      1,
      assistantStep({
        response: "hi there",
        modified: "hi there",
        thinking: "thinking-secret",
        tool: "/tool/path-secret",
        created: 1_700_000_001,
      }),
      15,
      3,
    );
    add(db, 2, otherStep(101, 114, "system-secret"), 101, 3);
    add(db, 3, assistantStep({ thinking: "only-thinking-secret" }), 15, 3);
    add(db, 4, userStep({ query: "query only" }), 14, 3);
    add(db, 5, userStep({ text: "response text", query: "query text" }), 14, 3);
    add(db, 6, assistantStep({ response: "raw response", modified: "modified response" }), 15, 3);
    add(db, 7, assistantStep({ status: 5, response: "cleared-response", modified: "cleared-response" }), 15, 5);
    add(db, 8, otherStep(132, 140, "tool-output-secret"), 132, 3);
    add(db, 9, userStep({ text: "   ", query: "fallback after blank" }), 14, 3);
  } finally {
    db.close();
  }

  const read = openReader(id);
  const live = conversationReader({
    agent: "agy",
    id: id,
    cwd: "/repo",
    startedAt: 1,
    place: { kind: "kiln", name: "fixture" },
  });
  expect(live?.().items.length).toBeGreaterThan(0);
  expect(namedConversationReader(`agy:${id}`)?.()).toEqual(live?.());
  const first = read();
  expect(first).toEqual({
    reset: true,
    cursor: "10",
    items: [
      { id: "0", at: 1_700_000_000_500, kind: "you", text: "hello" },
      { id: "1", at: 1_700_000_001_000, kind: "agent", text: "hi there" },
      { id: "4", at: undefined, kind: "you", text: "query only" },
      { id: "5", at: undefined, kind: "you", text: "response text" },
      { id: "6", at: undefined, kind: "agent", text: "modified response" },
      { id: "7", at: undefined, kind: "agent", text: "cleared-response" },
      { id: "9", at: undefined, kind: "you", text: "fallback after blank" },
    ],
  });
  const serialized = JSON.stringify(first.items);
  for (const secret of [
    "stale-query-secret",
    "query text",
    "scope-text-secret",
    "/scope/path",
    "config-secret",
    "thinking-secret",
    "raw-thinking-secret",
    "signature-secret",
    "read_file",
    "tool-id-secret",
    "/tool/path-secret",
    "system-secret",
    "tool-output-secret",
  ])
    expect(serialized).not.toContain(secret);
  expect(read(first.cursor)).toEqual({ items: [], cursor: "10", reset: false });
});

test("reads the last 200 items on reset, resumes from a numeric cursor, and pages large appends", () => {
  const { conversations } = setup();
  const id = "22222222-2222-4222-8222-222222222222";
  const path = join(conversations, `${id}.db`);
  let db = createDb(conversations, id);
  for (let i = 0; i < 205; i++) add(db, i, userStep({ text: `m${i}` }), 14, 3);
  db.close();

  const read = openReader(id);
  const first = read();
  expect(first.reset).toBe(true);
  expect(first.items).toHaveLength(200);
  expect(first.items[0]).toMatchObject({ id: "5", kind: "you", text: "m5" });
  expect(first.items.at(-1)).toMatchObject({ id: "204", kind: "you", text: "m204" });
  expect(first.cursor).toBe("205");
  expect(read(first.cursor)).toEqual({ items: [], cursor: "205", reset: false });

  db = new Database(path);
  for (let i = 205; i < 410; i++) add(db, i, userStep({ text: `m${i}` }), 14, 3);
  db.close();

  const page = read(first.cursor);
  expect(page.reset).toBe(false);
  expect(page.items).toHaveLength(200);
  expect(page.items[0]).toMatchObject({ id: "205", kind: "you", text: "m205" });
  expect(page.items.at(-1)).toMatchObject({ id: "404", kind: "you", text: "m404" });
  expect(page.cursor).toBe("405");

  const rest = read(page.cursor);
  expect(rest.reset).toBe(false);
  expect(rest.items.map((item) => item.id)).toEqual(["405", "406", "407", "408", "409"]);
  expect(rest.cursor).toBe("410");

  const reset = read("not-a-cursor");
  expect(reset.reset).toBe(true);
  expect(reset.items).toHaveLength(200);
  expect(reset.items[0]).toMatchObject({ id: "210", text: "m210" });
  expect(reset.items.at(-1)).toMatchObject({ id: "409", text: "m409" });
  expect(reset.cursor).toBe("410");
});

test("holds the cursor on a generating reply until it finishes, then reads it once", () => {
  const { conversations } = setup();
  const id = "33333333-3333-4333-8333-333333333333";
  const path = join(conversations, `${id}.db`);
  let db = createDb(conversations, id);
  add(db, 0, userStep({ text: "question" }), 14, 3);
  add(db, 1, assistantStep({ status: 8, response: "partial" }), 15, 8);
  db.close();

  const read = openReader(id);
  const first = read();
  expect(first).toEqual({
    reset: true,
    cursor: "1",
    items: [{ id: "0", at: undefined, kind: "you", text: "question" }],
  });

  db = new Database(path);
  db.run("UPDATE steps SET status = 3, step_payload = ? WHERE idx = 1", [
    assistantStep({ response: "final reply", created: 5 }),
  ]);
  db.close();

  const second = read(first.cursor);
  expect(second).toEqual({
    reset: false,
    cursor: "2",
    items: [{ id: "1", at: 5_000, kind: "agent", text: "final reply" }],
  });
  expect(read(second.cursor)).toEqual({ items: [], cursor: "2", reset: false });
});

test("bounds text, skips malformed rows, leaves the database untouched, and rejects missing or unsafe names", () => {
  const { conversations } = setup();
  const id = "44444444-4444-4444-8444-444444444444";
  expect(agyConversationReader(id)).toBeUndefined();
  for (const bad of ["", "not-a-uuid", "../etc/passwd", `${id}/x`, `${id}.db`])
    expect(agyConversationReader(bad)).toBeUndefined();

  const badId = "55555555-5555-4555-8555-555555555555";
  const other = new Database(join(conversations, `${badId}.db`));
  try {
    other.run("CREATE TABLE other (x)");
  } finally {
    other.close();
  }
  expect(agyConversationReader(badId)).toBeUndefined();

  const path = join(conversations, `${id}.db`);
  const db = createDb(conversations, id);
  try {
    add(db, 0, userStep({ text: "x".repeat(5_000) }), 14, 3);
    db.run("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)", [
      1,
      15,
      3,
      new Uint8Array([0x12, 0x05, 0x61]),
    ]);
    add(db, 2, assistantStep({ response: "ok", modified: "ok" }), 15, 3);
    db.run("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (3,15,3,zeroblob(5000000))");
  } finally {
    db.close();
  }

  const before = readFileSync(path);
  const read = openReader(id);
  const page = read();
  expect(page.items).toEqual([
    { id: "0", at: undefined, kind: "you", text: `${"x".repeat(4_000)}…` },
    { id: "2", at: undefined, kind: "agent", text: "ok" },
  ]);
  expect(page.cursor).toBe("4");
  expect(page.reset).toBe(true);
  expect(readFileSync(path).equals(before)).toBe(true);
});

test("reads cleared status 5 history from cursor 0 in order, hiding non-message status 5 steps", () => {
  const { conversations } = setup();
  const id = "66666666-6666-4666-8666-666666666666";
  const db = createDb(conversations, id);
  try {
    add(db, 0, userStep({ status: 5, text: "early question" }), 14, 5);
    add(db, 1, assistantStep({ status: 5, response: "early reply" }), 15, 5);
    add(db, 2, otherStep(132, 140, "cleared-tool-secret"), 132, 5);
    add(db, 3, otherStep(101, 114, "checkpoint-secret"), 101, 3);
    add(db, 4, userStep({ status: 3, text: "later question" }), 14, 3);
  } finally {
    db.close();
  }
  const page = openReader(id)("0");
  expect(page).toEqual({
    reset: false,
    cursor: "5",
    items: [
      { id: "0", at: undefined, kind: "you", text: "early question" },
      { id: "1", at: undefined, kind: "agent", text: "early reply" },
      { id: "4", at: undefined, kind: "you", text: "later question" },
    ],
  });
  const serialized = JSON.stringify(page.items);
  expect(serialized).not.toContain("cleared-tool-secret");
  expect(serialized).not.toContain("checkpoint-secret");
});

test("reads an agy quota refusal only from the last step with 429 QUOTA_EXHAUSTED and a future reset", () => {
  const { conversations } = setup();
  const now = Date.parse("2026-12-22T12:00:00Z");
  const reset = "2026-12-28T14:32:24Z";
  const created = Math.floor((now - 60_000) / 1000);
  const id = "77777777-7777-4777-8777-777777777777";
  let db = createDb(conversations, id);
  try {
    add(db, 0, errorStep({ created, nanos: 500_000_000, infos: [{ reason: "QUOTA_EXHAUSTED", reset }] }), 17, 3);
  } finally {
    db.close();
  }
  expect(agyConversationLimit(id, now)).toEqual({
    resetsAt: Date.parse(reset),
    observedAt: created * 1000 + 500,
  });

  // A later user step makes the refusal stale history.
  db = new Database(join(conversations, `${id}.db`));
  try {
    add(db, 1, userStep({ status: 3, text: "later turn" }), 14, 3);
  } finally {
    db.close();
  }
  expect(agyConversationLimit(id, now)).toBeUndefined();

  const cases: [string, Uint8Array, number?][] = [
    ["throttle without a reset", errorStep({ created, infos: [{ reason: "QUOTA_EXHAUSTED" }] })],
    ["another reason", errorStep({ created, infos: [{ reason: "RATE_LIMIT_EXCEEDED", reset }] })],
    ["a non-429 code", errorStep({ created, code: 500, infos: [{ reason: "QUOTA_EXHAUSTED", reset }] })],
    ["an expired reset", errorStep({ created, infos: [{ reason: "QUOTA_EXHAUSTED", reset: "2026-12-21T00:00:00Z" }] })],
    ["an unparseable reset", errorStep({ created, infos: [{ reason: "QUOTA_EXHAUSTED", reset: "later" }] })],
    ["a non-completed status", errorStep({ status: 2, created, infos: [{ reason: "QUOTA_EXHAUSTED", reset }] }), 2],
  ];
  for (const [index, [, payload, status = 3]] of cases.entries()) {
    const caseId = `88888888-8888-4888-8888-${String(index + 1).padStart(12, "0")}`;
    const caseDb = createDb(conversations, caseId);
    try {
      add(caseDb, 0, payload, 17, status);
    } finally {
      caseDb.close();
    }
    expect(agyConversationLimit(caseId, now)).toBeUndefined();
  }
});
