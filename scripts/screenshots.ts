/**
 * Render the README screenshots from the real UI with demo sessions.
 *
 *   bun scripts/screenshots.ts
 *
 * tui draws each shot off-screen and presses the keys that open the requested panel. The script waits
 * for text that identifies the panel before drawing its cells to SVG. rsvg-convert writes assets/<name>.png.
 * The fonts are JetBrains Mono where installed, else any monospace.
 */

import "./demo-home";

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type AppOptions, type Color, createTestApp } from "tui";
import { createApp } from "../src/app";
import type { DashboardRow, DashboardSnapshot, PullRequest } from "../src/dashboard";
import type { RepoActivity, RepoPr } from "../src/dashboard-repos";
import type { Ledger } from "../src/edits";
import { createEditsView } from "../src/edits-view";
import type { OrchestratorController, OrchestratorSnapshot } from "../src/orchestrator";
import type { QuotaAccount } from "../src/quota";
import { nestSessions, type Session } from "../src/sessions";
import { defaults } from "../src/settings";
import type { Skill } from "../src/skills";
import { createSkillsView } from "../src/skills-view";
import { color } from "../src/tui";

const cols = 92;
const rows = 17;
const cell = { width: 9, height: 20 };
const pad = 20;
const out = join(import.meta.dir, "..", "assets");
const scratch = mkdtempSync(join(tmpdir(), "kiln-shots-"));
const demoSkills: Skill[] = [
  { name: "deploy", directory: ".agents/skills/deploy", external: false, claude: "shared", pi: "shared" },
  { name: "review", directory: ".agents/skills/review", external: false, claude: "conflict", pi: "missing" },
];

// Freeze the fixture clock so elapsed labels and detail timestamps are reproducible.
Date.now = () => 1_800_000_000_000;
const minutes = (count: number) => Date.now() - count * 60_000;
const code = (repo: string) => join(homedir(), "code", repo);
const kiln = (name: string) => ({ kind: "kiln", name }) as const;

const window = (label: string, percent: number, hours: number) => ({
  label,
  percent,
  resetsAt: Date.now() + hours * 3_600_000,
});
const demoQuota: QuotaAccount[] = [
  {
    agent: "claude",
    name: "work",
    windows: [window("5h", 50, 3), window("wk", 38, 90)],
    source: "claude-usage",
  },
  { agent: "claude", name: "home", windows: [window("wk", 0, 90)], source: "claude-usage" },
  { agent: "codex", name: "default", windows: [window("wk", 34, 120)], source: "codex-daemon" },
  { agent: "codex", name: "team", windows: [window("wk", 91, 20)], source: "codex-daemon" },
  {
    agent: "muse",
    windows: [],
    spentUntil: Date.now() + 4 * 86_400_000,
    source: "none",
  },
  {
    agent: "opencode",
    windows: [window("5h", 12, 2), window("wk", 30, 60), window("mo", 41, 300)],
    source: "opencode-go",
  },
  { agent: "agy", windows: [], source: "none" },
  { agent: "pi", windows: [], source: "none" },
];

