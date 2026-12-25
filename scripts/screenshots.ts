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

import { mkdtempSync, rmSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { type AppOptions, type Color, createTestApp } from "tui";
import { createApp } from "../src/app";
import type { Ledger } from "../src/edits";
import { createEditsView } from "../src/edits-view";
import { coordinatorTitle, sendToProject } from "../src/projects";
import { createProjectsView } from "../src/projects-view";
import type { QuotaAccount } from "../src/quota";
import { runSchedule, startScheduler } from "../src/schedules";
import { nestSessions, type Session } from "../src/sessions";
import { defaults, parseSettings } from "../src/settings";
import type { Skill } from "../src/skills";
import { createSkillsView } from "../src/skills-view";
import { color } from "../src/tui";

// The pc column shows this computer's name, so draw under a fixed one in a private UTS namespace.
if (hostname() !== "laptop") {
  const command = 'hostname laptop && exec "$@"';
  const drawn = Bun.spawnSync(
    ["unshare", "-r", "--uts", "sh", "-c", command, "sh", process.execPath, ...Bun.argv.slice(1)],
    {
      stdio: ["inherit", "inherit", "inherit"],
    },
  );
  process.exit(drawn.exitCode);
}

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

/** One run in the cloud and one on another computer, in the same Nebula Channel. */
const demoRuns: Session[] = [
  {
    agent: "nebula",
    cwd: "",
    lastActiveAt: minutes(3),
    startedAt: minutes(12),
    activity: "working",
    place: {
      kind: "cloud",
      id: "turn_demo",
      title: "Check the nightly build",
      nebula: { computer: "cloud", group: "#releases", doing: "Nebula · Reading the build log" },
    },
  },
  {
    agent: "claude",
    cwd: "",
    lastActiveAt: minutes(4),
    startedAt: minutes(9),
    activity: "waiting",
    place: {
      kind: "cloud",
      id: "rpc_demo",
      title: "Bump the pinned toolchain",
      nebula: {
        deviceRunId: "rpc_demo",
        computer: "work-pc",
        group: "#releases",
        doing: "Builder · Waiting for approval",
      },
    },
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
) {
  const setup = createTestApp({ view: app.view, keys: app.keys, columns: cols, rows });
  const path = join(scratch, `${name}.svg`);
  try {
    app.start?.(() => setup.frame.redraw());
    await reach(setup, name, [], [initial]);
    await reach(setup, name, keys, expected);
    await Bun.write(path, svg(setup, rows, cols));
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
          initialSettings: {
            ...defaults,
            remotes: [
              { name: "cloud-dev", device: "dev", paths: [], remoteRoot: "", transport: ["false"], balance: true },
            ],
          },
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
                    : name === "nebula"
                      ? [...demo, ...demoRuns]
                      : demo,
            ),
        });
  await capture(view, name, keys, expected, initial, rows);
}

/** The projects view: one project with its coordinator and threads, and schedules that ran, were skipped and wait. */
async function shootProjects(): Promise<void> {
  process.env.XDG_STATE_HOME = join(homedir(), ".local", "state");
  const settings = parseSettings(`
[[projects]]
name = "atlas"
dir = "~/code/atlas"
goal = "Keep the map fast and its error rate under 1%"
[[projects]]
name = "blog"
dir = "~/code/blog"
goal = "One post a week"
[[schedules]]
name = "slow-tiles"
at = "0 7 * * 1-5"
project = "atlas"
prompt = "Read last night's tile timings and fix the slowest."
[[schedules]]
name = "flaky-tests"
at = "30 2 * * *"
dir = "~/code/atlas"
prompt = "Find and fix the root cause of each flaky test in CI."
[[schedules]]
name = "links"
at = "0 9 * * mon"
dir = "~/code/blog"
prompt = "Fix every dead link."
`);
  const [atlas] = settings.projects;
  if (!atlas) throw new Error("projects: no demo project");
  const none = async () => [];
  await sendToProject(atlas, "", undefined, { sessions: none, spawn: async () => "claude:7d1e40" });
  const frozen = Date.now;
  const ran = [
    { hours: 6, detail: undefined },
    { hours: 5, detail: "no flaky tests" },
  ];
  for (const [index, { hours, detail }] of ran.entries()) {
    const schedule = settings.schedules[index];
    if (!schedule) throw new Error("projects: no demo schedule");
    Date.now = () => frozen() - hours * 3_600_000;
    await runSchedule(
      detail
        ? {
            ...schedule,
            check: ["sh", "-c", `echo ${detail}; exit 3`],
            work: { kind: "command", command: ["true"], dir: "/" },
          }
        : schedule,
      settings,
      {
        sessions: none,
        send: async () => ({ coordinator: "claude:7d1e40", started: false, delivered: true }),
      },
    );
  }
  Date.now = frozen;
  const scheduler = startScheduler({ settings: () => ({ ...settings, schedules: [] }) });
  scheduler.stop();
  const thread = (id: string, title: string, agent: Session["agent"], activity: Session["activity"]): Session => ({
    id,
    title,
    agent,
    cwd: code("atlas"),
    startedAt: minutes(30),
    activity,
    spawnParent: "claude:7d1e40",
    place: kiln(id),
  });
  const sessions: Session[] = [
    { ...thread("7d1e40", coordinatorTitle(atlas), "claude", "working"), spawnParent: undefined },
    thread("91ac02", "Cache map tiles", "claude", "working"),
    thread("019a7c", "Fix retry backoff", "codex", "waiting"),
    thread("5be310", "Index search by area", "codex", "idle"),
  ];
  const view = createProjectsView({
    getSessions: () => sessions,
    getSettings: () => settings,
    reloadSettings: async () => {},
    editSettings: async () => {},
    open: async () => {},
    close: async () => {},
    message: () => "",
    refreshSessions: async () => {},
    onNotice: () => {},
    onBack: () => {},
    redraw: () => {},
  });
  await capture(
    { view: (frame) => view.view(frame, "", ""), keys: view.keys },
    "projects",
    [],
    ["● needs input", "skipped: no flaky tests", "a give work"],
    "kiln projects",
    rows,
  );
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

try {
  await shoot("list", ["j"], ["Codex · fix/retry-backoff", "cloud-dev", "Cache map tiles"]);
  await shoot("nebula", ["j"], ["#releases", "work-pc", "Builder · Waiting for approval"], "kiln 10 tasks");
  await shoot("unavailable", [], ["status unavailable from provider"]);
  await shoot("archive", ["j", "x"], ["archive Codex in ~/code/atlas? y to confirm"]);
  await shoot("new", ["n", "l", "l", "tab", "tab"], ["[Codex]", "on ‹cloud-dev›"]);
  await shoot("skills", ["p"], ["kiln skills · project"], "kiln skills");
  await shootProjects();
  await shootEdits("edits", [], ["f follow newest edit"]);
  await shootEdits("edits-file", ["enter"], ["]/[ next change"]);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
