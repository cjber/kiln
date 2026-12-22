import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { agyHome, isAgyConversationId, scanProtobuf } from "./agy";
import { clip, type Item, type Page } from "./conversation";
import type { LimitHit } from "./muse-limit";

/** CortexStepType values that carry a user message or an assistant reply. */
const userInputStep = 14;
const plannerResponseStep = 15;
const errorMessageStep = 17;

/** CortexStepStatus: pending, running, generating, waiting and queued steps are still being written. */
const incompleteStatuses = new Set([1, 2, 8, 9, 11]);
/**
 * CortexStepStatus: completed, canceled, errored, interrupted and cleared steps can carry a visible reply.
 * Status 5 (CLEARED) is user-visible history that agy dropped from model context on compaction; its payload
 * remains intact, so the reader keeps it.
 */
const visibleStatuses = new Set([3, 5, 6, 7, 12]);

const pageLimit = 200;
/** A call inspects at most this many step rows and payload bytes, whichever comes first. */
const maxScanRows = 2_000;
const maxScanBytes = 4 * 1024 * 1024;
/** A single step_payload larger than this is skipped rather than loaded or decoded. */
const maxPayloadBytes = 1_000_000;

const stepFields = new Set([1, 5, 19, 20]);
const limitStepFields = new Set([1, 5, 24]);
const metadataFields = new Set([1]);
const timestampFields = new Set([1, 2]);
const userInputFields = new Set([1, 2]);
const plannerResponseFields = new Set([1, 8]);

type FieldValue = { wire: number; value: bigint | Uint8Array };
type Fields = Map<number, FieldValue>;

/**
 * Read only the wanted fields of one protobuf message, validating every field's wire format and bounds. A malformed
 * message returns undefined; fields not wanted are skipped without decoding their bytes.
 */
function readMessage(raw: Uint8Array, wanted: ReadonlySet<number>): Fields | undefined {
  const fields: Fields = new Map();
  const valid = scanProtobuf(raw, (number, wire, value) => {
    if (wanted.has(number)) fields.set(number, { wire, value });
    return true;
  });
  return valid ? fields : undefined;
}

function messageField(fields: Fields, number: number): Uint8Array | undefined {
  const field = fields.get(number);
  return field?.wire === 2 && field.value instanceof Uint8Array ? field.value : undefined;
}

function stringField(fields: Fields, number: number): string | undefined {
  const bytes = messageField(fields, number);
  return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}

function varintField(fields: Fields, number: number): bigint | undefined {
  const field = fields.get(number);
  return field?.wire === 0 && typeof field.value === "bigint" ? field.value : undefined;
}

/** `CortexStepMetadata.created_at` (field 1) in milliseconds, when present and in range. */
function stepTime(fields: Fields): number | undefined {
  const metadataBytes = messageField(fields, 5);
  if (!metadataBytes) return undefined;
  const metadata = readMessage(metadataBytes, metadataFields);
  const createdBytes = metadata && messageField(metadata, 1);
  if (!createdBytes) return undefined;
  const created = readMessage(createdBytes, timestampFields);
  if (!created) return undefined;
  const seconds = varintField(created, 1);
  if (seconds === undefined || seconds < 0n || seconds > 9_007_199_254_740n) return undefined;
  const nanos = varintField(created, 2) ?? 0n;
  if (nanos < 0n || nanos >= 1_000_000_000n) return undefined;
  const at = Number(seconds) * 1000 + Math.floor(Number(nanos) / 1_000_000);
  return Number.isSafeInteger(at) ? at : undefined;
}

/** All length-delimited values of one field in `raw`, validating the whole message; undefined when malformed. */
function messageFields(raw: Uint8Array, wanted: number): Uint8Array[] | undefined {
  const parts: Uint8Array[] = [];
  const valid = scanProtobuf(raw, (field, wire, value) => {
    if (field !== wanted) return true;
    if (wire !== 2 || !(value instanceof Uint8Array)) return false;
    parts.push(value);
    return true;
  });
  return valid ? parts : undefined;
}

