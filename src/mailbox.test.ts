import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acknowledge,
  addressedAfter,
  awaySender,
  awaySessionsOf,
  claim,
  handoffReceipt,
  peekUnread,
  pending,
  post,
  posted,
  recordHandoffReceipt,
  release,
  sendersTo,
  sendLimit,
  takeUnread,
} from "./mailbox";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function mailbox(): string {
  const root = mkdtempSync(join(tmpdir(), "kiln-mailbox-"));
  roots.push(root);
  return join(root, "mailbox.sqlite");
}

test("reading an empty inbox takes no write lock, so another writer's transaction does not block it", () => {
  const path = mailbox();
  post("claude:a", "codex:b", "hello", path, 1_000);
  const writer = new Database(path);
  writer.exec("BEGIN IMMEDIATE");
  try {
    const started = Date.now();
    expect(takeUnread("codex:other", path)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

test("a message is delivered once, by whichever caller claims it, and never sent again once it may have arrived", () => {
  const path = mailbox();
  const message = post("claude:a", "codex:b", "hello", path, 1_000);
  expect(pending(path, 1_000).map((item) => item.id)).toEqual([message.id]);
  expect(claim(message.id, path)).toBe(true);
  expect(claim(message.id, path)).toBe(false);
  expect(pending(path, 1_000)).toEqual([]);
  release(message.id, false, path);
  expect(pending(path, 1_000)).toHaveLength(1);
  expect(claim(message.id, path)).toBe(true);
  release(message.id, true, path);
  expect(pending(path, 1_000)).toEqual([]);
  // A concurrent flusher may still hold the row from before the uncertain failure.
  expect(claim(message.id, path)).toBe(false);
  expect(takeUnread("codex:b", path).map((item) => item.body)).toEqual(["hello"]);
});

test("the inbox hands over only undelivered messages for its owner, once", () => {
  const path = mailbox();
  const read = post("claude:a", "codex:b", "read me", path, 1_000);
  const delivered = post("claude:a", "codex:b", "already typed", path, 2_000);
  post("claude:a", "pi:c", "not yours", path, 3_000);
  claim(delivered.id, path);
  expect(takeUnread("codex:b", path, 4_000)).toEqual([{ ...read, readAt: 4_000 }]);
  expect(takeUnread("codex:b", path)).toEqual([]);
  expect(pending(path, 4_000).map((item) => item.to)).toEqual(["pi:c"]);
});

test("peek and acknowledge preserve recipient ownership", () => {
  const path = mailbox();
  const message = post("@a", "@b", "hello", path);
  expect(peekUnread("@b", path)).toMatchObject([{ id: message.id, body: "hello" }]);
  expect(acknowledge("@a", [message.id], path)).toBe(0);
  expect(peekUnread("@b", path)).toHaveLength(1);
  expect(acknowledge("@b", [message.id], path, 4_000)).toBe(1);
  expect(peekUnread("@b", path)).toEqual([]);
});

test("acknowledge is idempotent and cannot acknowledge delivered mail", () => {
  const path = mailbox();
  const pendingMessage = post("@a", "@b", "pending", path);
  const deliveredMessage = post("@a", "@b", "delivered", path);
  expect(claim(deliveredMessage.id, path)).toBe(true);
  expect(acknowledge("@b", [deliveredMessage.id], path)).toBe(0);
  expect(acknowledge("@b", [pendingMessage.id], path)).toBe(1);
  expect(acknowledge("@b", [pendingMessage.id], path)).toBe(0);
});

test("a handoff receipt belongs to its Codex outbox and survives reads until mailbox expiry", () => {
  const path = mailbox();
  const box = "codex-00000000-0000-4000-8000-000000000001";
  const peer = `@handoff:${box}`;
  const now = 1_000;
  const body = "Scope: two open branches. First action: inspect the failing check.";
  post("codex:1234:5678", peer, "Ordinary mail", path, now);
  expect(handoffReceipt(peer, path, now)).toBeUndefined();
  expect(recordHandoffReceipt("other-outbox", "codex:other", peer, body, path, now)).toBeUndefined();
  expect(recordHandoffReceipt(peer, "claude:other", peer, body, path, now)).toBeUndefined();
  expect(handoffReceipt(peer, path, now)).toBeUndefined();
  recordHandoffReceipt(peer, "codex:1234:5678", peer, body, path, now);
  recordHandoffReceipt(peer, "codex:identified-thread", peer, "Duplicate acknowledgment", path, now + 1);
  expect(takeUnread(peer, path, now).map((message) => message.body)).toEqual(["Ordinary mail"]);
  expect(handoffReceipt(peer, path, now)).toMatchObject({ from: "codex:1234:5678", body, to: peer });
  expect(handoffReceipt(peer, path, now + 8 * 24 * 60 * 60 * 1000)).toBeUndefined();
});

test("old messages expire, a reader never creates the file, and a sender is stopped before a loop runs away", () => {
  const path = mailbox();
  expect(pending(path)).toEqual([]);
  expect(takeUnread("codex:b", path)).toEqual([]);
  expect(existsSync(path)).toBe(false);
  post("claude:a", "codex:b", "old", path, 0);
  expect(pending(path, 8 * 24 * 60 * 60 * 1000)).toEqual([]);
  for (let index = 0; index < sendLimit.count; index++) post("claude:a", "codex:b", `${index}`, path, 1_000);
  expect(() => post("claude:a", "codex:b", "one more", path, 1_000)).toThrow("wait before sending more");
  expect(post("claude:a", "pi:c", "someone else", path, 1_000).to).toBe("pi:c");
  expect(post("claude:a", "codex:b", "later", path, 1_000 + sendLimit.perMs).body).toBe("later");
});

test("concurrent processes reading their inboxes while others send never see a locked database", async () => {
  const path = mailbox();
  post("claude:a", "codex:b", "create the file", path);
  const worker = join(import.meta.dir, "..", "scripts", "mailbox-stress.test-worker.ts");
  const workers = Array.from({ length: 6 }, (_, index) =>
    Bun.spawn(["bun", worker, path, String(index)], { stdout: "pipe", stderr: "pipe" }),
  );
  const results = await Promise.all(
    workers.map(async (child) => ({ code: await child.exited, error: await new Response(child.stderr).text() })),
  );
  expect(results.filter((result) => result.code !== 0).map((result) => result.error)).toEqual([]);
}, 30_000);

test("a message is found by its id after it is delivered", () => {
  const path = mailbox();
  expect(posted("ask:1", path)).toBeUndefined();
  post("opencode:ses_1", "claude:p1", "Which branch?", path, 1, "ask:1");
  claim("ask:1", path);
  expect(posted("ask:1", path)).toMatchObject({ from: "opencode:ses_1", to: "claude:p1" });
});

test("addressedAfter lists a recipient's messages after a position, and reads again when expiry emptied the mailbox", () => {
  const path = mailbox();
  expect(addressedAfter("claude:b", 0, path)).toEqual({ messages: [], end: 0 });
  post("claude:a", "claude:b", "one", path, 1_000);
  post("claude:a", "codex:c", "elsewhere", path, 1_001);
  post("claude:a", "claude:b", "two", path, 1_002);
  const all = addressedAfter("claude:b", 0, path);
  expect(all.messages.map((message) => [message.body, message.position])).toEqual([
    ["one", 1],
    ["two", 3],
  ]);
  expect(all.end).toBe(3);
  expect(addressedAfter("claude:b", 1, path).messages.map((message) => message.body)).toEqual(["two"]);
  pending(path, Date.now() + 365 * 86_400_000);
  post("claude:a", "claude:b", "after expiry", path, Date.now() + 365 * 86_400_000);
  expect(addressedAfter("claude:b", 3, path).messages.map((message) => message.body)).toEqual(["after expiry"]);
});

test("sendersTo matches prefixes literally, and awaySender finds the latest computer peer for a full name", () => {
  const path = mailbox();
  expect(sendersTo("work/", path)).toEqual([]);
  expect(awaySender("claude:x", path)).toBeUndefined();
  post("claude:a", "work/claude:x", "1", path, 1_000);
  post("@peer", "work/claude:x", "2", path, 2_000);
  post("claude:a", "work/claude:y", "3", path, 3_000);
  post("claude:b", "work_other/claude:x", "other", path, 4_000);
  expect(sendersTo("work/", path)).toEqual(["@peer", "claude:a"]);
  post("claude:wild", "a%b/x", "literal", path, 5_000);
  expect(sendersTo("a%b", path)).toEqual(["claude:wild"]);
  expect(sendersTo("a%_b", path)).toEqual([]);

  expect(awaySender("claude:x", path)).toBeUndefined();
  post("@pc1:claude:x", "claude:local", "from pc1", path, 6_000);
  expect(awaySender("claude:x", path)).toBe("@pc1:claude:x");
  post("@pc2:claude:x", "claude:other", "from pc2", path, 7_000);
  post("@plain", "claude:local", "plain peer", path, 8_000);
  post("@with:colon:claude:x", "claude:local", "colon in computer", path, 9_000);
  expect(awaySender("claude:x", path)).toBe("@pc2:claude:x");
  post("@pc1:claude:y", "claude:local", "later from pc1", path, 10_000);
  expect(awaySessionsOf("pc1", path)).toEqual(["@pc1:claude:y", "@pc1:claude:x"]);
  expect(awaySessionsOf("plain", path)).toEqual([]);
  expect(awaySessionsOf("with", path)).toEqual([]);
  expect(awaySender("pc2", path)).toBeUndefined();
  expect(awaySender("claude:unknown", path)).toBeUndefined();

  // The conversation moved here and wrote under its plain name, so its old address no longer reaches it.
  post("claude:x", "claude:local", "from here", path, 10_000);
  expect(awaySender("claude:x", path)).toBeUndefined();
  post("@pc1:claude:x", "claude:local", "back on pc1", path, 11_000);
  expect(awaySender("claude:x", path)).toBe("@pc1:claude:x");
});