const demo: Session[] = [
  {
    pid: 101,
    title: "Cache map tiles",
    agent: "claude",
    account: "work",
    cwd: code("atlas"),
    lastActiveAt: minutes(2),
    startedAt: minutes(42),
    activity: "working",
    branch: "feat/tile-cache",
    place: kiln("a"),
  },
  {
    pid: 102,
    title: "Fix retry backoff",
    agent: "codex",
    account: "team",
    cwd: code("atlas"),
    // The remote row opens first in the list shot, where it belongs to a separate group.
    lastActiveAt: minutes(2) - 1_000,
    startedAt: minutes(18),
    activity: "waiting",
    branch: "fix/retry-backoff",
    place: kiln("b"),
  },
  {
    pid: 103,
    title: "Update shell bindings",
    agent: "pi",
    cwd: code("dotfiles"),
    lastActiveAt: minutes(2),
    startedAt: minutes(7),
    activity: "working",
    branch: "main",
    place: kiln("c"),
  },
  {
    pid: 104,
    title: "Draft terminal tools post",
    agent: "opencode",
    cwd: code("blog"),
    lastActiveAt: minutes(2),
    startedAt: minutes(190),
    activity: "idle",
    branch: "draft/terminal-tools",
    place: kiln("d"),
  },
  {
    pid: 105,
    title: "Review the retry fix",
    parentSessionPid: 102,
    agent: "claude",
    cwd: code("kiln"),
    lastActiveAt: minutes(2),
    startedAt: minutes(64),
    activity: "waiting",
    branch: "main",
    place: kiln("e"),
  },
  {
    agent: "codex",
    cwd: join(homedir(), ".worktrees", "atlas", "search-index"),
    // The oldest atlas session, so it sorts last in its group and the list shots open on the tile-cache row.
    lastActiveAt: minutes(1400),
    startedAt: minutes(1500),
    activity: "idle",
    branch: "feat/search-index",
    place: kiln("01a0f1ac"),
  },
  {
    agent: "claude",
    cwd: homedir(),
    startedAt: minutes(24),
    activity: "idle",
    place: { kind: "cloud", id: "cse_demo", title: "atlas: check release changes" },
  },
  {
    agent: "claude",
    title: "Summarise release notes",
    cwd: code("blog"),
    lastActiveAt: minutes(300),
    startedAt: minutes(320),
    lifecycle: "completed",
    place: { kind: "job", id: "0b276145", attach: ["claude", "attach", "0b276145"] },
  },
];

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const cssColor = (value: Color, fallback: string) =>
  typeof value === "string" && value.startsWith("#") ? value : fallback;

type Setup = ReturnType<typeof createTestApp>;
type View = Pick<AppOptions, "view" | "keys"> & {
  start?: (invalidate: () => void) => void;
  stop?: () => void;
};

