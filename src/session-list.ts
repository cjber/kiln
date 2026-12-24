import { hostname } from "node:os";
import { basename } from "node:path";
import { offlineTime } from "./offline-time";
import { groupName, type SessionSort, sortSessions } from "./session-sort";
import { agentName, type Session, sessionDirectory, sessionIdentity, sessionRepository, treeParents } from "./sessions";

export function sessionTitle(session: Session): string {
  const title = session.place.kind === "cloud" ? session.place.title : session.title;
  return (
    title?.replace(/\s+/g, " ").trim() ||
    session.id ||
    `${agentName(session.agent)}${session.pid ? ` · pid ${session.pid}` : ""}`
  );
}

/** This computer's short hostname, without any domain suffix. */
export function localComputerName(): string {
  const name = hostname();
  return name.split(".")[0] || name;
}

/**
 * The computer a session runs on: a remote device's configured name, or this computer's short hostname. A Nebula
 * run names its own, or `cloud`; any other cloud task runs on none.
 */
export function sessionComputer(session: Session): string | undefined {
  if (session.place.kind === "cloud") return session.place.nebula?.computer;
  return session.remote ? session.remote.device.name : localComputerName();
}

/** A title for an alert, which has no computer column: a session on another computer names it. */
export function alertTitle(title: string, remote: string | undefined): string {
  return remote ? `${title} (${remote})` : title;
}

export type Tone = "active" | "attention" | "ready" | "done" | "muted";

/** What a session is doing, in the words and emphasis every view shows. The filter matches the label. */
export function sessionStatus(session: Session): { label: string; hint: string; tone: Tone } {
  if (session.remote?.offlineSince !== undefined)
    return {
      label: "offline",
      hint: `${session.remote.device.name} offline since ${offlineTime(session.remote.offlineSince)}`,
      tone: "muted",
    };
  switch (session.lifecycle) {
    case "completed":
      return { label: "completed", hint: "completed · Enter attaches", tone: "done" };
    case "stopped":
      return { label: "stopped", hint: "stopped · Enter resumes", tone: "muted" };
    case undefined:
      break;
  }
  switch (session.activity) {
    case "working":
      return { label: "working", hint: "working", tone: "active" };
    case "waiting":
      return { label: "needs input", hint: "needs your input", tone: "attention" };
    case "idle":
      return { label: "ready", hint: "ready for a prompt", tone: "ready" };
    case undefined:
      return { label: "unknown", hint: "status unavailable from provider", tone: "muted" };
  }
}

export type ListRow =
  | { kind: "header"; key: string; name: string; directory?: string }
  | { kind: "session"; key: string; session: Session; depth: number; children: number; open: boolean };

/** Group sessions and reveal matching or expanded children beneath their parent. */
export function sessionRows(
  sessions: readonly Session[],
  order: SessionSort,
  filter: string,
  expanded: ReadonlySet<string>,
): ListRow[] {
  const ordered = sortSessions(sessions, order);
  const parents = treeParents(ordered);
  const children = new Map<Session, Session[]>();
  for (const session of ordered) {
    const parent = parents.get(session);
    if (!parent) continue;
    const group = children.get(parent) ?? [];
    group.push(session);
    children.set(parent, group);
  }
  const needle = filter.trim().toLowerCase();
  const matches = (session: Session): boolean =>
    !needle ||
    `${sessionTitle(session)} ${sessionComputer(session) ?? ""} ${session.agent} ${sessionDirectory(session)} ${session.branch ?? ""} ${session.lifecycle ?? session.activity ?? ""} ${sessionStatus(session).label} ${session.place.kind} ${session.place.kind === "cloud" && session.place.nebula ? `nebula ${session.place.nebula.group} ${session.place.nebula.doing}` : ""}`
      .toLowerCase()
      .includes(needle);
  const matching = new Set(ordered.filter(matches));
  if (needle)
    for (const session of [...matching]) {
      for (let parent = parents.get(session); parent && !matching.has(parent); parent = parents.get(parent)) {
        matching.add(parent);
      }
    }
  const roots = ordered.filter((session) => !parents.get(session) && matching.has(session));
  // A collapsed parent still shows the path to any descendant waiting for input, so the header count is never invisible.
  const attention = new Set<Session>();
  for (const session of matching) {
    if (session.lifecycle || session.activity !== "waiting") continue;
    for (let node: Session | undefined = session; node && !attention.has(node); node = parents.get(node))
      attention.add(node);
  }
  const grouped = order === "project" || order === "directory";
  const groupDirectory = order === "project" ? sessionRepository : sessionDirectory;
  const groups = new Map<string, Session[]>();
  for (const root of roots) {
    const key = grouped
      ? root.place.kind === "cloud"
        ? root.place.nebula
          ? `nebula:${root.place.nebula.group}`
          : `task:${root.agent}:${root.place.id}`
        : `dir:${root.remote ? `remote:${root.remote.device.name}:` : ""}${groupDirectory(root)}`
      : "all";
    const group = groups.get(key) ?? [];
    group.push(root);
    groups.set(key, group);
  }
  const rows: ListRow[] = [];
  const seen = new Set<Session>();
  const append = (root: Session) => {
    const pending = [{ session: root, depth: 0 }];
    while (pending.length) {
      const item = pending.pop();
      if (!item) continue;
      const { session, depth } = item;
      if (seen.has(session) || !matching.has(session)) continue;
      seen.add(session);
      const descendants = (children.get(session) ?? []).filter((child) => matching.has(child));
      const key = sessionIdentity(session);
      rows.push({ kind: "session", key, session, depth, children: descendants.length, open: expanded.has(key) });
      const shown = expanded.has(key) || needle ? descendants : descendants.filter((child) => attention.has(child));
      for (let index = shown.length - 1; index >= 0; index--) {
        const child = shown[index];
        if (child) pending.push({ session: child, depth: depth + 1 });
      }
    }
  };
  for (const [key, group] of groups) {
    const first = group[0];
    if (!first) continue;
    if (grouped)
      rows.push({
        kind: "header",
        key,
        name: groupName(first, (session) => basename(groupDirectory(session)) || groupDirectory(session)),
        directory: first.place.kind === "cloud" ? undefined : groupDirectory(first),
      });
    for (const session of group) append(session);
  }
  return rows;
}

