import { type PullRequest, type Stage, stageOf } from "./pull-requests";
import { repositoryName, type Session, sessionDirectory } from "./sessions";
import { tilde } from "./tui";

export type DetailOptions = {
  /** The session's pull requests. */
  prs?: readonly PullRequest[];
  /** Uncommitted files in its checkout, once counted. */
  changes?: number;
  /** Files the session's agent has edited, from its transcript. */
  edited?: number;
  /** A repository name already worked out for the directory. */
  repository?: string;
};

/** One `·`-separated part of the detail line; a pull request carries its stage so the caller can colour its dot. */
export type DetailPart = { text: string; stage?: Stage };

/** The newest pull request first. */
export function newestFirst(prs: readonly PullRequest[]): PullRequest[] {
  return [...prs].sort((a, b) => b.number - a.number);
}

/** The expanded line under a session: which repository, worktree, branch, every pull request and how much changed. */
export function sessionDetail(
  session: Session,
  { prs = [], changes = 0, edited = 0, repository }: DetailOptions = {},
): DetailPart[] {
  const directory = sessionDirectory(session);
  const branch = session.branch;
  const defaultBranch = branch === "main" || branch === "master";
  const pulls: DetailPart[] = defaultBranch
    ? []
    : prs.length
      ? newestFirst(prs).map((pr) => ({ text: `#${pr.number} ●`, stage: stageOf(pr) }))
      : [{ text: "no PR yet" }];
  return [
    { text: repository ?? repositoryName(directory) },
    { text: tilde(directory) },
    ...(branch ? [{ text: branch }] : []),
    ...pulls,
    ...(changes ? [{ text: `${changes} changed` }] : []),
    ...(edited ? [{ text: `${edited} ${edited === 1 ? "file" : "files"} edited · e review` }] : []),
  ].filter((part) => part.text);
}
