import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PullRequest } from "./pull-requests";
import { type DetailOptions, sessionDetail } from "./session-detail";
import { type Session, sessionRepositoryLabel } from "./sessions";

const session: Session = {
  agent: "claude",
  title: "Addon releases, quest XP bar",
  cwd: "/tweaks-forever",
  branch: "cb/quest-xp-bar",
  startedAt: 1,
  place: { kind: "kiln", name: "quest" },
};
const pull = (checks: PullRequest["checks"], number = 123): PullRequest => ({
  number,
  url: "https://github.com/cjber/tweaks-forever/pull/123",
  state: "OPEN",
  draft: false,
  additions: 1,
  deletions: 1,
  queued: false,
  checks,
  repository: "tweaks-forever",
});

const detail = (value: Session, options?: DetailOptions) =>
  sessionDetail(value, options)
    .map((part) => part.text)
    .join(" · ");

test("the detail line names the repository, branch, every pull request newest first and changed files", () => {
  expect(
    detail(session, {
      prs: [pull({ passed: 1, failed: 1, running: 0 }), pull({ passed: 1, failed: 0, running: 0 }, 130)],
      changes: 19,
    }),
  ).toBe("tweaks-forever · cb/quest-xp-bar · #130 ● · #123 ● · 19 changed");
});

test("a branch without a pull request says so, and the default branch leaves it out", () => {
  expect(detail(session, { changes: 2 })).toContain("cb/quest-xp-bar · no PR yet · 2 changed");
  expect(
    detail({ ...session, branch: "main" }, { prs: [pull({ passed: 1, failed: 0, running: 0 })], changes: 2 }),
  ).toBe("tweaks-forever · main · 2 changed");
});

test.each([
  [{ passed: 1, failed: 1, running: 0 }, "failing"],
  [{ passed: 1, failed: 0, running: 1 }, "checks"],
  [{ passed: 1, failed: 0, running: 0 }, "green"],
] as const)("each pull request carries its stage for its dot", (checks, stage) => {
  expect(sessionDetail(session, { prs: [pull(checks)] })).toContainEqual({
    text: "#123 ●",
    stage,
  });
});

test("a remote session's detail label is the basename of its remote repository path", () => {
  const remote: Session = {
    ...session,
    cwd: "/not/on/this/computer/checkout",
    place: { kind: "remote" },
    remote: {
      device: { name: "work-box", device: "device", paths: [], remoteRoot: "/", transport: "ssh" },
      name: "claude:tweaks",
      repository: "/srv/checkouts/tweaks-forever",
    },
  };
  expect(detail(remote)).toBe("tweaks-forever · cb/quest-xp-bar · no PR yet");
});

test("a repository label prefers the origin remote, then the main checkout name", () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-remote-name-"));
  try {
    const remote = join(root, "local-clone");
    mkdirSync(join(remote, ".git"), { recursive: true });
    writeFileSync(
      join(remote, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:cjber/tweaks-forever.git\n',
    );
    expect(sessionRepositoryLabel({ ...session, cwd: remote })).toBe("tweaks-forever");
    const plain = join(root, "plain");
    mkdirSync(plain);
    expect(sessionRepositoryLabel({ ...session, cwd: plain })).toBe("plain");

    const main = join(root, "atlas");
    const linked = join(root, "atlas-fix");
    const gitDir = join(main, ".git", "worktrees", "fix");
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(linked);
    writeFileSync(join(gitDir, "commondir"), "../..\n");
    writeFileSync(join(linked, ".git"), `gitdir: ${gitDir}\n`);
    const linkedSession: Session = { ...session, workdir: join(linked, "src") };
    expect(detail(linkedSession)).toBe("atlas · cb/quest-xp-bar · no PR yet");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
