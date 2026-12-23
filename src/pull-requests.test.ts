import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhShare } from "./gh-shared";
import { parsePullRequest, pullRequests, stageOf } from "./pull-requests";
import type { Session } from "./sessions";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const run = (name: string, conclusion: string | null, status = "COMPLETED") => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
});
const pr = (state: string, checks: object[], labels: string[] = []) => ({
  number: 7,
  url: "https://github.com/cjber/kiln/pull/7",
  state,
  isDraft: false,
  additions: 12,
  deletions: 3,
  labels: labels.map((name) => ({ name })),
  statusCheckRollup: checks,
});

test.each([
  ["no pull request", [], "working"],
  ["a merged pull request", [pr("MERGED", [run("ci", "FAILURE")])], "done"],
  ["a closed pull request", [pr("CLOSED", [])], "working"],
  ["an open one with a check running", [pr("OPEN", [run("ci", "SUCCESS"), run("e2e", null, "IN_PROGRESS")])], "checks"],
  ["an open one with a failed check", [pr("OPEN", [run("ci", "TIMED_OUT"), run("e2e", null, "QUEUED")])], "failing"],
  ["an open one with a failed status", [pr("OPEN", [{ __typename: "StatusContext", state: "ERROR" }])], "failing"],
  ["an open one all green", [pr("OPEN", [run("ci", "SUCCESS"), run("lint", "SKIPPED")])], "green"],
  ["the open one over an older merged one", [pr("OPEN", [run("ci", "SUCCESS")]), pr("MERGED", [])], "green"],
] as const)("%s sets the stage", (_, found, stage) => {
  expect(stageOf(parsePullRequest(JSON.stringify(found), "mergepatrol"))).toBe(stage);
});

test("a pull request reports its counts and the repository's queue label", () => {
  const parsed = parsePullRequest(
    JSON.stringify([pr("OPEN", [run("ci", "SUCCESS"), run("e2e", "FAILURE")], ["land"])]),
    "land",
  );
  expect(parsed).toMatchObject({ additions: 12, deletions: 3, queued: true, checks: { passed: 1, failed: 1 } });
});

function branchCheckout(branch = "cb/a") {
  const root = mkdtempSync(join(tmpdir(), "kiln-prs-"));
  directories.push(root);
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  return root;
}

const branchSession = (root: string): Session => ({
  id: root,
  agent: "claude",
  cwd: root,
  startedAt: 1,
  place: { kind: "elsewhere" },
});

