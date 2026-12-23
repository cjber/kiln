import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { GhShare, isRateLimit, resetFrom } from "./gh-shared";
import { openedPullRequests } from "./session-prs";
import { gitBranch, type Session, sessionDirectory } from "./sessions";
import { statusCacheDir } from "./status-cache";
import { checkout } from "./workdir";

/** How far a session's work has got, least finished first; clients sort and colour by it. */
export type Stage = "working" | "failing" | "checks" | "green" | "done";

type Checks = { passed: number; failed: number; running: number };

export type PullRequest = {
  number: number;
  url: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  draft: boolean;
  additions: number;
  deletions: number;
  /** Labelled for the MergeLoop queue. */
  queued: boolean;
  checks: Checks;
  /** The repository's name, read from the URL. */
  repository: string;
  title?: string;
  /** When it was opened, from GraphQL lookups. */
  createdAt?: number;
  /** The head commit, once looked up by URL. */
  head?: string;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** Names of the checks that failed on the head commit. */
  failedChecks?: string[];
  /** Reviews submitted so far, and the latest one. */
  reviews?: number;
  review?: { author: string; state: string };
  /** The session it belongs to opened it with `gh pr create`, rather than only working on its branch. */
  opened?: boolean;
};

type Run = (argv: string[], cwd: string) => Promise<string>;

/**
 * `gh` runs as `ghp` when it is installed: an app installation token per repository owner, which keeps
 * these polls off the personal rate limit every other session shares, and falls back to the user's own
 * token when that bucket is empty.
 */
const ghCommand = () => Bun.which("ghp") ?? "gh";

/** A command's stdout; a non-zero exit or a hang past the timeout is an error. */
export async function run(argv: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(argv[0] === "gh" ? [ghCommand(), ...argv.slice(1)] : argv, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill(), 20_000);
  try {
    const [output, problem, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code) throw new Error(problem.trim() || `${argv[0]} exited with ${code}`);
    return output;
  } finally {
    clearTimeout(timer);
  }
}

/** The git directory every worktree of `root`'s repository shares. */
function commonGitDir(root: string): string {
  const dotGit = join(root, ".git");
  if (!statSync(dotGit).isFile()) return dotGit;
  const gitDir = resolve(
    root,
    readFileSync(dotGit, "utf8")
      .replace(/^gitdir:\s*/, "")
      .trim(),
  );
  const common = join(gitDir, "commondir");
  return existsSync(common) ? resolve(gitDir, readFileSync(common, "utf8").trim()) : gitDir;
}

type CheckEntry = {
  __typename?: string;
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
};

function checkResult(entry: CheckEntry): keyof Checks {
  if (entry.__typename === "StatusContext") {
    switch (entry.state) {
      case "SUCCESS":
        return "passed";
      case "FAILURE":
      case "ERROR":
        return "failed";
      default:
        // PENDING and EXPECTED, and any state GitHub adds later, are not a result yet.
        return "running";
    }
  }
  if (entry.status !== "COMPLETED") return "running";
  switch (entry.conclusion) {
    case "SUCCESS":
    case "NEUTRAL":
    case "SKIPPED":
      return "passed";
    case "FAILURE":
    case "TIMED_OUT":
    case "CANCELLED":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
    case "STALE":
      return "failed";
    default:
      return "running";
  }
}

/** The repository name in a pull request URL. */
const repositoryOf = (url: string) => url.match(/github\.com\/[^/]+\/([^/]+)\/pull\//)?.[1] ?? "";

function countChecks(entries: readonly CheckEntry[]): Checks {
  const checks = { passed: 0, failed: 0, running: 0 };
  for (const entry of entries) checks[checkResult(entry)]++;
  return checks;
}

/** The branch's open pull request, else its latest one, from `gh pr list --json` output (newest first). */
export function parsePullRequest(output: string, queueLabel: string): PullRequest | undefined {
  const found = JSON.parse(output) as {
    number: number;
    url: string;
    state: PullRequest["state"];
    isDraft: boolean;
    additions: number;
    deletions: number;
    labels: { name: string }[];
    statusCheckRollup: CheckEntry[] | null;
  }[];
  const pr = found.find((candidate) => candidate.state === "OPEN") ?? found[0];
  if (!pr) return undefined;
  return {
    number: pr.number,
    url: pr.url,
    state: pr.state,
    draft: pr.isDraft,
    additions: pr.additions,
    deletions: pr.deletions,
    queued: pr.labels.some((label) => label.name === queueLabel),
    checks: countChecks(pr.statusCheckRollup ?? []),
    repository: repositoryOf(pr.url),
  };
}

/** The fields every GraphQL pull request lookup asks for. */
const pullFields = `number title createdAt url state isDraft additions deletions mergeable headRefOid
  labels(first: 20) { nodes { name } }
  reviews(last: 1) { totalCount nodes { author { login } state } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state }
  } } } } } }`;

type PullNode = {
  number?: number;
  title?: string;
  createdAt?: string;
  url: string;
  state: PullRequest["state"];
  isDraft: boolean;
  additions: number;
  deletions: number;
  mergeable: PullRequest["mergeable"];
  headRefOid: string;
  labels: { nodes: { name: string }[] };
  reviews: { totalCount: number; nodes: { author: { login: string } | null; state: string }[] };
  commits: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: CheckEntry[] } } | null } }[] };
};

