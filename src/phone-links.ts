import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { claudeCloudLink } from "./cloud-links";
import type { Session } from "./sessions";

export type Handoff = { url: string; label: string; exact: boolean } | { reason: string };

/** Remote Control's bridge ID is metadata, not the local transcript's UUID. */
export function claudeBridgeLink(
  session: Session,
  root = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
): string | undefined {
  if (!session.pid || !session.id) return undefined;
  try {
    const record = JSON.parse(readFileSync(join(root, "sessions", `${session.pid}.json`), "utf8"));
    if (record.pid !== session.pid || record.sessionId !== session.id || typeof record.bridgeSessionId !== "string")
      return undefined;
    return claudeCloudLink(record.bridgeSessionId);
  } catch {
    return undefined;
  }
}

/** `opencodeLink` gives a session's sign-in path on kiln's own address, once `kiln setup` has served OpenCode. */
export function phoneHandoff(session: Session, codexHost?: string, opencodeLink?: (id: string) => string): Handoff {
  if (session.remote)
    return { reason: `Open this session on ${session.remote.device.name} from the kiln terminal list` };
  if (session.place.kind === "cloud") {
    return session.place.url
      ? { url: session.place.url, label: session.place.nebula ? "Open in Nebula" : "Open task", exact: true }
      : { reason: "This task has no verified link" };
  }
  if (session.place.kind === "saved")
    return { reason: "A restart stopped this session; resume it in kiln on your computer" };
  if (session.lifecycle) return { reason: "This job has finished; attach to it in kiln on your computer" };
  switch (session.agent) {
    case "claude": {
      const url = claudeBridgeLink(session);
      return url
        ? { url, label: "Open in Claude", exact: true }
        : { reason: "Remote Control is not enabled for this session" };
    }
    case "codex": {
      if (
        session.id &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session.id) &&
        codexHost &&
        /^slingshot:env_[A-Za-z0-9_-]+:8765$/.test(codexHost)
      ) {
        const url = new URL(`https://chatgpt.com/codex/remote/thread/${session.id}`);
        url.searchParams.set("hostId", codexHost);
        return { url: url.href, label: "Open in ChatGPT", exact: true };
      }
      return { url: "https://chatgpt.com/codex", label: "Open ChatGPT, then choose this thread", exact: false };
    }
    case "opencode":
      if (!session.opencodeService || !session.id || !/^ses_[A-Za-z0-9]+$/.test(session.id))
        return { reason: "Open this OpenCode session in kiln on your computer" };
      return opencodeLink
        ? { url: opencodeLink(session.id), label: "Open in OpenCode", exact: true }
        : { reason: "Run kiln setup to open OpenCode sessions on your phone" };
    case "pi":
      return { reason: "Open this Pi session in kiln on your computer" };
    case "muse":
      return { reason: "Open this Muse session in kiln on your computer" };
    case "agy":
      return { reason: "Open this agy session in kiln on your computer" };
    case "nebula":
      return { reason: "This run has no verified link" };
  }
}
