import { basename } from "node:path";
import { type PullRequest, stageOf } from "./dashboard";
import { sessionAction } from "./launcher";
import { sessionStatus, sessionTitle } from "./session-list";
import {
  answersTo,
  nestSessions,
  type Session,
  sessionIdentity,
  sessionParents,
  sessionRepository,
  treeParents,
} from "./sessions";

export type BlockerTone = "attention" | "danger" | "ready" | "done";
export type ActiveTone = "active" | "ready" | "attention" | "muted";

export type OrchestratorBlocker = {
  number: number;
  session: Session;
  depth?: number;
  identity: string;
  title: string;
  detail: string;
  repo: string;
  tone: BlockerTone;
  context: string;
  pr?: PullRequest;
};

type OrchestratorActive = {
  session: Session;
  depth?: number;
  identity: string;
  title: string;
  state: string;
  tone: ActiveTone;
  context: string;
  pr?: PullRequest;
};

type OrchestratorDone = {
  session: Session;
  depth?: number;
  identity: string;
  summary: string;
  context: string;
  pr?: PullRequest;
};

export type OrchestratorStatus = {
  needsYou: OrchestratorBlocker[];
  active: OrchestratorActive[];
  done: OrchestratorDone[];
};

export type OrchestratorRow =
  | { kind: "needsYou"; item: OrchestratorBlocker }
  | { kind: "active"; item: OrchestratorActive }
  | { kind: "done"; item: OrchestratorDone };

export type ClassifyOptions = {
  excludeIdentity?: string;
  excludePane?: string;
  phoneDraft?: boolean;
};

const newest = (prs: readonly PullRequest[]): PullRequest | undefined =>
  [...prs].sort((left, right) => right.number - left.number)[0];

function prState(pr: PullRequest): string {
  if (pr.state === "MERGED") return `PR #${pr.number} merged`;
  if (pr.state === "CLOSED") return `PR #${pr.number} closed`;
  if (pr.checks.failed > 0) return `PR #${pr.number} failing (${pr.checks.failed} failed)`;
  if (pr.mergeable === "CONFLICTING") return `PR #${pr.number} conflicts`;
  if (pr.checks.running > 0) return `PR #${pr.number} checks (${pr.checks.running} running)`;
  if (pr.queued) return `PR #${pr.number} queued`;
  if (pr.draft) return `PR #${pr.number} draft`;
  if (pr.mergeable === "UNKNOWN" || pr.checks.passed === 0) return `PR #${pr.number} checks pending`;
  return `PR #${pr.number} green`;
}

function fallbackContext(session: Session, pr: PullRequest | undefined): string {
  const parts = [session.branch, pr ? prState(pr) : undefined, sessionStatus(session).hint].filter(Boolean);
  return parts.join(" · ");
}

function activeTone(session: Session, openPr: PullRequest | undefined): ActiveTone {
  if (session.lifecycle === "stopped" || session.activity === undefined) return "muted";
  if (openPr && openPr.checks.running > 0) return "attention";
  switch (session.activity) {
    case "working":
      return "active";
    case "idle":
      return "ready";
    case "waiting":
      return "attention";
  }
}

function isMergeReadyPr(pr: PullRequest): boolean {
  return (
    pr.state === "OPEN" &&
    !pr.draft &&
    !pr.queued &&
    pr.mergeable !== "CONFLICTING" &&
    pr.mergeable !== "UNKNOWN" &&
    pr.checks.passed > 0 &&
    stageOf(pr) === "green"
  );
}

/** Sanitize untrusted metadata (session titles, repo names) before embedding in status context blocks. */
function sanitizeMetadata(value: string): string {
  return value
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("</kiln-status>", "<\\/kiln-status>")
    .replace(/\s+/g, " ")
    .trim();
}

// Group only peers. A waiting child must stay in needs you even when its parent is working.
function nested<T extends { session: Session }>(items: T[]): T[] {
  const bySession = new Map(items.map((item) => [item.session, item]));
  const sessions = [...bySession.keys()];
  const parents = treeParents(sessions);
  const depths = new Map<Session, number>();
  return nestSessions(sessions, parents).map((session) => {
    const parent = parents.get(session);
    const depth = parent ? (depths.get(parent) ?? 0) + 1 : 0;
    depths.set(session, depth);
    const item = bySession.get(session);
    if (!item) throw new Error("Missing session in status group");
    return depth ? { ...item, depth } : item;
  });
}