/** A pull request from a GraphQL node holding `pullFields`, or undefined for a node that is not one. */
function parsePullNode(node: PullNode | null | undefined): PullRequest | undefined {
  if (node?.number === undefined) return undefined;
  const checks = node.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? [];
  const review = node.reviews.nodes.at(-1);
  return {
    number: node.number,
    title: node.title,
    createdAt: node.createdAt ? Date.parse(node.createdAt) : undefined,
    url: node.url,
    state: node.state,
    draft: node.isDraft,
    additions: node.additions,
    deletions: node.deletions,
    queued: node.labels.nodes.some((label) => label.name === "mergepatrol"),
    checks: countChecks(checks),
    repository: repositoryOf(node.url),
    head: node.headRefOid,
    mergeable: node.mergeable,
    failedChecks: checks
      .filter((entry) => checkResult(entry) === "failed")
      .map((entry) => entry.name ?? entry.context ?? "check"),
    reviews: node.reviews.totalCount,
    review: review && { author: review.author?.login ?? "someone", state: review.state },
  };
}

/** Pull requests by URL from one batched `resource(url:)` query's output; unknown URLs are left out. */
function parsePullRequestsByUrl(output: string): PullRequest[] {
  const data = (JSON.parse(output) as { data: Record<string, PullNode | null> }).data ?? {};
  return Object.values(data).flatMap((node) => parsePullNode(node) ?? []);
}

const urgency: Record<Stage, number> = { failing: 0, checks: 1, green: 2, done: 3, working: 4 };

/** Most urgent first: failing, then checks running, green, merged and closed; ties keep the given order. */
const byUrgency = (prs: readonly PullRequest[]) => [...prs].sort((a, b) => urgency[stageOf(a)] - urgency[stageOf(b)]);

export function stageOf(pr: PullRequest | undefined): Stage {
  if (!pr) return "working";
  switch (pr.state) {
    case "MERGED":
      return "done";
    case "CLOSED":
      return "working";
    case "OPEN":
      if (pr.checks.failed) return "failing";
      if (pr.checks.running) return "checks";
      return "green";
  }
}

