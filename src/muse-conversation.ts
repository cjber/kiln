import { realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { clip, type Item, type Page, readConversation } from "./conversation";
import { isMuseSessionId, museDataHome } from "./muse";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Muse writes `recorded_at` in microseconds; a phone item carries milliseconds. */
function timestamp(value: unknown): number | undefined {
  const parsed =
    typeof value === "number" ? Math.trunc(value / 1_000) : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

function baseId(record: Record<string, unknown>, preferred: unknown): string {
  if (typeof preferred === "string" && preferred) return preferred;
  if (typeof record.id === "string" && record.id) return record.id;
  if (typeof record.sequence === "number") return `muse:${record.sequence}`;
  return "muse";
}

function userItems(record: Record<string, unknown>, payload: Record<string, unknown>, at: number | undefined): Item[] {
  const messages = Array.isArray(payload.model_messages) ? payload.model_messages : [];
  const texts: string[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (typeof message.content === "string") {
      texts.push(message.content);
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (isRecord(part) && part.kind === "text" && typeof part.text === "string") texts.push(part.text);
    }
  }
  const shown = texts.map((text) => text.trim()).filter(Boolean);
  if (!shown.length) return [];
  const id = baseId(record, payload.intent_id);
  return shown.map((text, index) => ({
    id: shown.length === 1 ? id : `${id}:${index}`,
    at,
    kind: "you" as const,
    text: clip(text),
  }));
}

/** The items one Muse session log record holds: only user intent text and committed assistant text. */
function recordItems(record: Record<string, unknown>): Item[] {
  if (!isRecord(record.payload)) return [];
  const payload = record.payload;
  const at = timestamp(record.recorded_at);
  if (record.payload_type === "runtime.user_intent.accepted") return userItems(record, payload, at);
  if (record.payload_type !== "runtime.session" || payload.kind !== "run" || !isRecord(payload.event)) return [];
  const event = payload.event;
  if (event.kind !== "assistant_message_committed" || typeof event.text !== "string") return [];
  const text = event.text.trim();
  if (!text) return [];
  return [{ id: baseId(record, event.message_id), at, kind: "agent", text: clip(text) }];
}

function sessionLog(id: string): string | undefined {
  if (!isMuseSessionId(id)) return undefined;
  try {
    const root = join(museDataHome(), "sessions");
    const realRoot = realpathSync(root);
    const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    for (const match of new Bun.Glob(`*/*/*/${id}/session.jsonl`).scanSync({ cwd: root, absolute: true })) {
      let resolved: string;
      try {
        resolved = realpathSync(match);
        if (!resolved.startsWith(prefix) || !statSync(resolved).isFile()) continue;
      } catch {
        continue;
      }
      return resolved;
    }
  } catch {
    // A missing data home or sessions directory has no Muse session to read.
  }
  return undefined;
}

/** Read a Muse session log by its id under `museDataHome`, or undefined when no such log exists. */
export function museConversationReader(id: string): ((cursor?: string) => Page) | undefined {
  const path = sessionLog(id);
  return path ? (cursor) => readConversation(path, cursor, 200, recordItems, 200) : undefined;
}
