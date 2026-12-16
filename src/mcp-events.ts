import type { ServerContext, ServerExtension } from "@modelcontextprotocol/server";
import { INVALID_PARAMS, ProtocolError, SUBSCRIPTION_ID_META_KEY } from "@modelcontextprotocol/server";
import { z } from "zod";

/** The MCP Events extension (SEP-3415, protocol revision 2026-07-28): `events/list`, `events/stream` and `events/poll`. */
export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
const NOT_FOUND = -32023;
/** The heartbeat a stream gets when its client asks for none, and the shortest it is granted. */
const DEFAULT_HEARTBEAT_MS = 30_000;
const MIN_HEARTBEAT_MS = 5_000;

/** One occurrence before the server adds its type name; `cursor` is the position just after it. */
export type Occurrence = { eventId: string; timestamp: string; data: Record<string, unknown>; cursor: string };

/** What a check found since `cursor`, oldest first, and the position to check from next. */
export type Checked = { events: Occurrence[]; cursor: string };

/**
 * An event type. `check` reads what happened after `cursor`; a null cursor means "from now", so it returns the current
 * position and, unless the type says otherwise in its description, no events. `watch` calls `wake` whenever something
 * may have changed, until `signal` aborts; a stream checks again on each wake.
 */
export type EventSource<Schema extends z.ZodType<Record<string, unknown>>> = {
  name: string;
  title: string;
  description: string;
  input: Schema;
  payload: z.ZodType;
  /** How long a poller should wait before polling again. */
  pollMs: number;
  check(args: z.infer<Schema>, cursor: string | null): Promise<Checked>;
  watch(args: z.infer<Schema>, wake: () => void, signal: AbortSignal): void;
};

// biome-ignore lint/suspicious/noExplicitAny: a registry holds sources of different argument types.
type AnySource = EventSource<any>;

const listParams = z.looseObject({ cursor: z.string().optional() });
const subscriptionParams = z.looseObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().nonnegative().optional(),
});
const streamParams = subscriptionParams.extend({ heartbeatMs: z.number().nonnegative().optional() });
const pollParams = subscriptionParams.extend({ maxEvents: z.number().int().positive().optional() });

function resolve(sources: readonly AnySource[], name: string, args: Record<string, unknown> | undefined) {
  const source = sources.find((candidate) => candidate.name === name);
  if (!source) throw new ProtocolError(NOT_FOUND, `no event type is called ${name}`);
  const parsed = source.input.safeParse(args ?? {});
  if (!parsed.success)
    throw new ProtocolError(INVALID_PARAMS, `invalid arguments for ${name}: ${parsed.error.message}`);
  return { source, args: parsed.data as Record<string, unknown> };
}

const errorObject = (error: unknown) => ({
  code: error instanceof ProtocolError ? error.code : -32603,
  message: error instanceof Error ? error.message : String(error),
});

/**
 * Runs one push subscription until the client cancels it: `active`, then each event as a check finds it, with a
 * heartbeat after every quiet `heartbeatMs`. Checks never overlap; wakes during one run it once more afterwards.
 */
async function stream(
  source: AnySource,
  args: Record<string, unknown>,
  params: z.infer<typeof streamParams>,
  ctx: ServerContext,
): Promise<Record<string, unknown>> {
  const { id } = ctx.mcpReq;
  // Ends with the request, and also when the stream fails to start, so a watcher never outlives its subscription.
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.mcpReq.signal, stop.signal]);
  const _meta = { [SUBSCRIPTION_ID_META_KEY]: id };
  const notify = (method: string, body: Record<string, unknown>) =>
    ctx.mcpReq.notify({ method, params: { ...body, _meta } }).catch(() => undefined);
  const heartbeatMs = Math.max(MIN_HEARTBEAT_MS, params.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
  let position = params.cursor ?? null;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  const armHeartbeat = () => {
    clearTimeout(heartbeat);
    if (signal.aborted) return;
    heartbeat = setTimeout(() => {
      void notify("notifications/events/heartbeat", { cursor: position });
      armHeartbeat();
    }, heartbeatMs);
  };
  const deliver = async (found: Checked) => {
    for (const event of found.events) await notify("notifications/events/event", { ...event, name: source.name });
    position = found.cursor;
    if (found.events.length) armHeartbeat();
  };

  // Checks never overlap: a wake during one runs one more check after it. The first check holds the same guard, and
  // the source is watched before it runs, so nothing that happens while it reads is missed.
  let running = true;
  let again = false;
  const drain = async () => {
    while (again && !signal.aborted) {
      again = false;
      try {
        const found = await source.check(args, position);
        if (!signal.aborted) await deliver(found);
      } catch (error) {
        // A failed read (GitHub unreachable, a busy mailbox) leaves the subscription open; the next wake tries again.
        if (!signal.aborted) await notify("notifications/events/error", { error: errorObject(error) });
      }
    }
    running = false;
  };
  const wake = () => {
    again = true;
    if (running || signal.aborted) return;
    running = true;
    void drain();
  };
  const ended = new Promise<void>((done) => {
    if (signal.aborted) done();
    else signal.addEventListener("abort", () => done(), { once: true });
  });
  try {
    source.watch(args, wake, signal);
    const start = await source.check(args, position);
    await notify("notifications/events/active", { cursor: position ?? start.cursor, truncated: false, heartbeatMs });
    await deliver(start);
    armHeartbeat();
    void drain();
    await ended;
  } finally {
    stop.abort();
    clearTimeout(heartbeat);
  }
  return { resultType: "complete", _meta };
}

/** The extension that offers `sources` for push and poll delivery. */
export function eventsExtension(sources: readonly AnySource[]): ServerExtension {
  return {
    id: EVENTS_EXTENSION,
    setup(ctx) {
      ctx.capability({});
      ctx.setRequestHandler("events/list", { params: listParams }, () => ({
        events: sources.map((source) => ({
          name: source.name,
          title: source.title,
          description: source.description,
          delivery: ["push", "poll"],
          inputSchema: z.toJSONSchema(source.input),
          payloadSchema: z.toJSONSchema(source.payload),
        })),
      }));
      ctx.setRequestHandler("events/stream", { params: streamParams }, (params, request) => {
        const { source, args } = resolve(sources, params.name, params.arguments);
        return stream(source, args, params, request);
      });
      ctx.setRequestHandler("events/poll", { params: pollParams }, async (params) => {
        const { source, args } = resolve(sources, params.name, params.arguments);
        const found = await source.check(args, params.cursor ?? null);
        const events = found.events.slice(0, params.maxEvents);
        const hasMore = events.length < found.events.length;
        return {
          events: events.map((event) => ({ ...event, name: source.name })),
          cursor: hasMore ? (events.at(-1)?.cursor ?? found.cursor) : found.cursor,
          truncated: false,
          hasMore,
          nextPollMs: source.pollMs,
        };
      });
    },
  };
}
