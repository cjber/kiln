import { basename } from "node:path";
import { type PullRequest, stageOf } from "./dashboard";
import { sessionAction } from "./launcher";
import { sessionStatus, sessionTitle } from "./session-list";
import { answersTo, type Session, sessionIdentity, sessionRepository } from "./sessions";

export type BlockerTone = "attention" | "danger" | "ready" | "done";
export type ActiveTone = "active" | "ready" | "attention" | "muted";

export type OrchestratorBlocker = {
  number: number;
  session: Session;
  identity: string;
  title: string;
  detail: string;
  repo: string;
  tone: BlockerTone;
  context: string;
  pr?: PullRequest;
};

export type OrchestratorActive = {
  session: Session;
  identity: string;
  title: string;
  state: string;
  tone: ActiveTone;
  context: string;
  pr?: PullRequest;
};

export type OrchestratorDone = {
  session: Session;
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
  lastAgentText?: ReadonlyMap<string, string>;
};

const newest = (prs: readonly PullRequest[]): PullRequest | undefined =>
  [...prs].sort((left, right) => right.number - left.number)[0];

function prState(pr: PullRequest): string {
  if (pr.state === "MERGED") return `PR #${pr.number} merged`;
  if (pr.state === "CLOSED") return `PR #${pr.number} closed`;
  if (pr.draft) return `PR #${pr.number} draft`;
  if (pr.checks.failed > 0) return `PR #${pr.number} failing (${pr.checks.failed} failed)`;
  if (pr.checks.running > 0) return `PR #${pr.number} checks (${pr.checks.running} running)`;
  if (pr.queued) return `PR #${pr.number} queued`;
  if (pr.mergeable === "CONFLICTING") return `PR #${pr.number} conflicts`;
  return `PR #${pr.number} green`;
}

function oneLine(text: string | undefined): string {
  return text?.replace(/\s+/g, " ").trim() ?? "";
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

export function classifySessions(
  sessions: readonly Session[],
  pulls: ReadonlyMap<string, PullRequest[]>,
  options: ClassifyOptions = {},
): OrchestratorStatus {
  const pending: { tier: number; item: OrchestratorBlocker }[] = [];
  const active: OrchestratorActive[] = [];
  const done: OrchestratorDone[] = [];
  const seen = new Set<string>();

  for (const session of sessions) {
    if (options.excludeIdentity && answersTo(session, options.excludeIdentity)) continue;
    if (options.excludePane && session.place.kind === "kiln" && session.place.name === options.excludePane) continue;
    const identity = sessionIdentity(session);
    if (seen.has(identity)) continue;
    seen.add(identity);

    const prs = pulls.get(identity) ?? [];
    const openPrs = prs.filter((pr) => pr.state === "OPEN").sort((left, right) => right.number - left.number);
    const openPr = openPrs[0];
    const failingPr = openPrs.find((pr) => pr.checks.failed > 0 || pr.mergeable === "CONFLICTING");
    const greenPr = openPrs.find(
      (pr) => !pr.draft && !pr.queued && pr.mergeable !== "CONFLICTING" && stageOf(pr) === "green",
    );
    const mergedPr = openPr ? undefined : newest(prs.filter((pr) => pr.state === "MERGED"));

    const repository = sessionRepository(session);
    const repo = session.place.kind === "cloud" ? session.place.title : basename(repository) || repository;
    const contextFor = (pr: PullRequest | undefined) => {
      const text = oneLine(options.lastAgentText?.get(identity));
      return text || fallbackContext(session, pr);
    };

    const waiting = session.lifecycle === undefined && session.activity === "waiting";
    const completed = session.lifecycle === "completed";
    const idle = session.lifecycle === undefined && session.activity === "idle";
    const closeable = "verb" in sessionAction(session);
    const title = sessionTitle(session);

    let blocker: { tier: number; detail: string; tone: BlockerTone; pr?: PullRequest } | undefined;
    if (waiting) {
      const pr = failingPr ?? openPr;
      blocker = { tier: 0, detail: "needs input", tone: "attention", pr };
    } else if (failingPr) {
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
      blocker = {
        tier: 2,
        detail: `PR #${greenPr.number} green · ready to merge`,
        tone: "ready",
        pr: greenPr,
      };
    } else if ((completed || (idle && mergedPr)) && closeable) {
      blocker = {
        tier: 3,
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
          context: contextFor(blocker.pr),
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
        context: contextFor(mergedPr),
        ...(mergedPr ? { pr: mergedPr } : {}),
      });
      continue;
    }

    const state =
      session.lifecycle === "stopped"
        ? "stopped · Enter resumes"
        : openPr
          ? prState(openPr)
          : sessionStatus(session).label;
    active.push({
      session,
      identity,
      title,
      state,
      tone: activeTone(session, openPr),
      context: contextFor(openPr),
      ...(openPr ? { pr: openPr } : {}),
    });
  }

  pending.sort(
    (left, right) =>
      left.tier - right.tier || (right.item.session.lastActiveAt ?? 0) - (left.item.session.lastActiveAt ?? 0),
  );
  const needsYou = pending.map(({ item }, index) => ({ ...item, number: index + 1 }));

  return { needsYou, active, done };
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
    .map((item) => `${item.number}. [${item.identity}] (${item.repo}) ${item.title} - ${item.detail}`)
    .join("\n");
}
