import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { post } from "./mailbox";
import { flush, frame, reachable, replyCommand, terminal } from "./messages";
import { remoteDirectory } from "./remotes";
import { discovery, type Session, sessionIdentity, sessionParents } from "./sessions";
import { loadSettings, type Settings } from "./settings";
import { type SpawnRequest, spawnAgent, spawnOptions } from "./spawn";
import { stateDatabase } from "./state-db";
import { sessionsHidden } from "./tmux";

/** One stream of work: a coordinator session that starts threads for it, and what they all need to know. */
export type Project = {
  name: string;
  /** Where the coordinator runs, and a thread that names no directory of its own. */
  dir: string;
  goal?: string;
  /** A file of standing rules every session of the project starts with. */
  instructions?: string;
  /** The notes sessions add to with `kiln project remember`; in kiln's state directory unless set. */
  memory: string;
  /** The coordinator's own model and effort; each thread names its own. */
  model?: string;
  effort?: string;
  /** The most threads that may be busy at once. */
  maxThreads: number;
};

export function findProject(settings: Settings, name: string | undefined): Project {
  const project = settings.projects.find((item) => item.name === name);
  if (project) return project;
  const known = settings.projects.map((item) => item.name).join(", ");
  throw new Error(
    `no project "${name ?? ""}"; ${known ? `there are ${known}` : "add a [[projects]] entry to config.toml"}`,
  );
}

const database = () =>
  stateDatabase(
    "projects.sqlite",
    "CREATE TABLE IF NOT EXISTS coordinators (project TEXT PRIMARY KEY, session TEXT, startingAt REAL); CREATE TABLE IF NOT EXISTS threads (project TEXT NOT NULL, session TEXT NOT NULL, title TEXT, startedAt REAL NOT NULL, starting INTEGER NOT NULL, PRIMARY KEY (project, session));",
  );

/** A start that has not finished in this long was killed, so it no longer holds its place. */
const startingMs = 3 * 60_000;

/** The most of a memory file a session starts with; the newest notes are at its end. */
const memoryLimit = 16 * 1024;

export function readMemory(project: Project): string {
  if (!existsSync(project.memory)) return "";
  const text = readFileSync(project.memory, "utf8").trim();
  return text.length <= memoryLimit
    ? text
    : `(older notes are in ${project.memory})\n${text.slice(-memoryLimit).replace(/^[^\n]*\n/, "")}`;
}

export function remember(project: Project, note: string, now = new Date()): void {
  const line = note.replace(/\s+/g, " ").trim();
  if (!line) throw new Error("the note is empty");
  mkdirSync(dirname(project.memory), { recursive: true });
  appendFileSync(project.memory, `- ${now.toISOString().slice(0, 10)}: ${line}\n`);
}

/** The goal, rules and notes every session of a project starts with. */
function shared(project: Project): string {
  const memory = readMemory(project);
  return [
    ...(project.goal ? [`Goal: ${project.goal}`] : []),
    ...(project.instructions
      ? [`Standing instructions (${project.instructions}):\n\n${readFileSync(project.instructions, "utf8").trim()}`]
      : []),
    `Project memory:\n\n${memory || "(no notes yet)"}`,
  ].join("\n\n");
}

export function coordinatorBrief(project: Project, command = replyCommand()): string {
  const { name } = project;
  return [
    `You coordinate the kiln project "${name}". You take in work, hand it to threads, follow them, and tell the person what finished and what needs them.`,
    shared(project),
    `How to run it:

- Start each separate piece of work as a thread: \`${command} project spawn ${name} auto --dir <directory> --title "<title>" -- "<brief>"\`. Name an agent (claude, codex, opencode, pi, muse, agy) in place of auto when the work suits one. Give each thread that edits code its own git worktree.
- A thread starts with the goal, instructions and memory above and nothing else of this conversation, so its brief carries the paths, the evidence, the limits and what to report.
- At most ${project.maxThreads} threads are busy at once; kiln refuses another until one finishes. Send a follow-up to the thread that knows the work with \`${command} msg send <thread> "<text>"\`.
- \`${command} project show ${name}\` lists the threads and which wait on someone. A thread's report and its exit reach you as messages, so end your turn rather than polling.
- When the person corrects you or decides something later threads need, record it with \`${command} project remember ${name} "<note>"\`.
- Answer a quick question yourself. Close a thread once its work is in.
- A message from kiln-schedule is work the person scheduled in kiln's settings.
- Starting threads grants no new authority: anything the person has not allowed still needs their answer.`,
  ].join("\n\n");
}

export function threadBrief(
  project: Project,
  prompt: string,
  coordinator: string | undefined,
  command = replyCommand(),
): string {
  return [
    `You are a thread of the kiln project "${project.name}".`,
    shared(project),
    ...(coordinator
      ? [
          `When you finish or cannot go on, tell the coordinator what you changed, how you checked it and what is left: \`${command} msg send ${coordinator} "<report>"\`. Include any decision or pitfall later threads need.`,
        ]
      : []),
    `Your task:\n\n${prompt}`,
  ].join("\n\n");
}

