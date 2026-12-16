import { mkdirSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { INVALID_PARAMS, McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import packageJson from "../package.json";
import { claudeRecord } from "./claude-inbox";
import { defaultShare, holdOffAfter, run } from "./dashboard";
import { addressedAfter, mailboxPath, peerName } from "./mailbox";
import { type EventSource, eventsExtension, type Occurrence } from "./mcp-events";
import { agentAncestor, callerIdentity } from "./messages";

/** GitHub is read no more often than this without an event to say something changed. */
const GITHUB_POLL_MS = 60_000;
/** The fallback poll of a pull request whose event listener has stopped, as `watch-pr.sh` does. */
const PR_FALLBACK_MS = 90_000;

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Who a subscription listens for: a peer named with `as`, else the Claude session that started this server, read from
 * its session record each time so a `/clear` that starts a new conversation is followed, else the calling agent session.
 */
function subscriber(as: string | undefined): string {
  if (as !== undefined) return peerName(as);
  const agent = agentAncestor();
  const sessionId = agent?.agent === "claude" ? claudeRecord(agent.pid).sessionId : undefined;
  const name = sessionId ? `claude:${sessionId}` : callerIdentity();
  if (!name)
    throw new ProtocolError(INVALID_PARAMS, "this server does not belong to an agent session; name a peer with as");
  return name;
}

const messageInput = z.object({
  as: z.string().optional().describe("A peer name such as @reviewer to listen for instead of this session"),
});

export const kilnMessage: EventSource<typeof messageInput> = {
  name: "kiln.message",
  title: "kiln message",
  description:
    "A kiln message (kiln msg send) addressed to this session, or to the peer named in as. Fires for every new message, including ones kiln also types into the conversation; reading it does not mark it read.",
  input: messageInput,
  payload: z.object({
    id: z.string(),
    from: z.string().describe("The sending session's kiln name, or terminal for a person at a shell"),
    body: z.string(),
  }),
  pollMs: 10_000,
  async check(args, cursor) {
    const to = subscriber(args.as);
    const { messages, end } = addressedAfter(to, cursor === null ? 0 : Number(cursor));
    if (cursor === null) return { events: [], cursor: String(end) };
    return {
      events: messages.map((message) => ({
        eventId: message.id,
        timestamp: iso(message.createdAt),
        data: { id: message.id, from: message.from, body: message.body },
        cursor: String(message.position),
      })),
      cursor: String(end),
    };
  },
  // The mailbox is one SQLite file whose writes also create and delete its journal beside it, so inotify on its
  // directory hears every post without a timer.
  watch(_args, wake, signal) {
    const path = mailboxPath();
    // The first message creates the mailbox; its directory has to exist before then to be watched.
    mkdirSync(dirname(path), { recursive: true });
    const watcher = watch(dirname(path), { signal }, (_kind, file) => {
      if (file?.startsWith(basename(path))) wake();
    });
    watcher.on("error", () => undefined);
  },
};

/** A GitHub REST read through `ghp` when installed; a rate-limit error holds every kiln process off until the reset. */
async function readGitHub(path: string): Promise<unknown> {
  const share = defaultShare();
  const holdOff = share.holdOffUntil();
  if (holdOff > Date.now()) throw new Error(`GitHub rate limit reached; reads resume at ${iso(holdOff)}`);
  try {
    return JSON.parse(await run(["gh", "api", path], homedir()));
  } catch (error) {
    await holdOffAfter(share, run, error);
    throw error;
  }
}

type Read = (path: string) => Promise<unknown>;

const repoSchema = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/)
  .refine((repo) => repo.split("/").every((part) => !/^\.+$/.test(part)), { message: "not an owner/repo name" })
  .describe("owner/repo");

export const prStates = ["pending", "red", "conflict", "green", "blocked", "merged", "closed"] as const;
export type PrState = (typeof prStates)[number];
type Reported = Exclude<PrState, "pending">;

type PullRequest = {
  state: string;
  merged: boolean;
  mergeable_state: string;
  html_url: string;
  head: { sha: string };
  base: { ref: string };
};
type CheckRun = { name: string; status: string; conclusion: string | null; html_url: string };
type CommitStatus = { context: string; state: string };
type WorkflowRun = { id: number; workflow_id: number; conclusion: string | null; created_at: string };

const failing = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
const passing = new Set(["success", "neutral", "skipped"]);

/**
 * Where a pull request stands, as `~/skills/pr/scripts/watch-pr.sh` reads it: merged, closed, conflicting, red at the first
 * failed check on its head, green once every check passed and GitHub would merge it, blocked when every check passed
 * but a required check never reported or a required review is missing, and pending otherwise. Checks from a cancelled
 * run, or from a run a newer run of the same workflow replaced on this head, do not count.
 */
export async function prState(
  repo: string,
  number: number,
  read: Read,
): Promise<{ state: PrState; sha: string; url: string; detail: string[] }> {
  const pr = (await read(`repos/${repo}/pulls/${number}`)) as PullRequest;
  const sha = pr.head.sha;
  const at = (state: PrState, detail: string[] = []) => ({ state, sha, url: pr.html_url, detail });
  if (pr.merged) return at("merged");
  if (pr.state === "closed") return at("closed");
  if (pr.mergeable_state === "dirty") return at("conflict");
  const [runs, checks, statuses] = await Promise.all([
    read(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`) as Promise<{ workflow_runs: WorkflowRun[] }>,
    read(`repos/${repo}/commits/${sha}/check-runs?per_page=100`) as Promise<{ check_runs: CheckRun[] }>,
    read(`repos/${repo}/commits/${sha}/status`) as Promise<{ statuses: CommitStatus[] }>,
  ]);
  const ignored = new Set(runs.workflow_runs.filter((run) => run.conclusion === "cancelled").map((run) => run.id));
  const byWorkflow = Map.groupBy(runs.workflow_runs, (run) => run.workflow_id);
  for (const group of byWorkflow.values())
    for (const replaced of group
      .toSorted((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id)
      .slice(0, -1))
      ignored.add(replaced.id);
  const counted = checks.check_runs.filter(
    (check) => !ignored.has(Number(/\/runs\/(\d+)\//.exec(check.html_url)?.[1] ?? 0)),
  );
  const red = [
    ...counted.filter((check) => failing.has(check.conclusion ?? "")).map((check) => check.name),
    ...statuses.statuses
      .filter((status) => status.state === "failure" || status.state === "error")
      .map((s) => s.context),
  ];
  if (red.length) return at("red", red);
  if (!counted.length || counted.some((check) => check.status !== "completed")) return at("pending");
  switch (pr.mergeable_state) {
    case "clean":
    case "unstable":
    case "has_hooks":
      return at("green");
    case "blocked": {
      const rules = (await read(`repos/${repo}/rules/branches/${encodeURIComponent(pr.base.ref)}`)) as {
        type: string;
        parameters?: { required_status_checks?: { context: string }[] };
      }[];
      const required = rules
        .filter((rule) => rule.type === "required_status_checks")
        .flatMap((rule) => rule.parameters?.required_status_checks?.map((check) => check.context) ?? []);
      const passed = new Set([
        ...checks.check_runs.filter((check) => passing.has(check.conclusion ?? "")).map((check) => check.name),
        ...statuses.statuses.filter((status) => status.state === "success").map((status) => status.context),
      ]);
      const missing = required.filter((context) => !passed.has(context));
      return at(
        "blocked",
        missing.length ? missing.map((context) => `required check never passed: ${context}`) : ["review"],
      );
    }
    default:
      // unknown (GitHub is still computing it) or behind: the next event reads it again.
      return at("pending");
  }
}

const prInput = z.object({
  repo: repoSchema,
  number: z.number().int().positive(),
  on: z
    .array(z.enum(["red", "conflict", "green", "blocked", "merged", "closed"]))
    .min(1)
    .optional()
    .describe("The states to be told of; all of them when absent"),
});

const prEvents = [
  "com.github.pull_request.check_suite.status.changed.v1",
  "com.github.pull_request.merge_conflict.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.head.changed.v1",
].join(",");

const listeners = new Set<Bun.Subprocess>();

/** A pull request event source; `read` and `listen` are GitHub's REST API and `gh event listen` outside tests. */
export function githubPr(
  read: Read = readGitHub,
  listen: (url: string) => string[] = (url) => [
    "gh",
    "event",
    "listen",
    "--resource",
    url,
    "--event",
    prEvents,
    "--follow",
  ],
): EventSource<typeof prInput> {
  return {
    name: "github.pr",
    title: "GitHub pull request",
    description:
      "A pull request reaching a state that needs you: red (the first failed check on its head), conflict, green (every check passed and GitHub would merge it), blocked (checks passed but a required check never reported or a review is required), merged or closed. Each state is told once per head commit, and the state at subscription counts, so a PR that is already red is told at once. Woken by GitHub's pull request events, so an idle wait reads nothing.",
    input: prInput,
    payload: z.object({
      repo: z.string(),
      number: z.number(),
      state: z.enum(["red", "conflict", "green", "blocked", "merged", "closed"]),
      headSha: z.string(),
      url: z.string(),
      detail: z.array(z.string()).describe("The failed checks when red; what blocks it when blocked"),
    }),
    pollMs: GITHUB_POLL_MS,
    async check(args, cursor) {
      const now = await prState(args.repo, args.number, read);
      const position = `${now.sha}:${now.state}`;
      const wanted = (args.on ?? prStates).includes(now.state as Reported);
      // A head still pending keeps the last state it was told at, so green, pending (GitHub recomputing), green tells once.
      if (now.state === "pending") return { events: [], cursor: cursor ?? position };
      if (position === cursor || !wanted) return { events: [], cursor: position };
      const event: Occurrence = {
        eventId: `${args.repo}#${args.number}:${position}`,
        timestamp: new Date().toISOString(),
        data: {
          repo: args.repo,
          number: args.number,
          state: now.state,
          headSha: now.sha,
          url: now.url,
          detail: now.detail,
        },
        cursor: position,
      };
      return { events: [event], cursor: position };
    },
    // Each pushed event, and each time the listener attaches (it does not replay what it missed), reads the PR again.
    // A listener that cannot run (the per-user event subscription limit is full) leaves a poll at the REST floor.
    watch(args, wake, signal) {
      const child = Bun.spawn(listen(`https://github.com/${args.repo}/pull/${args.number}`), {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal,
      });
      // Each listener holds one of GitHub's few event subscriptions per user, so none outlives this server.
      listeners.add(child);
      void child.exited.then(() => listeners.delete(child));
      const each = async (stream: ReadableStream<Uint8Array>) => {
        for await (const _chunk of stream) wake();
      };
      void Promise.all([each(child.stdout), each(child.stderr)]).catch(() => undefined);
      void child.exited.then(() => {
        if (signal.aborted) return;
        const timer = setInterval(wake, PR_FALLBACK_MS);
        signal.addEventListener("abort", () => clearInterval(timer), { once: true });
      });
    },
  };
}

const runInput = z
  .object({
    repo: repoSchema,
    run_id: z.number().int().positive().optional().describe("One workflow run to wait for"),
    workflow: z.string().optional().describe("A workflow file name or id: every run of it that finishes from now on"),
    branch: z.string().optional().describe("With workflow, only runs on this branch"),
  })
  .refine((args) => (args.run_id === undefined) !== (args.workflow === undefined), {
    message: "give run_id or workflow, not both",
  })
  .refine((args) => args.branch === undefined || args.workflow !== undefined, { message: "branch needs workflow" });

type Run = {
  id: number;
  run_attempt: number;
  name: string;
  head_branch: string;
  head_sha: string;
  event: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  updated_at: string;
};

const finished = (repo: string, run: Run): Occurrence => ({
  eventId: `${repo}/${run.id}/${run.run_attempt}`,
  timestamp: run.updated_at,
  data: {
    repo,
    runId: run.id,
    attempt: run.run_attempt,
    workflow: run.name,
    branch: run.head_branch,
    headSha: run.head_sha,
    trigger: run.event,
    conclusion: run.conclusion ?? "",
    url: run.html_url,
  },
  cursor: run.updated_at,
});

/** A workflow run event source; `read` is GitHub's REST API outside tests. */
export function githubRun(read: Read = readGitHub): EventSource<typeof runInput> {
  return {
    name: "github.run",
    title: "GitHub workflow run finished",
    description:
      "A GitHub Actions workflow run finishing, with its conclusion. With run_id, that one run: one already finished when you subscribe is told at once. With workflow (and optionally branch), every run of it that finishes from now on. GitHub pushes no run events, so this reads the run once a minute.",
    input: runInput,
    payload: z.object({
      repo: z.string(),
      runId: z.number(),
      attempt: z.number(),
      workflow: z.string(),
      branch: z.string(),
      headSha: z.string(),
      trigger: z.string(),
      conclusion: z.string().describe("success, failure, cancelled, skipped, timed_out, action_required or neutral"),
      url: z.string(),
    }),
    pollMs: GITHUB_POLL_MS,
    async check(args, cursor) {
      if (args.run_id !== undefined) {
        const run = (await read(`repos/${args.repo}/actions/runs/${args.run_id}`)) as Run;
        if (run.status !== "completed") return { events: [], cursor: "running" };
        const event = { ...finished(args.repo, run), cursor: `done:${run.run_attempt}` };
        return event.cursor === cursor ? { events: [], cursor } : { events: [event], cursor: event.cursor };
      }
      const branch = args.branch === undefined ? "" : `&branch=${encodeURIComponent(args.branch)}`;
      const { workflow_runs } = (await read(
        `repos/${args.repo}/actions/workflows/${encodeURIComponent(args.workflow ?? "")}/runs?status=completed&per_page=30${branch}`,
      )) as { workflow_runs: Run[] };
      const latest = [cursor ?? "", ...workflow_runs.map((run) => run.updated_at)].sort().at(-1) ?? "";
      if (cursor === null) return { events: [], cursor: latest };
      const events = workflow_runs
        .filter((run) => run.updated_at > cursor)
        .toSorted((a, b) => a.updated_at.localeCompare(b.updated_at))
        .map((run) => finished(args.repo, run));
      return { events, cursor: latest };
    },
    watch(_args, wake, signal) {
      if (signal.aborted) return;
      const timer = setInterval(wake, GITHUB_POLL_MS);
      signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    },
  };
}

/** `kiln mcp`: an MCP server on stdio that offers kiln and GitHub events for Claude Code to subscribe to. */
export async function runMcp(): Promise<void> {
  const { serveStdio } = await import("@modelcontextprotocol/server/stdio");
  const sources = [kilnMessage, githubPr(), githubRun()];
  process.once("exit", () => {
    for (const child of listeners) child.kill();
  });
  serveStdio(
    () => new McpServer({ name: "kiln", version: packageJson.version }, { extensions: [eventsExtension(sources)] }),
    { onerror: (error) => console.error(`kiln mcp: ${error.message}`) },
  );
}
