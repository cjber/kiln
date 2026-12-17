import { expect, test } from "bun:test";
import { githubPr, githubRun, prState } from "./mcp";

type Fixture = Record<string, unknown>;

/** GitHub's REST API as a map from path to body; a path the test did not give is an error, so no read goes unseen. */
const github = (fixture: Fixture) => async (path: string) => {
  if (!(path in fixture)) throw new Error(`unexpected read: ${path}`);
  return fixture[path];
};

const repo = "cjber/kiln";
const sha = "abc";
const pr = (fields: Fixture = {}) => ({
  state: "open",
  merged: false,
  mergeable_state: "clean",
  html_url: "https://github.com/cjber/kiln/pull/7",
  head: { sha },
  base: { ref: "main" },
  ...fields,
});
const check = (name: string, run: number, conclusion: string | null, status = "completed") => ({
  name,
  status,
  conclusion,
  html_url: `https://github.com/cjber/kiln/actions/runs/${run}/job/1`,
});
const pullRequest = (
  fields: Fixture,
  checks: unknown[],
  runs: unknown[] = [],
  statuses: unknown[] = [],
  more: Fixture = {},
) =>
  github({
    [`repos/${repo}/pulls/7`]: pr(fields),
    [`repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`]: { workflow_runs: runs },
    [`repos/${repo}/commits/${sha}/check-runs?per_page=100`]: { check_runs: checks },
    [`repos/${repo}/commits/${sha}/status`]: { statuses },
    ...more,
  });

test("a merged, closed or conflicting pull request is told without reading its checks", async () => {
  expect(
    (await prState(repo, 7, github({ [`repos/${repo}/pulls/7`]: pr({ merged: true, state: "closed" }) }))).state,
  ).toBe("merged");
  expect((await prState(repo, 7, github({ [`repos/${repo}/pulls/7`]: pr({ state: "closed" }) }))).state).toBe("closed");
  expect((await prState(repo, 7, github({ [`repos/${repo}/pulls/7`]: pr({ mergeable_state: "dirty" }) }))).state).toBe(
    "conflict",
  );
});

test("the first failed check is red even while others run, and a failed commit status counts too", async () => {
  const red = await prState(
    repo,
    7,
    pullRequest({}, [check("lint", 1, "failure"), check("test", 1, null, "in_progress")]),
  );
  expect(red).toEqual({ state: "red", sha, url: pr().html_url, detail: ["lint"] });
  const status = await prState(
    repo,
    7,
    pullRequest({}, [check("lint", 1, "success")], [], [{ context: "ci/legacy", state: "error" }]),
  );
  expect(status.detail).toEqual(["ci/legacy"]);
});

test("a check from a cancelled run, or from a run a newer run of its workflow replaced, does not count", async () => {
  const runs = [
    { id: 1, workflow_id: 10, conclusion: "failure", created_at: "2026-01-01T00:00:00Z" },
    { id: 2, workflow_id: 10, conclusion: "success", created_at: "2026-01-01T01:00:00Z" },
    { id: 3, workflow_id: 11, conclusion: "cancelled", created_at: "2026-01-01T00:00:00Z" },
  ];
  const checks = [check("test", 1, "failure"), check("test", 2, "success"), check("deploy", 3, "cancelled")];
  expect((await prState(repo, 7, pullRequest({}, checks, runs))).state).toBe("green");
});

test("checks still running, or none yet, are pending", async () => {
  expect((await prState(repo, 7, pullRequest({}, [check("test", 1, null, "queued")]))).state).toBe("pending");
  expect((await prState(repo, 7, pullRequest({}, []))).state).toBe("pending");
});

test("a blocked pull request names the required check that never passed, or else its review", async () => {
  const rules = (contexts: string[]) => ({
    [`repos/${repo}/rules/branches/main`]: [
      {
        type: "required_status_checks",
        parameters: { required_status_checks: contexts.map((context) => ({ context })) },
      },
    ],
  });
  const missing = pullRequest(
    { mergeable_state: "blocked" },
    [check("lint", 1, "success")],
    [],
    [],
    rules(["lint", "test"]),
  );
  expect(await prState(repo, 7, missing)).toMatchObject({
    state: "blocked",
    detail: ["required check never passed: test"],
  });
  const review = pullRequest({ mergeable_state: "blocked" }, [check("lint", 1, "success")], [], [], rules(["lint"]));
  expect(await prState(repo, 7, review)).toMatchObject({ state: "blocked", detail: ["review"] });
});