function errorDetails(raw: Uint8Array): { code?: bigint; messages: string[] } | undefined {
  let code: bigint | undefined;
  const messages: string[] = [];
  const valid = scanProtobuf(raw, (field, wire, value) => {
    if (field === 7 && wire === 0 && typeof value === "bigint") code = value;
    else if (field === 10 && wire === 2 && value instanceof Uint8Array) messages.push(new TextDecoder().decode(value));
    return true;
  });
  return valid ? { code, messages } : undefined;
}

/** A provider quota refusal inside one ErrorInfo JSON string, when its reset is still in the future. */
function quotaReset(text: string, now: number): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const info = parsed as { reason?: unknown; metadata?: unknown; quotaResetTimeStamp?: unknown };
  if (info.reason !== "QUOTA_EXHAUSTED") return undefined;
  const metadata =
    info.metadata && typeof info.metadata === "object" && !Array.isArray(info.metadata)
      ? (info.metadata as { quotaResetTimeStamp?: unknown })
      : undefined;
  const stamp = metadata?.quotaResetTimeStamp ?? info.quotaResetTimeStamp;
  if (typeof stamp !== "string") return undefined;
  const reset = Date.parse(stamp);
  return Number.isFinite(reset) && reset > now ? reset : undefined;
}

/**
 * An Antigravity refusal step carries `CortexStepErrorMessage` in field 24. Its field 3 is the error details: field 7
 * is the HTTP code and repeated field 10 holds JSON strings, one of which is the provider's `ErrorInfo` with reason
 * `QUOTA_EXHAUSTED` and `metadata.quotaResetTimeStamp`. Only a 429 with a future reset is an exhausted account.
 */
function limitStep(row: StepRow, now: number): LimitHit | undefined {
  if (!(row.payload instanceof Uint8Array)) return undefined;
  if (row.step_type !== errorMessageStep || row.status !== 3) return undefined;
  const fields = readMessage(row.payload, limitStepFields);
  if (!fields || varintField(fields, 1) !== BigInt(errorMessageStep)) return undefined;
  const bodyBytes = messageField(fields, 24);
  if (!bodyBytes) return undefined;
  const observedAt = stepTime(fields);
  const bodies = messageFields(bodyBytes, 3);
  if (!bodies) return undefined;
  for (const detailsBytes of bodies) {
    const details = errorDetails(detailsBytes);
    if (details?.code !== 429n) continue;
    for (const text of details.messages) {
      const resetsAt = quotaReset(text, now);
      if (resetsAt !== undefined) return { resetsAt, ...(observedAt !== undefined ? { observedAt } : {}) };
    }
  }
  return undefined;
}

/**
 * The user's text in `CortexStepUserInput` (Step field 19): the CLI writes the visible prompt in `user_response`
 * (field 2); older or other writers use `query` (field 1). Scope items and configuration are never read.
 */
function userText(fields: Fields): string | undefined {
  const bodyBytes = messageField(fields, 19);
  if (!bodyBytes) return undefined;
  const body = readMessage(bodyBytes, userInputFields);
  if (!body) return undefined;
  const response = stringField(body, 2);
  if (response?.trim()) return response;
  const query = stringField(body, 1);
  return query?.trim() ? query : undefined;
}

/**
 * The visible reply in `CortexStepPlannerResponse` (Step field 20): `modified_response` (field 8) when set, else
 * `response` (field 1). Thinking, tool calls, steps and metadata are never read.
 */
function assistantText(fields: Fields): string | undefined {
  const bodyBytes = messageField(fields, 20);
  if (!bodyBytes) return undefined;
  const body = readMessage(bodyBytes, plannerResponseFields);
  if (!body) return undefined;
  const modified = stringField(body, 8);
  if (modified?.trim()) return modified;
  const response = stringField(body, 1);
  return response?.trim() ? response : undefined;
}

type StepRow = {
  idx: number;
  step_type: number;
  status: number;
  payload: Uint8Array | null;
};

/** One user or visible assistant item from a stored `gemini_coder.Step` protobuf payload. */
function stepItem(row: StepRow): Item | undefined {
  if (!(row.payload instanceof Uint8Array)) return undefined;
  const fields = readMessage(row.payload, stepFields);
  if (!fields) return undefined;
  const type = varintField(fields, 1);
  if (Number(type) !== row.step_type) return undefined;
  const text = row.step_type === userInputStep ? userText(fields) : assistantText(fields);
  if (!text?.trim()) return undefined;
  return {
    id: String(row.idx),
    at: stepTime(fields),
    kind: row.step_type === userInputStep ? "you" : "agent",
    text: clip(text.trim()),
  };
}

