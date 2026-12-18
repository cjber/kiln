import type { Ledger } from "./edits";
import { post } from "./mailbox";
import { autopilotSender, reachable } from "./messages";
import { sessionTitle } from "./session-list";
import { type Session, sessionIdentity, sessionParents } from "./sessions";
import { tilde } from "./tui";

/**
 * One warning for one recipient; `key` names the file, the other session and the recipient's own prompt, so a
 * recipient hears about each other session once per file until it edits that file again for a new prompt.
 */
export type Collision = { to: Session; other: Session; file: string; key: string };

/** The files a session edited while answering its latest prompt: the work it has not handed back yet. */
function current(ledger: Ledger): Set<string> {
  const turn = ledger.turns.length - 1;
  return new Set(ledger.edits.filter((edit) => edit.turn === turn).map((edit) => edit.file));
}

/** Whether `ancestor` started `session`, directly or through other sessions. */
function descends(session: Session, ancestor: Session, parents: Map<Session, Session | undefined>): boolean {
  const path = new Set<Session>();
  for (let next = parents.get(session); next && !path.has(next); next = parents.get(next)) {
    if (next === ancestor) return true;
    path.add(next);
  }
  return false;
}

/**
 * Two running sessions editing one file. A session and one it started (an arm handed files to edit) are one plan, not
 * two editors, and warn nobody. Any other collision is a new edit by one session to a file another running session
 * edited while answering its own latest prompt; both hear about it, each once per file and other session for its own
 * prompt, however often the other one edits the file again. Edits a session had made before kiln first read it are
 * history, and warn nobody.
 */
export function collisionWatch() {
  const seen = new Map<string, number>();
  return (sessions: readonly Session[], read: (session: Session) => Ledger): Collision[] => {
    const live = sessions.filter(reachable);
    const ledgers = new Map(live.map((session) => [session, read(session)]));
    const parents = sessionParents(live);
    const found: Collision[] = [];
    for (const [session, ledger] of ledgers) {
      const name = sessionIdentity(session);
      const from = seen.get(name);
      seen.set(name, ledger.edits.length);
      if (from === undefined) continue;
      for (const edit of ledger.edits.slice(from))
        for (const [other, theirs] of ledgers) {
          if (other === session || !current(theirs).has(edit.file)) continue;
          if (descends(session, other, parents) || descends(other, session, parents)) continue;
          for (const [to, from, turn] of [
            [session, other, edit.turn],
            [other, session, theirs.turns.length - 1],
          ] as const)
            found.push({
              to,
              other: from,
              file: edit.file,
              key: `edits:${edit.file}:${sessionIdentity(to)}#${turn}:${sessionIdentity(from)}`,
            });
        }
    }
    for (const name of seen.keys()) if (!live.some((session) => sessionIdentity(session) === name)) seen.delete(name);
    return found;
  };
}

/** What a session is told about another one editing the same file. */
export function collisionMessage({ other, file }: Collision): string {
  const name = sessionIdentity(other);
  return (
    `${name} (${sessionTitle(other)}) is also editing ${tilde(file)}, which you changed for your current prompt. ` +
    `Read \`git diff -- ${file}\` before you commit, revert or reformat it, and agree who changes what with ` +
    `\`kiln msg send ${name} "..."\`.`
  );
}

/** Post each collision once under its key; returns how many were posted. */
export function warn(collisions: readonly Collision[], send: typeof post = post): number {
  let posted = 0;
  for (const collision of collisions)
    try {
      send(
        autopilotSender,
        sessionIdentity(collision.to),
        collisionMessage(collision),
        undefined,
        undefined,
        collision.key,
      );
      posted++;
    } catch {
      // A full mailbox or a send limit drops this warning; the next new edit to the file can raise it again.
    }
  return posted;
}
