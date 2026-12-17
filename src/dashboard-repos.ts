import { homedir } from "node:os";
import type { GhShare } from "./gh-shared";

/** A pull request you authored that merged or closed, as the repository page draws it. */
export type RepoPr = {
  repository: string;
  number: number;
  title: string;
  openedAt: number;
  /** When it merged, or when it closed without merging. */
  closedAt: number;
  merged: boolean;
  additions: number;
  deletions: number;
};

export type RepoActivity = {
  /** Every pull request that merged or closed in the window, newest first. */
  prs: RepoPr[];
  /** Days in the window GitHub has not answered for yet. */
  missing: number;
  days: number;
};

type Run = (argv: string[], cwd: string) => Promise<string>;

// 40 per page: pages of 100 with line counts time out at GitHub as 502s on busy days.
const query = `query($q: String!, $c: String) {
  search(query: $q, type: ISSUE, first: 40, after: $c) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { number title createdAt mergedAt closedAt additions deletions repository { nameWithOwner } } }
  }
}`;

type Node = {
  number?: number;
  title?: string;
  createdAt?: string;
  mergedAt?: string | null;
  closedAt?: string | null;
  additions?: number;
  deletions?: number;
  repository?: { nameWithOwner: string };
};

export function parseRepoPage(output: string): { prs: RepoPr[]; next?: string } {
  const search = (
    JSON.parse(output) as {
      data: { search: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Node[] } };
    }
  ).data.search;
  const prs = search.nodes.flatMap((node): RepoPr[] => {
    const closed = node.mergedAt ?? node.closedAt;
    if (!node.repository || !node.number || !node.createdAt || !closed) return [];
    return [
      {
        repository: node.repository.nameWithOwner,
        number: node.number,
        title: node.title ?? "",
        openedAt: Date.parse(node.createdAt),
        closedAt: Date.parse(closed),
        merged: Boolean(node.mergedAt),
        additions: node.additions ?? 0,
        deletions: node.deletions ?? 0,
      },
    ];
  });
  return { prs, next: search.pageInfo.hasNextPage ? (search.pageInfo.endCursor ?? undefined) : undefined };
}

const searches = (day: string) => [
  `is:pr author:@me merged:${day}`,
  `is:pr author:@me is:closed is:unmerged closed:${day}`,
];

/**
 * The pull requests you merged or closed over the last `days` UTC days, one GitHub search per day and
 * outcome. A finished day changes rarely, so it is looked up again only after `pastAge`; today after
 * `todayAge`. Answers are shared with every kiln process through `share`.
 */
export function repoActivity({
  exec,
  share,
  onError = async () => {},
  days = 30,
  todayAge = 5 * 60_000,
  pastAge = 6 * 60 * 60_000,
  pace = 2_500,
  pause = 10 * 60_000,
  now = Date.now,
}: {
  exec: Run;
  share?: GhShare;
  /** Called with a failed lookup, so a primary rate limit holds off every process's GitHub lookups. */
  onError?: (error: unknown) => Promise<void>;
  days?: number;
  todayAge?: number;
  pastAge?: number;
  /** At least this long between search pages: GitHub refuses bursts of searches with a secondary rate limit. */
  pace?: number;
  /** How long any failed lookup, a secondary rate limit included, stops further searches here. */
  pause?: number;
  now?: () => number;
}) {
  const known = new Map<string, { prs: RepoPr[]; at: number }>();
  let running = false;
  let pausedUntil = 0;
  let lastPage = 0;
  const window = () =>
    Array.from({ length: days }, (_, index) => new Date(now() - index * 86_400_000).toISOString().slice(0, 10));
  const keysOf = (day: string) => searches(day).map((search) => ({ search, key: `repos:${search}` }));

  const lookUp = async (search: string) => {
    const prs: RepoPr[] = [];
    let cursor: string | undefined;
    do {
      const argv = ["gh", "api", "graphql", "-f", `query=${query}`, "-f", `q=${search}`];
      if (cursor) argv.push("-f", `c=${cursor}`);
      const wait = lastPage + pace - now();
      if (wait > 0) await Bun.sleep(wait);
      lastPage = now();
      const page = parseRepoPage(await exec(argv, homedir()));
      prs.push(...page.prs);
      cursor = page.next;
    } while (cursor);
    return prs;
  };

  return {
    /** Looks up the days that are due, one at a time; a call while one runs does nothing. */
    async refresh() {
      if (running || now() < Math.max(pausedUntil, share?.holdOffUntil() ?? 0)) return;
      running = true;
      try {
        const today = window()[0];
        const wanted = new Set<string>();
        for (const day of window()) {
          // A day read before it ended (with ten minutes for GitHub's search index) may lack its last merges,
          // so it keeps today's age until it is read again afterwards.
          const ended = Date.parse(day) + 86_400_000 + 10 * 60_000;
          const fresh = (at: number) => now() - at < (day !== today && at >= ended ? pastAge : todayAge);
          for (const { search, key } of keysOf(day)) {
            wanted.add(key);
            const mine = known.get(key);
            if (mine && fresh(mine.at)) continue;
            const shared = share?.read<RepoPr[]>(key);
            if (shared?.value && fresh(shared.at)) {
              known.set(key, { prs: shared.value, at: shared.at });
              continue;
            }
            const release = share ? share.claim(key) : () => {};
            if (!release) continue;
            try {
              const prs = await lookUp(search);
              known.set(key, { prs, at: now() });
              share?.write(key, prs, now());
            } catch (error) {
              pausedUntil = now() + pause;
              await onError(error);
              return;
            } finally {
              release();
            }
          }
        }
        for (const key of known.keys()) if (!wanted.has(key)) known.delete(key);
      } finally {
        running = false;
      }
    },
    value(): RepoActivity {
      const prs = new Map<string, RepoPr>();
      let missing = 0;
      for (const day of window()) {
        const found = keysOf(day).map(({ key }) => known.get(key));
        if (found.some((entry) => !entry)) missing++;
        // Days run newest first, so a pull request closed and later reopened and merged keeps its latest outcome.
        for (const pr of found.flatMap((entry) => entry?.prs ?? []))
          if (!prs.has(`${pr.repository}#${pr.number}`)) prs.set(`${pr.repository}#${pr.number}`, pr);
      }
      return { prs: [...prs.values()].sort((a, b) => b.closedAt - a.closedAt), missing, days };
    },
  };
}
