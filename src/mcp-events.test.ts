import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type EventSource, eventsExtension } from "./mcp-events";

/** A source over a list the test appends to; each append wakes every open stream. */
function counter() {
  const items: string[] = [];
  const wakes = new Set<() => void>();
  const input = z.object({ prefix: z.string() });
  const source: EventSource<typeof input> = {
    name: "test.item",
    title: "Item",
    description: "An item appended to the list",
    input,
    payload: z.object({ value: z.string() }),
    pollMs: 1_000,
    async check(args, cursor) {
      const from = cursor === null ? items.length : Number(cursor);
      return {
        events: items.slice(from).map((value, index) => ({
          eventId: String(from + index),
          timestamp: new Date(0).toISOString(),
          data: { value: `${args.prefix}${value}` },
          cursor: String(from + index + 1),
        })),
        cursor: String(items.length),
      };
    },
    watch(_args, wake, signal) {
      wakes.add(wake);
      signal.addEventListener("abort", () => wakes.delete(wake));
    },
  };
  const append = (value: string) => {
    items.push(value);
    for (const wake of wakes) wake();
  };
  return { source, append, items, wakes };
}

async function connect(source: EventSource<z.ZodObject>) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({ name: "test", version: "0" }, { extensions: [eventsExtension([source])] });
  const notes: { method: string; params: Record<string, unknown> }[] = [];
  const client = new Client({ name: "test", version: "0" });
  client.fallbackNotificationHandler = async (note) => void notes.push(note as (typeof notes)[number]);
  await server.connect(serverSide);
  await client.connect(clientSide);
  return { client, notes };
}

const until = async (ready: () => boolean) => {
  for (let tries = 0; !ready(); tries++) {
    if (tries > 200) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

test("events/list offers each source for push and poll with its schemas", async () => {
  const { source } = counter();
  const { client } = await connect(source);
  const listed = (await client.request({ method: "events/list", params: {} }, z.any())) as { events: unknown[] };
  expect(listed.events).toEqual([
    expect.objectContaining({
      name: "test.item",
      delivery: ["push", "poll"],
      inputSchema: expect.objectContaining({ type: "object", required: ["prefix"] }),
      payloadSchema: expect.objectContaining({ type: "object" }),
    }),
  ]);
});

test("a stream says it is active, pushes each new event tagged with its subscription, and ends on cancel", async () => {
  const { source, append, wakes } = counter();
  append("old");
  const { client, notes } = await connect(source);
  const cancel = new AbortController();
  const ended = client
    .request({ method: "events/stream", params: { name: "test.item", arguments: { prefix: "#" } } }, z.any(), {
      signal: cancel.signal,
    })
    .catch(() => undefined);
  await until(() => wakes.size === 1);
  append("new");
  await until(() => notes.length === 2);
  expect(notes[0]).toEqual(
    expect.objectContaining({
      method: "notifications/events/active",
      params: expect.objectContaining({ cursor: "1", truncated: false, heartbeatMs: 30_000 }),
    }),
  );
  const subscription = notes[0]?.params._meta;
  expect(subscription).toEqual({ "io.modelcontextprotocol/subscriptionId": expect.any(Number) });
  expect(notes[1]).toMatchObject({
    method: "notifications/events/event",
    params: {
      name: "test.item",
      eventId: "1",
      timestamp: expect.any(String),
      data: { value: "#new" },
      cursor: "2",
      _meta: subscription,
    },
  });
  cancel.abort();
  await ended;
  await until(() => wakes.size === 0);
});

test("a stream from a cursor replays what came after it before going live", async () => {
  const { source, append } = counter();
  append("a");
  append("b");
  const { client, notes } = await connect(source);
  const cancel = new AbortController();
  const ended = client
    .request(
      { method: "events/stream", params: { name: "test.item", arguments: { prefix: "" }, cursor: "1" } },
      z.any(),
      {
        signal: cancel.signal,
      },
    )
    .catch(() => undefined);
  await until(() => notes.length === 2);
  expect(notes.map((note) => note.params.data ?? note.params.cursor)).toEqual(["1", { value: "b" }]);
  cancel.abort();
  await ended;
});

test("a poll pages by maxEvents and hands back the cursor after the last event it returned", async () => {
  const { source, append } = counter();
  const { client } = await connect(source);
  const poll = (cursor: string | null, maxEvents?: number) =>
    client.request(
      { method: "events/poll", params: { name: "test.item", arguments: { prefix: "" }, cursor, maxEvents } },
      z.any(),
    ) as Promise<{ events: { data: unknown }[]; cursor: string; hasMore: boolean; nextPollMs: number }>;
  const start = await poll(null);
  expect(start).toEqual(expect.objectContaining({ events: [], cursor: "0", hasMore: false, nextPollMs: 1_000 }));
  for (const value of ["a", "b", "c"]) append(value);
  const first = await poll(start.cursor, 2);
  expect(first.events.map((event) => event.data)).toEqual([{ value: "a" }, { value: "b" }]);
  expect(first).toEqual(expect.objectContaining({ cursor: "2", hasMore: true }));
  const rest = await poll(first.cursor, 2);
  expect(rest.events.map((event) => event.data)).toEqual([{ value: "c" }]);
  expect(rest).toEqual(expect.objectContaining({ cursor: "3", hasMore: false }));
});

test("an unknown event type and invalid arguments are protocol errors", async () => {
  const { source } = counter();
  const { client } = await connect(source);
  const poll = (name: string, args: unknown) =>
    client.request({ method: "events/poll", params: { name, arguments: args } }, z.any()).catch((error) => error.code);
  expect(await poll("nope", {})).toBe(-32023);
  expect(await poll("test.item", { prefix: 1 })).toBe(-32602);
});

test("a stream that fails to start stops watching, and one that starts hears what came during its first read", async () => {
  const { source, append, wakes } = counter();
  const check = source.check;
  let reads = 0;
  source.check = async (args, cursor) => {
    reads++;
    if (args.prefix === "fail") throw new Error("unreachable");
    const found = await check(args, cursor);
    // Something arrives just after the good stream's first read.
    if (reads === 2) append("during");
    return found;
  };
  const { client, notes } = await connect(source);
  const failed = await client
    .request({ method: "events/stream", params: { name: "test.item", arguments: { prefix: "fail" } } }, z.any())
    .catch((error: Error) => error.message);
  expect(failed).toContain("unreachable");
  expect(wakes.size).toBe(0);

  const cancel = new AbortController();
  const ended = client
    .request({ method: "events/stream", params: { name: "test.item", arguments: { prefix: "" } } }, z.any(), {
      signal: cancel.signal,
    })
    .catch(() => undefined);
  await until(() => notes.some((note) => note.method === "notifications/events/event"));
  expect(notes.find((note) => note.method === "notifications/events/event")?.params.data).toEqual({ value: "during" });
  cancel.abort();
  await ended;
});
