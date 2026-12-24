import { join } from "node:path";
import { cloudCache } from "./cloud";
import { GhShare } from "./gh-shared";
import type { Session } from "./sessions";
import { statusCacheDir } from "./status-cache";

/**
 * How long one answer serves every kiln process on the computer. Asking starts the CLI, over a second of processor
 * time, so it is asked less while nothing runs and least while there is nobody to ask for.
 */
const workingMs = 30_000;
const idleMs = 60_000;
const signedOutMs = 5 * 60_000;
/** How often a process looks at the shared answer, which is one small file. */
const lookMs = 3_000;
/** A computer under heavy load takes many seconds to start the command. A claim on the answer lasts 30 seconds. */
const timeoutMs = 25_000;

/** The harnesses kiln also starts itself; a run on any other harness, or on Nebula's own engine, reads as Nebula. */
const harnessAgents: Record<string, Session["agent"]> = {
  "claude-code": "claude",
  codex: "codex",
  opencode: "opencode",
  pi: "pi",
  muse: "muse",
  antigravity: "agy",
};

/** One line of text: a row has no room for a second, and a step can hold a whole command. */
const text = (value: unknown) => (typeof value === "string" && value.replace(/\s+/g, " ").trim()) || undefined;

/** A link opens in the browser, so only a plain https address is kept. */
function link(value: unknown): string | undefined {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
}

/** The runs `nebula-ai runs list --json` prints. A field kiln does not know is ignored. */
export function parseNebulaRuns(output: string): Session[] {
  const rows: unknown = JSON.parse(output);
  if (!Array.isArray(rows)) throw new Error("Nebula returned an invalid run list");
  const several = new Set(rows.map((row) => row?.workspace_id)).size > 1;
  return rows.map((row: Record<string, unknown> | null) => {
    const id = text(row?.id);
    if (!row || !id || (row.source !== "cloud" && row.source !== "device") || typeof row.started_at !== "number")
      throw new Error("Nebula returned an invalid run");
    const channel = text(row.channel);
    const agent = text(row.agent);
    const workspace = text(row.workspace) ?? "Nebula";
    return {
      agent: harnessAgents[text(row.harness) ?? ""] ?? "nebula",
      // The directory is on the computer the run is on, and Nebula does not record it.
      cwd: "",
      startedAt: row.started_at,
      lastActiveAt: typeof row.updated_at === "number" ? row.updated_at : undefined,
      activity: row.status === "running" ? "working" : row.status === "blocked" ? "waiting" : undefined,
      place: {
        kind: "cloud",
        id,
        title: text(row.title) ?? agent ?? "Nebula run",
        url: link(row.url),
        nebula: {
          deviceRunId: text(row.device_run_id),
          computer: row.source === "cloud" ? "cloud" : (text(row.device) ?? "another pc"),
          // Two workspaces can each have a Channel of the same name.
          group: channel ? `${several ? `${workspace} ` : ""}#${channel.replace(/^#/, "")}` : workspace,
          doing: [agent, text(row.step)].filter(Boolean).join(" · "),
        },
      },
    };
  });
}

/**
 * Runs the CLI and reads its answer. With nobody signed in there are no runs to list, and a CLI from before
 * `runs list` has none to give, so neither is a problem to show on every refresh: both answer undefined.
 */
export async function loadNebulaRuns(command: string[], timeout = timeoutMs): Promise<Session[] | undefined> {
  // Its own process group: the installed command is a launcher, and killing it alone leaves the CLI holding the pipes.
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // It ended just now.
    }
  }, timeout);
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).finally(() => clearTimeout(timer));
  if (code === 0) return parseNebulaRuns(output);
  if (late) throw new Error("Nebula took too long to list its runs");
  let failure: { code?: unknown; message?: unknown } | undefined;
  for (const line of `${errors}\n${output}`.split("\n")) {
    try {
      failure ??= JSON.parse(line)?.error;
    } catch {
      // Anything but the CLI's own error line, such as a warning.
    }
  }
  if (failure?.code === "auth_required" || failure?.code === "usage") return undefined;
  throw new Error(
    `Nebula runs unavailable: ${text(failure?.message)?.split("\n")[0] ?? `nebula-ai exited with ${code}`}`,
  );
}

type Answer = { sessions: Session[]; problem?: string; forMs: number };

async function ask(load: () => Promise<Session[] | undefined>): Promise<Answer> {
  try {
    const sessions = await load();
    return { sessions: sessions ?? [], forMs: !sessions ? signedOutMs : sessions.length ? workingMs : idleMs };
  } catch (error) {
    return { sessions: [], problem: error instanceof Error ? error.message : String(error), forMs: idleMs };
  }
}

/** The runs every kiln process on the computer shares: one of them asks, and the others read its answer. */
export async function sharedNebulaRuns(
  load: () => Promise<Session[] | undefined>,
  share: GhShare,
  key: string,
  now = Date.now,
): Promise<Session[]> {
  const current = () => {
    const last = share.read<Answer>(key);
    return last?.value && now() - last.at < last.value.forMs ? last.value : undefined;
  };
  let answer = current();
  if (!answer) {
    const release = share.claim(key);
    if (release) {
      try {
        answer = current();
        if (!answer) {
          answer = await ask(load);
          share.write(key, answer, now());
        }
      } finally {
        release();
      }
    } else answer = share.read<Answer>(key)?.value;
  }
  if (answer?.problem) throw new Error(answer.problem);
  return answer?.sessions ?? [];
}

const snapshot = cloudCache(
  async () => {
    const cli = Bun.which("nebula-ai");
    if (!cli) return [];
    const share = new GhShare(join(statusCacheDir(), "nebula"));
    const key = `${cli}\0${process.env.NEBULA_HOME ?? ""}`;
    return sharedNebulaRuns(() => loadNebulaRuns([cli, "runs", "list", "--json"]), share, key);
  },
  Date.now,
  lookMs,
);

export const nebulaRunsSnapshot = () => snapshot();

export const isNebulaRun = ({ place }: Session) => place.kind === "cloud" && place.nebula !== undefined;

/**
 * Drops the Nebula rows of runs whose own session is already listed. The Nebula daemon puts the run's id in the
 * agent's environment, so the match holds on this computer and on a remote one. Another agent it starts inherits the
 * id, so the harness has to match too.
 */
export function withoutListedRuns(sessions: readonly Session[]): Session[] {
  const listed = new Set(sessions.flatMap(({ agent, nebulaRun }) => (nebulaRun ? [`${agent} ${nebulaRun}`] : [])));
  return sessions.filter(
    ({ agent, place }) =>
      place.kind !== "cloud" || !place.nebula?.deviceRunId || !listed.has(`${agent} ${place.nebula.deviceRunId}`),
  );
}
