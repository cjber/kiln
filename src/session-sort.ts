import { basename } from "node:path";
import { nestSessions, type Session, sessionDirectory, sessionRepository } from "./sessions";

export const sessionSorts = ["last_active", "age", "harness", "directory", "project"] as const;
export type SessionSort = (typeof sessionSorts)[number];

/** The group a session is listed under: a Nebula run's Channel, another cloud task's title, or its directory. */
export function groupName(session: Session, directory: (session: Session) => string): string {
  return session.place.kind === "cloud" ? (session.place.nebula?.group ?? session.place.title) : directory(session);
}

const repositoryName = (session: Session) => basename(sessionRepository(session));

export function sortSessions(sessions: readonly Session[], order: SessionSort): Session[] {
  const compare = (left: Session, right: Session): number => {
    switch (order) {
      case "last_active":
        return (right.lastActiveAt ?? 0) - (left.lastActiveAt ?? 0);
      case "age":
        return left.startedAt - right.startedAt;
      case "harness":
        return left.agent.localeCompare(right.agent);
      case "directory":
        return groupName(left, sessionDirectory).localeCompare(groupName(right, sessionDirectory));
      case "project":
        return groupName(left, repositoryName).localeCompare(groupName(right, repositoryName));
    }
  };
  return nestSessions(
    [...sessions].sort(
      (left, right) =>
        compare(left, right) ||
        (order === "directory" || order === "project" || order === "harness"
          ? (right.lastActiveAt ?? 0) - (left.lastActiveAt ?? 0)
          : 0) ||
        sessionDirectory(left).localeCompare(sessionDirectory(right)) ||
        left.startedAt - right.startedAt,
    ),
  );
}