test("github.pr tells each state once per head, from the subscription on, and only the states asked for", async () => {
  let checks = [check("test", 1, null, "in_progress")];
  const source = githubPr(async (path) => pullRequest({}, checks)(path));
  const args = { repo, number: 7 };
  const pending = await source.check(args, null);
  expect(pending).toEqual({ events: [], cursor: `${sha}:pending` });
  checks = [check("test", 1, "success")];
  const green = await source.check(args, pending.cursor);
  expect(green.events.map((event) => event.data)).toEqual([
    { repo, number: 7, state: "green", headSha: sha, url: pr().html_url, detail: [] },
  ]);
  expect((await source.check(args, green.cursor)).events).toEqual([]);
  // GitHub recomputing mergeability in between does not tell green again.
  checks = [check("test", 1, null, "queued")];
  const recomputing = await source.check(args, green.cursor);
  expect(recomputing).toEqual({ events: [], cursor: green.cursor });
  checks = [check("test", 1, "failure")];
  expect((await source.check({ ...args, on: ["merged"] }, recomputing.cursor)).events).toEqual([]);
});

test("github.run with run_id tells the run once when it finishes, even if it already had", async () => {
  let run = { id: 5, run_attempt: 1, status: "in_progress", conclusion: null as string | null };
  const source = githubRun(async () => ({
    ...run,
    name: "Release",
    head_branch: "main",
    head_sha: sha,
    event: "push",
    html_url: "https://github.com/cjber/kiln/actions/runs/5",
    updated_at: "2026-01-01T00:00:00Z",
  }));
  const args = { repo, run_id: 5 };
  const waiting = await source.check(args, null);
  expect(waiting.events).toEqual([]);
  run = { ...run, status: "completed", conclusion: "failure" };
  const done = await source.check(args, waiting.cursor);
  expect(done.events.map((event) => event.data)).toEqual([
    expect.objectContaining({ runId: 5, attempt: 1, conclusion: "failure", workflow: "Release" }),
  ]);
  expect((await source.check(args, done.cursor)).events).toEqual([]);
  run = { ...run, run_attempt: 2 };
  expect((await source.check(args, done.cursor)).events).toHaveLength(1);
});

test("github.run with a workflow tells runs that finish after the subscription, oldest first", async () => {
  const made = (id: number, updated_at: string) => ({
    id,
    run_attempt: 1,
    name: "Eval",
    head_branch: "main",
    head_sha: sha,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    html_url: `https://github.com/cjber/kiln/actions/runs/${id}`,
    updated_at,
  });
  let runs = [made(1, "2026-01-01T00:00:00Z")];
  const source = githubRun(async (path) => {
    expect(path).toBe(`repos/${repo}/actions/workflows/eval.yml/runs?status=completed&per_page=30&branch=main`);
    return { workflow_runs: runs };
  });
  const args = { repo, workflow: "eval.yml", branch: "main" };
  const start = await source.check(args, null);
  expect(start).toEqual({ events: [], cursor: "2026-01-01T00:00:00Z" });
  runs = [made(3, "2026-01-01T03:00:00Z"), made(2, "2026-01-01T02:00:00Z"), ...runs];
  const next = await source.check(args, start.cursor);
  expect(next.events.map((event) => event.data.runId)).toEqual([2, 3]);
  expect(next.cursor).toBe("2026-01-01T03:00:00Z");
});

test("github.run takes run_id or workflow, not both, and branch only with workflow", () => {
  const { input } = githubRun();
  expect(input.safeParse({ repo }).success).toBe(false);
  expect(input.safeParse({ repo, run_id: 1, workflow: "x" }).success).toBe(false);
  expect(input.safeParse({ repo, run_id: 1, branch: "main" }).success).toBe(false);
  expect(input.safeParse({ repo, workflow: "x", branch: "main" }).success).toBe(true);
});
