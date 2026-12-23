import { cloudCache } from "./cloud";
import type { Session } from "./sessions";

/** One command lists every run in every workspace, and costs over a second of processor time. */
const refreshMs = 20_000;
/** A computer under heavy load takes many seconds to start the command. */
const timeoutMs = 45_000;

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
 * `runs list` has none to give, so neither is a problem to show on every refresh.
 */
export async function loadNebulaRuns(command: string[], timeout = timeoutMs): Promise<Session[]> {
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
  if (failure?.code === "auth_required" || failure?.code === "usage") return [];
  throw new Error(
    `Nebula runs unavailable: ${text(failure?.message)?.split("\n")[0] ?? `nebula-ai exited with ${code}`}`,
  );
}

const snapshot = cloudCache(
  async () => {
    const cli = Bun.which("nebula-ai");
    return cli ? loadNebulaRuns([cli, "runs", "list", "--json"]) : [];
  },
  Date.now,
  refreshMs,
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