/** A GraphQL pull request node, as the lookup's `pullFields` asks for it. */
const node = (url: string, checks: object[], extra: object = {}) => ({
  number: Number(url.split("/").at(-1)),
  url,
  state: "OPEN",
  isDraft: false,
  additions: 2,
  deletions: 1,
  mergeable: "MERGEABLE",
  headRefOid: "abc123",
  labels: { nodes: [{ name: "mergepatrol" }] },
  reviews: { totalCount: 0, nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
  ...extra,
});

test("a session's pull requests combine the branch lookup and the lookup by URL", async () => {
  const root = branchCheckout("cb/feature");
  mkdirSync(join(root, ".mergepatrol"));
  writeFileSync(join(root, ".mergepatrol", "mergepatrol.yml"), "label: land\n");
  const calls: string[][] = [];
  const prs = pullRequests({
    gh: true,
    exec: async (argv) => {
      calls.push(argv);
      if (argv[2] === "graphql")
        return JSON.stringify({
          data: {
            p0: node("https://github.com/cjber/kiln/pull/7", [run("ci", null, "IN_PROGRESS")], {
              labels: { nodes: [{ name: "land" }] },
            }),
          },
        });
      return JSON.stringify([pr("OPEN", [run("ci", null, "IN_PROGRESS")], ["land"])]);
    },
  });
  const session = branchSession(root);
  prs.of(session);
  let found = prs.of(session, false);
  // As on a refresh, ask again once the branch lookup lands so its URL joins the next batch.
  for (let tries = 0; tries < 200 && (!found[0]?.head || prs.pending() > 0); tries++) {
    await Bun.sleep(10);
    prs.of(session);
    found = prs.of(session, false);
  }
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({
    number: 7,
    repository: "kiln",
    head: "abc123",
    queued: true,
    checks: { running: 1 },
  });
  expect(stageOf(found[0])).toBe("checks");
  // Cached answers are reused on a later read instead of looking the branch up again.
  expect(prs.of(session)).toHaveLength(1);
  expect(calls.filter((argv) => argv[1] === "pr")).toHaveLength(1);
  expect(calls.filter((argv) => argv[2] === "graphql")).toHaveLength(1);
  expect(pullRequests({ gh: false, exec: async () => "[]" }).of(session)).toEqual([]);
});

test("cancelled pull request lookups that have not started never run", async () => {
  const root = branchCheckout("cb/a");
  let finish = () => {};
  const calls: string[] = [];
  const prs = pullRequests({
    gh: true,
    ghSlots: 1,
    exec: (argv) => {
      calls.push(argv[4] ?? "");
      return new Promise((resolve) => (finish = () => resolve("[]")));
    },
  });
  const other = join(root, "other");
  mkdirSync(join(other, ".git"), { recursive: true });
  writeFileSync(join(other, ".git", "HEAD"), "ref: refs/heads/cb/b\n");
  prs.of(branchSession(root));
  prs.of(branchSession(other));
  prs.cancel();
  finish();
  await Bun.sleep(10);
  expect(calls).toEqual(["cb/a"]);
  expect(prs.pending()).toBe(0);
});

test("kiln processes sharing a directory look a branch up once per period", async () => {
  const root = branchCheckout();
  const share = new GhShare(mkdtempSync(join(tmpdir(), "kiln-share-")));
  directories.push(share.dir);
  const calls: string[][] = [];
  const exec = async (argv: string[]) => {
    calls.push(argv);
    return JSON.stringify([pr("OPEN", [run("ci", "SUCCESS")])]);
  };
  const first = pullRequests({ gh: true, exec, share });
  const second = pullRequests({ gh: true, exec, share });
  first.of(branchSession(root));
  await Bun.sleep(20);
  expect(second.of(branchSession(root))[0]?.number).toBe(7);
  expect(calls.filter((argv) => argv[1] === "pr")).toHaveLength(1);
});

test("a process waits while another holds the lookup", async () => {
  const root = branchCheckout();
  const share = new GhShare(mkdtempSync(join(tmpdir(), "kiln-share-")));
  directories.push(share.dir);
  const calls: string[][] = [];
  const exec = async (argv: string[]) => {
    calls.push(argv);
    return "[]";
  };
  const first = pullRequests({ gh: true, exec, share });
  first.of(branchSession(root));
  // Both ask in the same tick: the second finds the claim taken and runs no `gh`.
  const second = pullRequests({ gh: true, exec, share });
  second.of(branchSession(root));
  await Bun.sleep(20);
  expect(calls.filter((argv) => argv[1] === "pr")).toHaveLength(1);
});

test("a rate-limit error holds every process off until the reset GitHub reports", async () => {
  const root = branchCheckout();
  const share = new GhShare(mkdtempSync(join(tmpdir(), "kiln-share-")));
  directories.push(share.dir);
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const calls: string[][] = [];
  const exec = async (argv: string[]) => {
    calls.push(argv);
    if (argv[2] === "rate_limit")
      return JSON.stringify({ resources: { core: { remaining: 0, reset }, graphql: { remaining: 9, reset: 1 } } });
    throw new Error("API rate limit exceeded for user");
  };
  const first = pullRequests({ gh: true, exec, share, prAge: 10 });
  first.of(branchSession(root));
  await Bun.sleep(30);
  expect(share.holdOffUntil()).toBe(reset * 1000);
  const looked = calls.length;
  // Another process, and this one after its period, make no further calls.
  const second = pullRequests({ gh: true, exec, share, prAge: 10 });
  second.of(branchSession(root));
  await Bun.sleep(30);
  first.of(branchSession(root));
  await Bun.sleep(30);
  expect(calls).toHaveLength(looked);
});
