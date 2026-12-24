import type { Session } from "./sessions";

/** Follows cursors to the last page, keeping one row per cloud id; a repeated cursor would never end. */
export async function allPages(
  provider: string,
  load: (cursor: string | null) => Promise<{ sessions: Session[]; cursor: string | null }>,
): Promise<Session[]> {
  const sessions = new Map<string, Session>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await load(cursor);
    for (const session of page.sessions) {
      if (session.place.kind === "cloud") sessions.set(session.place.id, session);
    }
    cursor = page.cursor;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error(`${provider} repeated a pagination cursor`);
      cursors.add(cursor);
    }
  } while (cursor);
  return [...sessions.values()];
}

/** A refresh returns immediately with the last snapshot, even while the CLI is slow or unavailable. */
export function cloudCache(load: () => Promise<Session[]>, now = Date.now, refreshMs = 60_000) {
  let sessions: Session[] = [];
  let problem = "";
  let nextRefresh = 0;
  let pending = false;
  return (refresh = true) => {
    if (refresh && !pending && now() >= nextRefresh) {
      pending = true;
      nextRefresh = now() + refreshMs;
      void Promise.resolve()
        .then(load)
        .then((loaded) => {
          sessions = loaded;
          problem = "";
        })
        .catch((error: unknown) => {
          problem = `${error instanceof Error ? error.message : String(error)}; cloud rows may be stale`;
        })
        .finally(() => {
          pending = false;
        });
    }
    return { sessions, problem };
  };
}