function svg(setup: Setup, rows: number, columns = cols): string {
  const width = columns * cell.width + pad * 2;
  const height = rows * cell.height + pad * 2;
  const backgrounds: string[] = [];
  const glyphs: string[] = [];
  for (let row = 0; row < rows; row++) {
    const y = pad + row * cell.height;
    for (let col = 0; col < columns; col++) {
      const x = pad + col * cell.width;
      const { text, fg, bg, bold } = setup.cell(col, row);
      const fill = cssColor(bg, color.bg);
      if (fill !== color.bg) {
        backgrounds.push(`<rect x="${x}" y="${y}" width="${cell.width}" height="${cell.height}" fill="${fill}"/>`);
      }
      if (text.trim()) {
        const weight = bold ? ' font-weight="bold"' : "";
        glyphs.push(
          `<text x="${x}" y="${y + 15}" fill="${cssColor(fg, color.fg)}"${weight} xml:space="preserve">${escapeXml(text)}</text>`,
        );
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" font-family="JetBrainsMono Nerd Font Mono, JetBrains Mono, monospace" font-size="15">
<rect width="100%" height="100%" rx="10" fill="${color.bg}"/>
${backgrounds.join("\n")}
${glyphs.join("\n")}
</svg>
`;
}

/** Require the state the shot asked for so a stale list fails the run. */
async function reach(setup: Setup, shot: string, keys: string[], expected: readonly string[]): Promise<void> {
  for (const key of keys) setup.press(key);
  const deadline = performance.now() + 10_000;
  while (true) {
    const screen = setup.screen().join("\n");
    if (expected.every((text) => screen.includes(text))) return;
    if (performance.now() >= deadline) {
      const wanted = expected.map((text) => JSON.stringify(text)).join(", ");
      const how = keys.length ? ` after ${keys.join(" ")}` : " after render";
      throw new Error(`${shot}: expected ${wanted}${how}, saw:\n${screen}`);
    }
    await Bun.sleep(10);
  }
}

async function capture(
  app: View,
  name: string,
  keys: string[],
  expected: readonly string[],
  initial: string,
  rows: number,
  columns = cols,
) {
  const setup = createTestApp({ view: app.view, keys: app.keys, columns, rows });
  const path = join(scratch, `${name}.svg`);
  try {
    app.start?.(() => setup.frame.redraw());
    await reach(setup, name, [], [initial]);
    await reach(setup, name, keys, expected);
    await Bun.write(path, svg(setup, rows, columns));
  } finally {
    app.stop?.();
  }
  const png = Bun.spawnSync(["rsvg-convert", "--zoom", "2", "-o", join(out, `${name}.png`), path], {
    stderr: "inherit",
  });
  if (png.exitCode !== 0) throw new Error(`rsvg-convert failed for ${name}`);
  console.log(`assets/${name}.png`);
}

async function shoot(
  name: string,
  keys: string[],
  expected: readonly string[],
  initial = "kiln 8 tasks",
): Promise<void> {
  const view =
    name === "skills"
      ? createSkillsView({
          project: code("atlas"),
          onBack: () => {},
          edit: async () => {},
          loadSkills: () => demoSkills,
        })
      : createApp({
          initialSettings: defaults,
          onQuit: () => {},
          loadQuota: async () => demoQuota,
          loadSessions: async () =>
            nestSessions(
              name === "unavailable"
                ? demo.map((session, index) => (index ? session : { ...session, activity: undefined }))
                : name === "archive"
                  ? demo.map((session, index) =>
                      index === 1
                        ? {
                            ...session,
                            place: {
                              kind: "thread" as const,
                              id: "019a7c",
                              attach: ["codex", "resume", "019a7c"],
                            },
                          }
                        : session,
                    )
                  : name === "list"
                    ? demo.map((session, index) =>
                        index === 0
                          ? {
                              ...session,
                              pid: undefined,
                              cwd: "/srv/atlas",
                              place: { kind: "remote" },
                              remote: {
                                device: {
                                  name: "cloud-dev",
                                  device: "dev",
                                  paths: [code("atlas")],
                                  remoteRoot: "/srv/atlas",
                                  transport: ["nebula-ai", "devices", "ssh"],
                                },
                                name: "claude:map-tiles",
                                repository: "/srv/atlas",
                              },
                            }
                          : session,
                      )
                    : demo,
            ),
        });
  await capture(view, name, keys, expected, initial, rows);
}

/** The edits view over a demo checkout: one prompt by Claude, a later doc comment by Codex. */
async function shootEdits(
  name: string,
  keys: string[],
  expected: readonly string[],
  initial = "Cap the cache at 512 tiles",
): Promise<void> {
  const file = join(code("atlas"), "src", "tiles.ts");
  const text = [
    'import { fetchTile } from "./net";',
    "",
    "const cache = new Map<string, Uint8Array>();",
    "const limit = 512;",
    "",
    "/** A tile from memory, else the network. Old tiles leave first. */",
    "export async function tile(key: string): Promise<Uint8Array> {",
    "  const hit = cache.get(key);",
    "  if (hit) return hit;",
    "  const bytes = await fetchTile(key);",
    "  if (cache.size >= limit) cache.delete(cache.keys().next().value as string);",
    "  cache.set(key, bytes);",
    "  return bytes;",
    "}",
  ].join("\n");
  const [first, backoff] = demo as [Session, Session];
  const tiles = { ...first, id: "4f2c9a" };
  const claude: Ledger = {
    turns: [
      { prompt: "Cache map tiles in memory so panning stops refetching", at: minutes(30) },
      { prompt: "Cap the cache at 512 tiles", at: minutes(6) },
    ],
    edits: [
      {
        id: "c1",
        at: minutes(29),
        file,
        change: "update",
        turn: 0,
        hunks: [
          {
            oldStart: 1,
            oldLines: 4,
            newStart: 1,
            newLines: 11,
            lines: [
              ' import { fetchTile } from "./net";',
              " ",
              "+const cache = new Map<string, Uint8Array>();",
              "+",
              " export async function tile(key: string): Promise<Uint8Array> {",
              "+  const hit = cache.get(key);",
              "+  if (hit) return hit;",
              "   const bytes = await fetchTile(key);",
              "+  cache.set(key, bytes);",
              "+  return bytes;",
              "-  return bytes;",
              " }",
            ].map((line) => (line.startsWith("   ") ? ` ${line.slice(1)}` : line)),
          },
        ],
      },
      {
        id: "c2",
        at: minutes(5),
        file,
        change: "update",
        turn: 1,
        hunks: [
          {
            oldStart: 3,
            oldLines: 1,
            newStart: 3,
            newLines: 2,
            lines: [" const cache = new Map<string, Uint8Array>();", "+const limit = 512;"],
          },
          {
            oldStart: 8,
            oldLines: 2,
            newStart: 9,
            newLines: 3,
            lines: [
              "   const bytes = await fetchTile(key);",
              "+  if (cache.size >= limit) cache.delete(cache.keys().next().value as string);",
              "   cache.set(key, bytes);",
            ].map((line) => (line.startsWith("   ") ? ` ${line.slice(1)}` : line)),
          },
        ],
      },
      {
        id: "c3",
        at: minutes(5),
        file: join(code("atlas"), "src", "tiles.test.ts"),
        change: "create",
        turn: 1,
        hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 24, lines: new Array(24).fill("+") }],
      },
    ],
  };
  const codex: Ledger = {
    turns: [{ prompt: "Document the public tile functions", at: minutes(3) }],
    edits: [
      {
        id: "x1",
        at: minutes(2),
        file,
        change: "update",
        turn: 0,
        hunks: [
          {
            oldStart: 5,
            oldLines: 1,
            newStart: 5,
            newLines: 2,
            lines: [
              " ",
              "+/** A tile from memory, else the network. Old tiles leave first. */",
              " export async function tile(key: string): Promise<Uint8Array> {",
            ],
          },
        ],
      },
    ],
  };
  const view = createEditsView({
    getSession: () => tiles,
    getSessions: () => [tiles, { ...backoff, id: "019a7c", cwd: code("atlas") }],
    read: (session) => (session === tiles ? claude : codex),
    readText: () => text,
    ask: async () => "",
    onBack: () => {},
  });
  await capture(view, name, keys, expected, initial, rows + 4);
}

async function shootDashboard(): Promise<void> {
  const now = Date.now();
  const minutesAgo = (minutes: number) => now - minutes * 60_000;
  const ownerOf = (repository: string) =>
    ["nebula", "nebula-desktop", "fastbrowse", "parallax"].includes(repository) ? "agent-labs-dev" : "cjber";
  const pull = (
    repository: string,
    number: number,
    mode: "green" | "checks" | "failing" | "conflict" | "draft" | "done",
    title = `Pull request ${number}`,
  ): PullRequest => ({
    number,
    url: `https://github.com/${ownerOf(repository)}/${repository}/pull/${number}`,
    state: mode === "done" ? "MERGED" : "OPEN",
    draft: mode === "draft",
    additions: 84,
    deletions: 17,
    queued: false,
    checks: {
      passed: mode === "failing" ? 2 : 4,
      failed: mode === "failing" ? 1 : 0,
      running: mode === "checks" ? 2 : 0,
    },
    repository,
    title,
    createdAt: now - number * 9 * 60_000,
    mergeable: mode === "conflict" ? "CONFLICTING" : "MERGEABLE",
  });
  const row = (
    title: string,
    agent: string,
    activity: Session["activity"],
    project: string,
    options: { prs?: PullRequest[]; lastActiveAt?: number } = {},
  ): DashboardRow => ({
    title,
    agent,
    activity,
    project,
    lastActiveAt: options.lastActiveAt ?? minutesAgo(1),
    prs: options.prs ?? [],
  });
  const rows: DashboardRow[] = [
    row("Addon releases, quest XP, asset rules", "Claude", "working", "tweaks-forever", {
      lastActiveAt: minutesAgo(0),
    }),
    row("Quest XP on the XP bar", "OpenCode", "working", "tweaks-forever"),
    row("Pre-Legion asset age check", "OpenCode", "working", "forever-core"),
    row("Minimap button replaces micro button", "OpenCode", "working", "forever-core", {
      prs: [pull("forever-core", 388, "checks")],
    }),
    row("Hunter aspect WeakAura", "Claude", "waiting", "tweaks-forever", {
      prs: [pull("tweaks-forever", 412, "checks")],
      lastActiveAt: minutesAgo(4),
    }),
    row("Nameplate arrows, micro glyph", "OpenCode", "working", "adventure-guide-forever"),
    row("Journal filter, tier frame recolour", "OpenCode", "waiting", "field-guide-forever"),
    row("Fix the tray icon", "Claude", "working", "nebula", { lastActiveAt: minutesAgo(8) }),
    row("Land the share sheet", "Claude", "waiting", "nebula", {
      prs: [pull("nebula", 224, "green")],
      lastActiveAt: minutesAgo(12),
    }),
    row("Reduce the cold start", "Claude", "working", "nebula", {
      prs: [pull("nebula", 221, "green")],
      lastActiveAt: minutesAgo(16),
    }),
    row("Window chrome follows the system", "Codex", "waiting", "nebula-desktop", { lastActiveAt: minutesAgo(12) }),
    row("Offline queue for messages", "OpenCode", "working", "nebula-mobile"),
    row("Refresh the shared skill list", "Pi", "idle", "skills", { lastActiveAt: minutesAgo(74) }),
  ];

  // Thirty days of merged and closed pull requests across the fixture's repositories, the same every run.
  const names = [
    "tweaks-forever",
    "forever-core",
    "nebula",
    "adventure-guide-forever",
    "field-guide-forever",
    "kiln",
    "skills",
    "nebula-desktop",
    "skillup-forever",
    "legacy-forever",
    "fastbrowse",
    "keeper",
    "dotfiles",
    "parallax",
  ];
  const repoPrs: RepoPr[] = [];
  for (let day = 0; day < 30; day++)
    for (let index = 0; index < 6 + ((day * 7) % 11); index++) {
      const which = (day * 3 + index * 5) % names.length;
      const closedAt = now - day * 86_400_000 - index * 47 * 60_000;
      repoPrs.push({
        repository: `${ownerOf(names[which] ?? "")}/${names[which]}`,
        number: 900 - day * 20 - index,
        title:
          ["Quest XP on the XP bar", "Minimap button replaces micro button", "Reconnect after sleep", "Journal filter"][
            index % 4
          ] ?? "",
        openedAt: closedAt - (10 + ((index * 13) % 50)) * 60_000,
        closedAt,
        merged: index % 9 !== 8,
        additions: 40 + ((day * 37 + index * 91) % 900),
        deletions: 5 + ((day * 17 + index * 53) % 300),
      });
    }
  // Repositories with nothing merged for over a week sit as chips along the bottom.
  for (const [index, name] of ["oxide", "gantry", "shrike", "mayhem-fm"].entries()) {
    const closedAt = now - (9 + index * 5) * 86_400_000;
    repoPrs.push({
      repository: `cjber/${name}`,
      number: 40 + index,
      title: "Tidy the README",
      openedAt: closedAt - 3_600_000,
      closedAt,
      merged: true,
      additions: 12,
      deletions: 4,
    });
  }
  const repos: RepoActivity = { prs: repoPrs, missing: 0, days: 30 };
  const snapshot: DashboardSnapshot = {
    updatedAt: now,
    problem: "",
    checking: 0,
    rows,
    openPrs: [
      pull("nebula", 230, "conflict", "Reconnect after sleep"),
      pull("nebula", 224, "green", "Land the share sheet"),
      pull("nebula", 221, "green", "Reduce the cold start"),
      pull("kiln", 77, "failing", "Journal filter for the edits view"),
      pull("skillup-forever", 52, "failing", "Recipe tooltips show skill-up odds"),
      pull("nebula-desktop", 118, "green", "Window chrome follows the system"),
      pull("fastbrowse", 64, "green", "Keep downloads in the profile"),
      pull("tweaks-forever", 412, "checks", "Hunter aspect WeakAura"),
      pull("forever-core", 388, "checks", "Minimap button replaces micro button"),
      pull("skills", 31, "draft", "Refresh the shared skill list"),
    ],
  };

  // The page reads the browser's clock, so pin it to the fixture's.
  const page = readFileSync(join(import.meta.dir, "..", "src", "dashboard.html"), "utf8").replace(
    "<script>",
    `<script>Date.now = () => ${now};`,
  );
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/")
        return new Response(page, {
          headers: { "Cache-Control": "no-store", "Content-Type": "text/html; charset=utf-8" },
        });
      if (path === "/v1/repos") return Response.json(repos);
      if (path === "/v1/events") {
        const stream = new ReadableStream<string>({
          start(controller) {
            controller.enqueue(`data: ${JSON.stringify(snapshot)}\n\n`);
          },
        });
        return new Response(stream, { headers: { "Cache-Control": "no-store", "Content-Type": "text/event-stream" } });
      }
      return new Response("Not found\n", { status: 404 });
    },
  });
  try {
    const chrome = ["google-chrome-stable", "google-chrome", "chromium"].map((name) => Bun.which(name)).find(Boolean);
    if (!chrome) {
      console.log("skipped assets/dashboard.png: Chrome is not installed");
      return;
    }
    const output = join(out, "dashboard.png");
    const profile = join(scratch, "chrome");
    const debugPortPath = join(profile, "DevToolsActivePort");
    const stderr = Bun.file(join(scratch, "chrome.stderr"));
    const browser = Bun.spawn(
      [
        chrome,
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--hide-scrollbars",
        "--force-dark-mode",
        "--window-size=1440,760",
        "--remote-debugging-port=0",
        `--user-data-dir=${profile}`,
        `http://127.0.0.1:${server.port}/`,
      ],
      { stdout: "ignore", stderr },
    );
    try {
      let port = 0;
      for (let tries = 0; tries < 100 && !port; tries++) {
        if (browser.exitCode !== null || browser.signalCode !== null) break;
        try {
          port = Number(readFileSync(debugPortPath, "utf8").split("\n")[0]);
        } catch {
          // Chrome creates the port file once it is ready for debug connections.
        }
        if (!port) await Bun.sleep(50);
      }
      if (!port) {
        const exit = browser.signalCode ?? browser.exitCode;
        const reason = exit === null ? "startup timed out" : `process exited (${exit})`;
        const diagnostic = (await stderr.text()).trim();
        throw new Error(
          `Chrome did not open its debug port: ${reason} (TMPDIR: ${tmpdir()})${diagnostic ? `\n${diagnostic}` : ""}`,
        );
      }
      let target: { webSocketDebuggerUrl?: string } | undefined;
      for (let tries = 0; tries < 100 && !target; tries++) {
        const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
          type: string;
          url: string;
          webSocketDebuggerUrl?: string;
        }[];
        target = targets.find((entry) => entry.type === "page" && entry.url.startsWith("http://127.0.0.1"));
        if (!target) await Bun.sleep(50);
      }
      if (!target?.webSocketDebuggerUrl) throw new Error("Chrome opened no dashboard page");
      const socket = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("Chrome debug socket failed"));
      });
      const waiting = new Map<number, (message: { result?: Record<string, unknown> }) => void>();
      let next = 0;
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as { id?: number; result?: Record<string, unknown> };
        if (message.id !== undefined) waiting.get(message.id)?.(message);
        if (message.id !== undefined) waiting.delete(message.id);
      };
      const send = (method: string, params: object = {}) =>
        new Promise<{ result?: Record<string, unknown> }>((resolve) => {
          const id = ++next;
          waiting.set(id, resolve);
          socket.send(JSON.stringify({ id, method, params }));
        });
      // The first event stream frame draws the repository rows; wait for it before taking the picture.
      for (let tries = 0; ; tries++) {
        const evaluated = await send("Runtime.evaluate", {
          expression: "document.querySelectorAll('.lr').length",
          returnByValue: true,
        });
        const result = evaluated.result as { result?: { value?: number } } | undefined;
        if ((result?.result?.value ?? 0) > 0) break;
        if (tries === 99) throw new Error("Dashboard did not render any repository rows");
        await Bun.sleep(50);
      }
      await Bun.sleep(250);
      const shot = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
      const data = (shot.result as { data?: string } | undefined)?.data;
      if (!data) throw new Error("Chrome captured no dashboard image");
      await Bun.write(output, Buffer.from(data, "base64"));
      socket.close();
    } finally {
      browser.kill();
      await browser.exited;
    }
    console.log("assets/dashboard.png");
  } finally {
    server.stop(true);
  }
}