export function classifySessions(
  sessions: readonly Session[],
  pulls: ReadonlyMap<string, PullRequest[]>,
  options: ClassifyOptions = {},
): OrchestratorStatus {
  const pending: { tier: number; item: OrchestratorBlocker }[] = [];
  const active: OrchestratorActive[] = [];
  const done: OrchestratorDone[] = [];
  const seen = new Set<string>();
  const claimedPrUrls = new Set<string>();

  // Process most recently active sessions first so PR-level blocker deduplication awards the PR to the freshest owner.
  // Managed workers leave PR ownership to their parent, except a live worker waiting on input.
  const parents = options.phoneDraft ? undefined : sessionParents(sessions);
  const ordered = sessions
    .filter((session) => !parents?.get(session) || (session.lifecycle === undefined && session.activity === "waiting"))
    .sort((left, right) => (right.lastActiveAt ?? 0) - (left.lastActiveAt ?? 0));

  for (const session of ordered) {
    if (options.excludeIdentity && answersTo(session, options.excludeIdentity)) continue;
    if (options.excludePane && session.place.kind === "kiln" && session.place.name === options.excludePane) continue;
    const identity = sessionIdentity(session);
    if (seen.has(identity)) continue;
    seen.add(identity);

    const prs = pulls.get(identity) ?? [];
    const openPrs = prs.filter((pr) => pr.state === "OPEN").sort((left, right) => right.number - left.number);
    const openPr = openPrs[0];
    const failingPr = openPrs.find(
      (pr) => (pr.checks.failed > 0 || pr.mergeable === "CONFLICTING") && !claimedPrUrls.has(pr.url),
    );
    const greenPr = openPrs.find((pr) => isMergeReadyPr(pr) && !claimedPrUrls.has(pr.url));
    const mergedPr = openPr ? undefined : newest(prs.filter((pr) => pr.state === "MERGED"));

    const repository = sessionRepository(session);
    const repo = session.place.kind === "cloud" ? session.place.title : basename(repository) || repository;
    const title = sessionTitle(session);

    // Stopped sessions are always resumable in `active`, never shadowed by PR blockers or marked `done`.
    if (session.lifecycle === "stopped") {
      active.push({
        session,
        identity,
        title,
        state: "stopped · Enter resumes",
        tone: "muted",
        context: fallbackContext(session, openPr),
        ...(openPr ? { pr: openPr } : {}),
      });
      continue;
    }

    const waiting = session.lifecycle === undefined && session.activity === "waiting";
    const completed = session.lifecycle === "completed";
    const idle = session.lifecycle === undefined && session.activity === "idle";
    const closeable = "verb" in sessionAction(session);

    let blocker: { tier: number; detail: string; tone: BlockerTone; pr?: PullRequest } | undefined;
    const waitingOnCi = openPrs.some((pr) => pr.checks.running > 0 || pr.queued);
    if (waiting) {
      const pr = failingPr ?? openPr;
      blocker = { tier: 0, detail: "needs input", tone: "attention", pr };
    } else if (failingPr) {
      if (!options.phoneDraft) claimedPrUrls.add(failingPr.url);
      blocker = {
        tier: 1,
        detail:
          failingPr.mergeable === "CONFLICTING"
            ? `PR #${failingPr.number} conflicts`
            : `PR #${failingPr.number} failing (${failingPr.checks.failed} failed)`,
        tone: "danger",
        pr: failingPr,
      };
    } else if (idle && greenPr) {
      if (!options.phoneDraft) claimedPrUrls.add(greenPr.url);
      blocker = {
        tier: 2,
        detail: `PR #${greenPr.number} green · ready to merge`,
        tone: "ready",
        pr: greenPr,
      };
    } else if (
      idle &&
      session.place.kind !== "cloud" &&
      !mergedPr &&
      !waitingOnCi &&
      (!openPr || !claimedPrUrls.has(openPr.url))
    ) {
      blocker = {
        tier: 3,
        detail: openPr ? `ready · ${prState(openPr)}` : "ready for input",
        tone: "ready",
        pr: openPr,
      };
    } else if ((completed || (idle && mergedPr)) && closeable) {
      blocker = {
        tier: 4,
        detail: mergedPr ? `PR #${mergedPr.number} merged · ready to close` : "completed · ready to close",
        tone: "done",
        pr: mergedPr,
      };
    }

    if (blocker) {
      pending.push({
        tier: blocker.tier,
        item: {
          number: 0,
          session,
          identity,
          title,
          detail: blocker.detail,
          repo,
          tone: blocker.tone,
          context: fallbackContext(session, blocker.pr),
          ...(blocker.pr ? { pr: blocker.pr } : {}),
        },
      });
      continue;
    }

    if (completed || (idle && mergedPr)) {
      done.push({
        session,
        identity,
        summary: mergedPr ? `PR #${mergedPr.number} merged · ${title}` : title,
        context: fallbackContext(session, mergedPr),
        ...(mergedPr ? { pr: mergedPr } : {}),
      });
      continue;
    }

    const state = openPr ? prState(openPr) : sessionStatus(session).label;
    active.push({
      session,
      identity,
      title,
      state,
      tone: activeTone(session, openPr),
      context: fallbackContext(session, openPr),
      ...(openPr ? { pr: openPr } : {}),
    });
  }

  const tiers = Map.groupBy(pending, (row) => row.tier);
  const needsYou = [...tiers]
    .sort(([a], [b]) => a - b)
    .flatMap(([, rows]) => nested(rows.map((row) => row.item)))
    .map((item, index) => ({ ...item, number: index + 1 }));

  return { needsYou, active: nested(active), done: nested(done) };
}

export function statusRows(status: OrchestratorStatus): OrchestratorRow[] {
  return [
    ...status.needsYou.map((item): OrchestratorRow => ({ kind: "needsYou", item })),
    ...status.active.map((item): OrchestratorRow => ({ kind: "active", item })),
    ...status.done.map((item): OrchestratorRow => ({ kind: "done", item })),
  ];
}

export function formatBlockerContext(needsYou: readonly OrchestratorBlocker[]): string {
  if (!needsYou.length) return "";
  return needsYou
    .map(
      (item) =>
        `${item.number}. [${sanitizeMetadata(item.identity)}] (${sanitizeMetadata(item.repo)}) ${sanitizeMetadata(item.title)} - ${sanitizeMetadata(item.detail)}`,
    )
    .join("\n");
}

/** A phone can hide rows and freeze numbering while typing. Never substitute a newly numbered session. */
export function phoneBlockers(current: readonly OrchestratorBlocker[], ids: unknown) {
  if (ids === undefined) return current;
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) return undefined;
  const byId = new Map(current.map((item) => [item.identity, item]));
  const ordered: OrchestratorBlocker[] = [];
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) return undefined;
    ordered.push({ ...item, number: ordered.length + 1 });
  }
  return ordered;
}