export const coordinatorTitle = (project: Pick<Project, "name">) => `project ${project.name}`;

/**
 * The running session kiln started as `id`. One that hit its usage limit can carry on under another provider and id, so
 * a top-level session with the same title in the same directory is taken for it.
 */
export function findStarted(
  sessions: readonly Session[],
  id: string | undefined,
  title: string,
  dir: string,
): Session | undefined {
  const live = sessions.filter((session) => reachable(session) && !session.remote);
  return (
    live.find((session) => sessionIdentity(session) === id) ??
    live.find((session) => session.title === title && session.cwd === dir && session.spawnParent === undefined)
  );
}

const coordinatorId = (project: Project): string | undefined =>
  database()
    .query<{ session: string | null }, [string]>("SELECT session FROM coordinators WHERE project = ?")
    .get(project.name)?.session ?? undefined;

const saveCoordinator = (project: Project, session: string) =>
  database()
    .query(
      "INSERT INTO coordinators (project, session) VALUES (?, ?) ON CONFLICT(project) DO UPDATE SET session = excluded.session, startingAt = NULL",
    )
    .run(project.name, session);

/** The sessions running on this computer, or an error when kiln cannot tell: absence must mean gone. */
export async function runningSessions(): Promise<Session[]> {
  const hidden = await sessionsHidden();
  if (hidden) throw new Error(hidden);
  const found = await discovery(undefined, 20_000)({ kitty: false });
  if (found.missing) throw new Error(found.missing.reason);
  return found.sessions;
}

type Dependencies = {
  sessions?: () => Promise<Session[]>;
  spawn?: typeof spawnAgent;
  deliver?: typeof flush;
  now?: () => number;
};

export type Sent = { coordinator: string; started: boolean; delivered: boolean; reason?: string };

/**
 * Give the project's coordinator some work: a message when it runs, else its conversation carried on with that work, or
 * a new one with `fresh` or when there is none to carry on. Two callers at once start only one coordinator.
 */
export async function sendToProject(
  project: Project,
  text: string,
  from: string = terminal,
  {
    fresh = false,
    sessions = runningSessions,
    spawn = spawnAgent,
    deliver = flush,
    now = Date.now,
    id,
  }: Dependencies & { fresh?: boolean; id?: string } = {},
): Promise<Sent> {
  const listed = await sessions();
  const known = coordinatorId(project);
  const running = findStarted(listed, known, coordinatorTitle(project), project.dir);
  if (running) {
    const coordinator = sessionIdentity(running);
    if (fresh) throw new Error(`${coordinator} coordinates ${project.name} already; close it to start a new one`);
    if (coordinator === from) throw new Error(`you coordinate ${project.name} yourself`);
    if (coordinator !== known) saveCoordinator(project, coordinator);
    const message = post(from, coordinator, text, undefined, now(), id);
    const outcome = (await deliver(listed, { recipients: new Set([coordinator]) })).find(
      (item) => item.message.id === message.id,
    );
    return {
      coordinator,
      started: false,
      ...(outcome && !outcome.delivered ? { delivered: false, reason: outcome.reason } : { delivered: true }),
    };
  }
  const claimed = database()
    .query(
      "INSERT INTO coordinators (project, startingAt) VALUES (?1, ?2) ON CONFLICT(project) DO UPDATE SET startingAt = ?2 WHERE startingAt IS NULL OR startingAt < ?3",
    )
    .run(project.name, now(), now() - startingMs);
  if (!claimed.changes) throw new Error(`the coordinator of ${project.name} is starting; send this again in a moment`);
  try {
    const work = from === terminal ? text : frame({ id: "", from, to: "", body: text, createdAt: now() }, undefined);
    const request: SpawnRequest = {
      agent: "claude",
      dir: project.dir,
      title: coordinatorTitle(project),
      model: project.model,
      effort: project.effort,
      interactive: true,
      prompt: `${coordinatorBrief(project)}\n\nThe work:\n\n${work}`,
    };
    const earlier = !fresh && known?.startsWith("claude:") ? conversation(known) : undefined;
    const coordinator = await spawn({ ...request, ...earlier });
    saveCoordinator(project, coordinator);
    return { coordinator, started: true, delivered: true };
  } finally {
    database().query("UPDATE coordinators SET startingAt = NULL WHERE project = ?").run(project.name);
  }
}

/** The Claude conversation to carry on, in the directory it began in, or nothing when Claude no longer has it. */
function conversation(name: string): Pick<SpawnRequest, "dir" | "resume"> | undefined {
  try {
    const { dir, resume } = spawnOptions(["claude", "--resume", name, "--interactive", "--", "continue"]);
    return { dir, resume };
  } catch {
    return undefined;
  }
}

/** Idle threads hold no place: their turn is over, whether or not their terminal is still open. */
const busy = (session: Session) => session.activity !== "idle";

type ThreadRow = { session: string; title: string | null; startedAt: number; starting: number };

const threadRows = (project: Project) =>
  database()
    .query<ThreadRow, [string]>("SELECT * FROM threads WHERE project = ? ORDER BY startedAt DESC")
    .all(project.name);

