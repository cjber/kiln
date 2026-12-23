import { basename } from "node:path";
import { nestSessions, type Session, sessionDirectory, sessionRepository } from "./sessions";

export const sessionSorts = ["last_active", "age", "harness", "directory", "project"] as const;
export type SessionSort = (typeof sessionSorts)[number];

/** What a session sorts by among the groups: a Nebula run's Channel, another cloud task's title, or its directory. */
function groupName(session: Session, directory: string): string {
  return session.place.kind === "cloud" ? (session.place.nebula?.group ?? session.place.title) : directory;
}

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
        return groupName(left, sessionDirectory(left)).localeCompare(groupName(right, sessionDirectory(right)));
      case "project":
        return groupName(left, basename(sessionRepository(left))).localeCompare(
          groupName(right, basename(sessionRepository(right))),
        );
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