/** The rows a cursor can rest on; selection is an index into this. */
export function visibleSessions(rows: readonly ListRow[]): Session[] {
  return rows.flatMap((row) => (row.kind === "session" ? [row.session] : []));
}

/** The cursor follows a session by identity; `index` is where it rests when that session is gone. */
export type Selection = { key?: string; index: number };

export function selectionAt(visible: readonly Session[], index: number): Selection {
  const clamped = Math.max(0, Math.min(visible.length - 1, index));
  const session = visible[clamped];
  return { key: session && sessionIdentity(session), index: clamped };
}

export function resolveSelection(visible: readonly Session[], selection: Selection): Selection {
  const found = selection.key === undefined ? -1 : visible.findIndex((row) => sessionIdentity(row) === selection.key);
  return selectionAt(visible, found >= 0 ? found : selection.index);
}

/** The lines a row takes: an expanded session adds its detail line under its title. */
export function rowHeight(row: ListRow): number {
  return row.kind === "session" && row.open ? 2 : 1;
}

/**
 * The rows that fit `size` lines with the cursor's row in view. Once a group's heading scrolls off the top, it stays
 * pinned above its rows, so every visible row still shows its directory.
 */
export function viewport(
  rows: readonly ListRow[],
  selected: number,
  size: number,
): { pinned?: Extract<ListRow, { kind: "header" }>; rows: ListRow[] } {
  if (size <= 0 || !rows.length) return { pinned: undefined, rows: [] };
  const cursor = Math.max(0, Math.min(rows.length - 1, selected));
  let start = cursor;
  let used = rowHeight(rows[start] as ListRow);
  while (start > 0) {
    const previous = rowHeight(rows[start - 1] as ListRow);
    if (used + previous > size) break;
    used += previous;
    start--;
  }
  const header = (before: number) =>
    rows.slice(0, before).findLast((row): row is Extract<ListRow, { kind: "header" }> => row.kind === "header");
  let pinned: Extract<ListRow, { kind: "header" }> | undefined;
  if (start > 0 && rows[start]?.kind !== "header") {
    // A pinned heading takes one line; drop the earliest rows until the cursor's row still fits beside it.
    while (used + 1 > size && start < cursor) {
      used -= rowHeight(rows[start] as ListRow);
      start++;
    }
    const candidate = rows[start]?.kind === "header" ? undefined : header(start);
    if (candidate && used + 1 <= size) pinned = candidate;
  }
  const budget = size - (pinned ? 1 : 0);
  const shown: ListRow[] = [];
  let shownLines = 0;
  for (let index = start; index < rows.length; index++) {
    const row = rows[index] as ListRow;
    const height = rowHeight(row);
    if (shown.length && shownLines + height > budget) break;
    shown.push(row);
    shownLines += height;
  }
  return { pinned, rows: shown };
}