/** The project's running threads: those `kiln project spawn` started, and any session its coordinator started itself. */
function runningThreads(project: Project, sessions: readonly Session[], coordinator: Session | undefined): Session[] {
  const started = new Set(threadRows(project).map((row) => row.session));
  const parents = sessionParents(sessions);
  return sessions.filter(
    (session) =>
      session !== coordinator &&
      reachable(session) &&
      (started.has(sessionIdentity(session)) || (coordinator !== undefined && parents.get(session) === coordinator)),
  );
}

/** Start a thread as the coordinator's child, unless the project has as many busy as it may. Returns its kiln id. */
export async function spawnThread(
  project: Project,
  request: SpawnRequest,
  { sessions = runningSessions, spawn = spawnAgent, now = Date.now }: Dependencies = {},
): Promise<string> {
  const looked = now();
  const listed = await sessions();
  const coordinator = findStarted(listed, coordinatorId(project), coordinatorTitle(project), project.dir);
  const working = new Set(runningThreads(project, listed, coordinator).filter(busy).map(sessionIdentity));
  const db = database();
  const place = `starting:${crypto.randomUUID()}`;
  db.transaction(() => {
    db.query("DELETE FROM threads WHERE starting = 1 AND startedAt < ?").run(now() - startingMs);
    // A coordinator starts several threads at once, so one that began after this list was read counts too.
    const unseen = threadRows(project).filter(
      (row) => !working.has(row.session) && (row.starting || row.startedAt >= looked),
    );
    const count = working.size + unseen.length;
    if (count >= project.maxThreads)
      throw new Error(
        `${project.name} has ${count} busy threads and may have ${project.maxThreads}; wait for one to finish, or raise max_threads`,
      );
    db.query("INSERT INTO threads VALUES (?, ?, ?, ?, 1)").run(project.name, place, request.title ?? null, now());
  }).immediate();
  const parent = coordinator && sessionIdentity(coordinator);
  try {
    // A resumed conversation has its brief already.
    const prompt = request.resume ? request.prompt : threadBrief(project, request.prompt, parent);
    const session = await spawn({ ...request, prompt }, parent);
    db.query("INSERT OR REPLACE INTO threads VALUES (?, ?, ?, ?, 0)").run(
      project.name,
      session,
      request.title ?? request.resume?.title ?? null,
      now(),
    );
    return session;
  } finally {
    db.query("DELETE FROM threads WHERE session = ?").run(place);
  }
}

export type Thread = {
  name: string;
  title: string;
  state: "waiting" | "working" | "idle" | "unknown" | "ended";
  directory?: string;
  startedAt: number;
};

export type Overview = {
  project: string;
  directory: string;
  goal?: string;
  coordinator?: { name: string; state: Thread["state"] };
  maxThreads: number;
  /** Those waiting on someone first, then working, unknown, idle and the latest that ended. */
  threads: Thread[];
};

const order: readonly Thread["state"][] = ["waiting", "working", "unknown", "idle", "ended"];
const endedShown = 10;

export async function overview(
  project: Project,
  { sessions = runningSessions }: Pick<Dependencies, "sessions"> = {},
): Promise<Overview> {
  return overviewOf(project, await sessions());
}

export function overviewOf(project: Project, listed: readonly Session[]): Overview {
  const known = coordinatorId(project);
  const coordinator = findStarted(listed, known, coordinatorTitle(project), project.dir);
  const running = runningThreads(project, listed, coordinator).map(
    (session): Thread => ({
      name: sessionIdentity(session),
      title: session.title ?? "",
      state: session.activity ?? "unknown",
      directory: session.workdir ?? session.cwd,
      startedAt: session.startedAt,
    }),
  );
  const names = new Set(running.map((thread) => thread.name));
  const ended = threadRows(project)
    .filter((row) => !row.starting && !names.has(row.session))
    .slice(0, endedShown)
    .map((row): Thread => ({ name: row.session, title: row.title ?? "", state: "ended", startedAt: row.startedAt }));
  return {
    project: project.name,
    directory: project.dir,
    goal: project.goal,
    coordinator: coordinator
      ? { name: sessionIdentity(coordinator), state: coordinator.activity ?? "unknown" }
      : known
        ? { name: known, state: "ended" }
        : undefined,
    maxThreads: project.maxThreads,
    threads: [...running, ...ended].sort((left, right) => order.indexOf(left.state) - order.indexOf(right.state)),
  };
}

/** The request `kiln project spawn` makes: the flags of `kiln msg spawn`, in the project's directory by default. */
export function threadRequest(project: Project, args: readonly string[], settings = loadSettings()): SpawnRequest {
  const { as, json: _json, ...request } = spawnOptions(args, project.dir, settings);
  if (as !== undefined) throw new Error("a thread reports to its project's coordinator; drop --as");
  if (!request.resume && remoteDirectory(settings, request.dir))
    throw new Error(`${request.dir} is on another computer; a project's threads run on this one`);
  return request;
}
