import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRepoPage, repoActivity } from "./dashboard-repos";
import { GhShare } from "./gh-shared";

const day = Date.parse("2026-12-16T12:00:00Z");
const page = (nodes: object[], next?: string) =>
  JSON.stringify({ data: { search: { pageInfo: { hasNextPage: Boolean(next), endCursor: next ?? null }, nodes } } });
const merged = (number: number, repository = "cjber/kiln") => ({
  number,
  title: `PR ${number}`,
  createdAt: "2026-12-16T10:00:00Z",
  mergedAt: "2026-12-16T11:00:00Z",
  closedAt: "2026-12-16T11:00:00Z",
  additions: 10,
  deletions: 4,
  repository: { nameWithOwner: repository },
});

test("a search page keeps merged and closed pull requests with their line counts", () => {
  const closed = { ...merged(2), mergedAt: null, closedAt: "2026-12-16T11:30:00Z" };
  expect(parseRepoPage(page([merged(1), closed, {}], "next"))).toEqual({
    prs: [
      {
        repository: "cjber/kiln",
        number: 1,
        title: "PR 1",
        openedAt: Date.parse("2026-12-16T10:00:00Z"),
        closedAt: Date.parse("2026-12-16T11:00:00Z"),
        merged: true,
        additions: 10,
        deletions: 4,
      },
      expect.objectContaining({ number: 2, merged: false, closedAt: Date.parse("2026-12-16T11:30:00Z") }),
    ],
    next: "next",
  });
});

test("each day is searched once per period, every page followed, and shared with other processes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-repos-test-"));
  try {
    const calls: string[] = [];
    const exec = async (argv: string[]) => {
      const search = argv.find((part) => part.startsWith("q="))?.slice(2) ?? "";
      calls.push(search);
      if (search === "is:pr author:@me merged:2026-12-16")
        return argv.some((part) => part === "c=p2") ? page([merged(2)]) : page([merged(1)], "p2");
      return page([]);
    };
    let now = day;
    const make = () => repoActivity({ exec, share: new GhShare(dir), days: 2, pace: 0, now: () => now });
    const first = make();
    await first.refresh();
    expect(calls).toHaveLength(5);
    expect(first.value()).toMatchObject({ missing: 0, days: 2, prs: [{ number: 1 }, { number: 2 }] });

    // Another process reads the shared answers instead of asking GitHub again.
    await make().refresh();
    expect(calls).toHaveLength(5);

    // Past the short period only today is asked again.
    now += 6 * 60_000;
    await first.refresh();
    expect(calls.slice(5).every((search) => search.endsWith("2026-12-16"))).toBe(true);
    expect(calls).toHaveLength(8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed lookup pauses these searches, then tries again", async () => {
  let calls = 0;
  let now = day;
  const activity = repoActivity({
    exec: async () => {
      calls++;
      throw new Error("secondary rate limit");
    },
    days: 3,
    pace: 0,
    now: () => now,
  });
  await activity.refresh();
  await activity.refresh();
  expect(calls).toBe(1);
  expect(activity.value().missing).toBe(3);
  now += 10 * 60_000;
  await activity.refresh();
  expect(calls).toBe(2);
});

test("a day read before it ended is read again, and the newest outcome wins", async () => {
  let now = Date.parse("2026-12-10T23:58:00Z");
  const pages: Record<string, unknown[]> = {};
  const node = (number: number, closed: string, merged: boolean) => ({
    number,
    title: "t",
    createdAt: "2026-12-01T00:00:00Z",
    mergedAt: merged ? closed : null,
    closedAt: closed,
    additions: 1,
    deletions: 0,
    repository: { nameWithOwner: "cjber/kiln" },
  });
  pages["merged:2026-12-11"] = [node(5, "2026-12-11T10:00:00Z", true)];
  pages["closed:2026-12-10"] = [node(5, "2026-12-10T09:00:00Z", false)];
  let calls = 0;
  const activity = repoActivity({
    exec: async (argv) => {
      calls++;
      const q = argv.find((part) => part.startsWith("q="))?.slice(2) ?? "";
      const key = Object.keys(pages).find(
        (suffix) => q.endsWith(suffix.split(":")[1] ?? "") && q.includes(suffix.split(":")[0] ?? ""),
      );
      return JSON.stringify({
        data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: key ? pages[key] : [] } },
      });
    },
    days: 2,
    pace: 0,
    now: () => now,
  });
  await activity.refresh();
  expect(calls).toBe(4);
  now = Date.parse("2026-12-11T10:30:00Z");
  await activity.refresh();
  // Today again (2) plus the 10th, read at 23:58 before it ended (2).
  expect(calls).toBe(8);
  expect(activity.value().prs).toEqual([expect.objectContaining({ number: 5, merged: true })]);
});