/** The MergeLoop label a repository configures, or its default. */
function queueLabel(root: string): string {
  try {
    const config = readFileSync(join(root, ".mergepatrol", "mergepatrol.yml"), "utf8");
    return config.match(/^label:\s*["']?([^"'\s#]+)/m)?.[1] ?? "mergepatrol";
  } catch {
    return "mergepatrol";
  }
}

export const defaultShare = () => new GhShare(join(statusCacheDir(), "gh"));

type Cached<T> = { value?: T; checkedAt: number; pending: boolean };

const fresh = <T>(cache: Map<string, Cached<T>>, key: string, age: number) => {
  const entry = cache.get(key);
  return entry && (entry.pending || Date.now() - entry.checkedAt < age);
};
const store = <T>(cache: Map<string, Cached<T>>, key: string, value: T | undefined, ok: boolean, at = Date.now()) => {
  const last = cache.get(key);
  // A failed lookup keeps the last answer and waits a full period before trying again.
  cache.set(key, { value: ok ? value : last?.value, checkedAt: at, pending: false });
};

/** How soon a lookup another process is running is looked at again. */
const claimedRetry = 3_000;

/** Which of `keys` this process may look up; the rest are answered by the shared state or left for later. */
function plan<T>(share: GhShare | undefined, keys: readonly string[], age: number) {
  const now = Date.now();
  const answered = new Map<string, { value: T | undefined; at: number }>();
  const claimed: string[] = [];
  const releases: (() => void)[] = [];
  let retryAt = 0;
  const holdOff = share?.holdOffUntil() ?? 0;
  for (const key of keys) {
    if (!share) {
      claimed.push(key);
      continue;
    }
    const known = share.read<T>(key);
    if (known && now - known.at < age) answered.set(key, known);
    else if (holdOff > now) retryAt = Math.max(retryAt, holdOff);
    else {
      const release = share.claim(key);
      const again = release && share.read<T>(key);
      if (release && again && now - again.at < age) {
        release();
        answered.set(key, again);
      } else if (release) {
        claimed.push(key);
        releases.push(release);
      } else retryAt = Math.max(retryAt, now + claimedRetry);
    }
  }
  return {
    answered,
    claimed,
    retryAt,
    release: () => {
      for (const release of releases) release();
    },
  };
}

/** After a rate-limit error, every process waits until the reset GitHub reports. */
export async function holdOffAfter(share: GhShare | undefined, exec: Run, error: unknown) {
  if (!share || !isRateLimit(error)) return;
  const limits = await exec(["gh", "api", "rate_limit"], homedir()).catch(() => undefined);
  share.holdOff(resetFrom(limits, Date.now()));
}

/** Drops entries not used since the last sweep; a lookup in flight finishes first. */
const sweep = (cache: Map<string, Cached<unknown>>, used: Set<string>) => {
  for (const [key, entry] of cache) if (!used.has(key) && !entry.pending) cache.delete(key);
  used.clear();
};

export type PullRequestOptions = {
  exec?: Run;
  prAge?: number;
  /** How many `gh` calls may run at once. */
  ghSlots?: number;
  /** The GitHub CLI is installed. */
  gh?: boolean;
  /** Answers every kiln process on the machine shares; the default is the user's runtime directory. */
  share?: GhShare;
};

/** One query for many pull requests by URL; GitHub answers null for one it cannot see. */
const byUrlQuery = (urls: readonly string[]) =>
  `query {\n${urls.map((url, index) => `p${index}: resource(url: ${JSON.stringify(url)}) { ... on PullRequest { ${pullFields} } }`).join("\n")}\n}`;

/** How many pull requests one `resource(url:)` query asks for. */
const batchSize = 40;

/**
 * Each session's pull requests: the one for the branch it works on and every one it opened with
 * `gh pr create`, from caches `gh` fills in the background, so a slow `gh` never holds up a refresh.
 * A branch or a pull request is looked up at most once per `prAge`.
 */
export function pullRequests({
  exec = run,
  prAge = 60_000,
  ghSlots = 3,
  gh = Bun.which("gh") !== null,
  // A test's own `exec` never shares answers with the real `gh` ones.
  share = exec === run ? defaultShare() : undefined,
}: PullRequestOptions = {}) {
  const prs = new Map<string, Cached<PullRequest | undefined>>();
  const byUrl = new Map<string, Cached<PullRequest>>();
  const queue: { key: string; root: string; branch: string }[] = [];
  let waiting: string[] = [];
  const used = new Set<string>();
  const usedUrls = new Set<string>();
  const opened = openedPullRequests();
  let running = 0;
  const finish = () => {
    running--;
    drain();
  };
  const drain = () => {
    while (running < ghSlots) {
      const job = queue.shift();
      if (job) {
        const turn = plan<PullRequest>(share, [`branch\0${job.key}`], prAge);
        const [answer] = turn.answered.values();
        if (answer) store(prs, job.key, answer.value, true, answer.at);
        else if (!turn.claimed.length) store(prs, job.key, undefined, false, turn.retryAt - prAge);
        else {
          running++;
          exec(
            [
              "gh",
              "pr",
              "list",
              "--head",
              job.branch,
              "--state",
              "all",
              "--limit",
              "5",
              "--json",
              "number,url,state,isDraft,labels,statusCheckRollup,additions,deletions",
            ],
            job.root,
          )
            .then((output) => parsePullRequest(output, queueLabel(job.root)))
            .then(
              (pr) => {
                share?.write(`branch\0${job.key}`, pr, Date.now());
                store(prs, job.key, pr, true);
              },
              async (error) => {
                await holdOffAfter(share, exec, error);
                store(prs, job.key, undefined, false);
              },
            )
            .finally(() => {
              turn.release();
              finish();
            });
        }
        continue;
      }
      const wanted = waiting.slice(0, batchSize);
      if (!wanted.length) return;
      waiting = waiting.slice(batchSize);
      const turn = plan<PullRequest>(
        share,
        wanted.map((url) => `url\0${url}`),
        prAge,
      );
      for (const url of wanted) {
        const answer = turn.answered.get(`url\0${url}`);
        if (answer) store(byUrl, url, answer.value, true, answer.at);
        else if (!turn.claimed.includes(`url\0${url}`)) store(byUrl, url, undefined, false, turn.retryAt - prAge);
      }
      const batch = wanted.filter((url) => turn.claimed.includes(`url\0${url}`));
      if (!batch.length) continue;
      running++;
      exec(["gh", "api", "graphql", "-f", `query=${byUrlQuery(batch)}`], homedir())
        .then(parsePullRequestsByUrl)
        .then(
          (found) => {
            // GitHub answers with the canonical URL, which may differ in case from the one asked for.
            for (const url of batch) {
              const pr = found.find((candidate) => candidate.url.toLowerCase() === url.toLowerCase());
              share?.write(`url\0${url}`, pr, Date.now());
              store(byUrl, url, pr, true);
            }
          },
          async (error) => {
            await holdOffAfter(share, exec, error);
            for (const url of batch) store(byUrl, url, undefined, false);
          },
        )
        .finally(() => {
          turn.release();
          finish();
        });
    }
  };
  /** The pull request for the branch a session works on, as last looked up. */
  const ofBranch = (session: Session, lookUp: boolean): PullRequest | undefined => {
    const directory = sessionDirectory(session);
    const root = checkout(directory);
    // Read from the checkout each time, so a session that switches branch is looked up on its new one.
    const branch = root && gitBranch(directory);
    // A default branch is shared by many sessions, so a pull request found for it says nothing about one of them.
    if (!root || !branch || ["main", "master"].includes(branch)) return undefined;
    const key = `${commonGitDir(root)}\0${branch}`;
    used.add(key);
    if (lookUp && !fresh(prs, key, prAge)) {
      prs.set(key, { ...(prs.get(key) ?? { checkedAt: 0 }), pending: true });
      queue.push({ key, root, branch });
      drain();
    }
    return prs.get(key)?.value;
  };
  return {
    gh,
    /**
     * A session's pull requests as last looked up, most urgent first; cloud tasks have none. Each one it
     * opened itself is marked `opened`. With `lookUp` false it only reads the caches.
     */
    of(session: Session, lookUp = true): PullRequest[] {
      if (!gh || session.remote || session.place.kind === "cloud") return [];
      const branchPr = ofBranch(session, lookUp);
      const mine = opened.of(session);
      const urls = [...new Set([...(branchPr ? [branchPr.url] : []), ...mine])];
      for (const url of urls) {
        usedUrls.add(url);
        if (lookUp && !fresh(byUrl, url, prAge)) {
          byUrl.set(url, { ...(byUrl.get(url) ?? { checkedAt: 0 }), pending: true });
          waiting.push(url);
        }
      }
      if (lookUp) drain();
      return byUrgency(
        urls.flatMap((url) => {
          // The branch lookup answers first; the lookup by URL adds what the autopilot needs. Only the branch
          // lookup knows the repository's queue label, so its `queued` stands.
          const branch = url === branchPr?.url ? branchPr : undefined;
          const found = byUrl.get(url)?.value;
          const pr = found && branch ? { ...found, queued: branch.queued } : (found ?? branch);
          return pr ? [mine.includes(url) ? { ...pr, opened: true } : pr] : [];
        }),
      );
    },
    /** Lookups still running, so a row may yet leave Working. */
    pending: () => [...prs.values(), ...byUrl.values()].filter((entry) => entry.pending).length,
    /** Forgets branches, pull requests and transcripts no session asked about since the last sweep. */
    sweep() {
      sweep(prs, used);
      sweep(byUrl, usedUrls);
      opened.sweep();
    },
    /** Drops lookups not started yet, so `gh` stops once nobody is watching; they queue again when asked for. */
    cancel() {
      for (const job of queue.splice(0)) {
        const entry = prs.get(job.key);
        if (entry) prs.set(job.key, { ...entry, pending: false });
      }
      for (const url of waiting.splice(0)) {
        const entry = byUrl.get(url);
        if (entry) byUrl.set(url, { ...entry, pending: false });
      }
    },
  };
}