async function shootOrchestrator(): Promise<void> {
  const snap: OrchestratorSnapshot = {
    state: "ready",
    agent: "agy",
    identity: "agy:orch",
    pane: "agy-orch",
    busy: true,
    queued: 0,
    messages: [
      {
        id: "m1",
        kind: "agent",
        text: "3 things need you across 6 sessions:\n1. Fix retry backoff (Codex waiting on input).\n2. Review the retry fix (waiting on input).\n3. Summarise release notes (completed, ready to close).",
      },
      { id: "m2", kind: "you", text: "1 tell codex to use exponential backoff, close 3" },
      { id: "m3", kind: "tool", text: "Bash: kiln msg send codex:102 use exponential backoff" },
      { id: "m4", kind: "tool", text: "Bash: kiln close claude:106" },
      { id: "m5", kind: "you", text: "What still needs me?" },
    ],
  };
  const controller: OrchestratorController = {
    ensure: async () => {},
    sync: () => {},
    send: async () => {},
    snapshot: () => snap,
  };
  const view = createApp({
    initialSettings: defaults,
    initialView: "orchestrator",
    onQuit: () => {},
    loadQuota: async () => demoQuota.slice(0, 4),
    loadSessions: async () =>
      nestSessions(demo.map((row) => (row.pid === 103 ? { ...row, parentSessionPid: 101 } : row))),
    orchestrator: controller,
  });
  await capture(
    view,
    "orchestrator",
    [],
    ["needs you", "orchestrator · auto (Agy)", "working…", "What still needs me?"],
    "orchestrator · auto",
    34,
    117,
  );
}

try {
  await shoot("list", ["j"], ["Codex · fix/retry-backoff", "[cloud-dev] Cache map tiles"]);
  await shoot("unavailable", [], ["status unavailable from provider"]);
  await shoot("archive", ["j", "x"], ["archive Codex in ~/code/atlas? y to confirm"]);
  await shoot("new", ["n", "l", "l"], ["[Codex]", "h/l or j/k pick agent"]);
  await shoot("skills", ["p"], ["kiln skills · project"], "kiln skills");
  await shootOrchestrator();
  await shootEdits("edits", [], ["f follow newest edit"]);
  await shootEdits("edits-file", ["enter"], ["]/[ next change"]);
  await shootDashboard();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