const columns =
  "idx, step_type, status, CASE WHEN length(step_payload) <= ? THEN step_payload ELSE NULL END AS payload";

/** A first read walks backwards. When a reply is being written, retry from that step on the next poll. */
function readPage(path: string, start?: number): Page {
  const db = new Database(path, { readonly: true });
  try {
    const tail = start === undefined;
    const rows = db.query<StepRow, [number, number]>(
      `SELECT ${columns} FROM steps WHERE step_type IN (${userInputStep}, ${plannerResponseStep})
       AND idx >= ? ORDER BY idx ${tail ? "DESC" : "ASC"} LIMIT ${maxScanRows}`,
    );
    const items: Item[] = [];
    let next = start;
    let bytes = 0;
    for (const row of rows.iterate(maxPayloadBytes, start ?? 0)) {
      if (incompleteStatuses.has(row.status)) {
        next = row.idx;
        if (!tail) break;
        items.length = 0;
      } else {
        if (!tail || next === undefined) next = row.idx + 1;
        if (visibleStatuses.has(row.status)) {
          const item = stepItem(row);
          if (item) items.push(item);
        }
      }
      bytes += row.payload?.byteLength ?? 0;
      if (items.length >= pageLimit || bytes >= maxScanBytes) break;
    }
    return { items: tail ? items.reverse() : items, cursor: String(next ?? 0), reset: tail };
  } finally {
    db.close();
  }
}

/** The newest step row alone decides whether the conversation stopped on a provider quota refusal. */
function readConversationLimit(path: string, now: number): LimitHit | undefined {
  const db = new Database(path, { readonly: true });
  try {
    const row = db
      .query<StepRow, [number]>(
        `SELECT idx, step_type, status, CASE WHEN length(step_payload) <= ? THEN step_payload ELSE NULL END AS payload
         FROM steps ORDER BY idx DESC LIMIT 1`,
      )
      .get(maxPayloadBytes);
    return row ? limitStep(row, now) : undefined;
  } finally {
    db.close();
  }
}

/**
 * The quota refusal an interactive agy conversation currently ends on, read from the last step of its database
 * opened read-only. Only a last step that is a 429 `QUOTA_EXHAUSTED` error with a parseable future reset is a
 * limit; a later user step, another reason, or a throttle without a reset is not.
 */
export function agyConversationLimit(id: string, now = Date.now()): LimitHit | undefined {
  if (!isAgyConversationId(id)) return undefined;
  const path = join(agyHome(), "conversations", `${id}.db`);
  if (!existsSync(path)) return undefined;
  try {
    return readConversationLimit(path, now);
  } catch {
    return undefined;
  }
}

/**
 * Read a conversation's user messages and visible assistant replies from Agy's `conversations/<id>.db`, opened
 * read-only. Only a canonical conversation UUID names a database under Agy's home; there is no path argument, and
 * reasoning, tool calls/results, system steps and all other private fields are ignored.
 *
 * The cursor is the next `steps.idx` to read (`"0"` reads from the first row). No cursor, or a cursor that is not a
 * non-negative integer, resets to the last 200 visible items; a valid cursor returns only complete rows from that idx
 * onward. A step still generating stops the page before it, so the cursor stays on that step until it finishes.
 */
export function agyConversationReader(id: string): ((cursor?: string) => Page) | undefined {
  if (!isAgyConversationId(id)) return undefined;
  const path = join(agyHome(), "conversations", `${id}.db`);
  if (!existsSync(path)) return undefined;
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    db.query("SELECT idx, step_type, status, step_payload FROM steps LIMIT 0").get();
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
  return (cursor?: string) => {
    const start = cursor !== undefined && /^\d+$/.test(cursor) ? Number(cursor) : undefined;
    const resume = start !== undefined && Number.isSafeInteger(start) ? start : undefined;
    try {
      return readPage(path, resume);
    } catch {
      return { items: [], cursor: resume === undefined ? "0" : String(resume), reset: resume === undefined };
    }
  };
}
