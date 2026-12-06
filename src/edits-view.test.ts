import { expect, test } from "bun:test";
import { createTestApp } from "tui";
import type { Ledger } from "./edits";
import { createEditsView } from "./edits-view";
import type { Session } from "./sessions";
import { color } from "./tui";

const file = "/nowhere/repo/a.ts";
const claude: Session = {
  agent: "claude",
  id: "c1",
  cwd: "/nowhere/repo",
  startedAt: 0,
  place: { kind: "kiln", name: "c" },
  title: "Tidy",
};
const codex: Session = {
  agent: "codex",
  id: "x1",
  cwd: "/nowhere/repo",
  startedAt: 0,
  place: { kind: "kiln", name: "x" },
};

function render(ledgers: Map<Session, Ledger>, text: () => string, follow = false) {
  const asked: { to: string; body: string }[] = [];
  let redraw = () => {};
  const view = createEditsView({
    getSession: () => claude,
    getSessions: () => [claude, codex],
    read: (session) => ledgers.get(session) as Ledger,
    readText: text,
    follow,
    ask: async (to, body) => {
      asked.push({ to: to.id ?? "", body });
      return "asked";
    },
    onBack: () => {},
    redraw: () => redraw(),
  });
  const setup = createTestApp({ ...view, columns: 80, rows: 12 });
  redraw = setup.frame.redraw;
  return { setup, asked, refresh: view.refresh };
}

test("opens a turn's file at its first change, names the writer and asks it about selected lines", async () => {
  const ledgers = new Map<Session, Ledger>([
    [
      claude,
      {
        turns: [{ prompt: "rename b", at: Date.now() - 60_000 }],
        edits: [
          {
            id: "e1",
            at: Date.now() - 60_000,
            file,
            change: "update",
            turn: 0,
            hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [" a", "-b", "+B", " c"] }],
          },
        ],
      },
    ],
    [
      codex,
      {
        turns: [{ prompt: "add d" }],
        edits: [
          {
            id: "x",
            at: Date.now() - 30_000,
            file,
            change: "update",
            turn: 0,
            hunks: [{ oldStart: 3, oldLines: 1, newStart: 3, newLines: 2, lines: [" c", "+d"] }],
          },
        ],
      },
    ],
  ]);
  const { setup, asked } = render(ledgers, () => "a\nB\nc\nd\n");
  const screen = () => setup.screen().join("\n");
  expect(screen()).toContain("rename b");
  expect(screen()).toContain("1 file +1 -1");
  setup.press("enter");
  expect(screen()).toContain("claude:c1 · 1m · rename b");
  expect(screen()).toContain("also codex:x1");

  // The next change is Codex's line; asking about it goes to Codex.
  setup.press("]");
  expect(screen()).toContain("codex:x1 · 30s · add d");
  setup.press("a");
  setup.type("why?");
  setup.press("enter");
  await Promise.resolve();
  expect(screen()).toContain("asked");
  expect(asked).toEqual([{ to: "x1", body: `About ${file} line 4, which you wrote:\n\n\`\`\`\nd\n\`\`\`\n\nwhy?` }]);
});

test("follow opens the newest edit as it is made", () => {
  const ledger: Ledger = { turns: [{ prompt: "go" }], edits: [] };
  let text = "one\n";
  const { setup, refresh } = render(
    new Map([
      [claude, ledger],
      [codex, { turns: [], edits: [] }],
    ]),
    () => text,
    true,
  );
  expect(setup.screen().join("\n")).toContain("no edits yet");
  ledger.edits.push({
    id: "n",
    at: Date.now(),
    file,
    change: "update",
    turn: 0,
    hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [" one", "+const two = 2;"] }],
  });
  text = "one\nconst two = 2;\n";
  refresh();
  const screen = setup.screen().join("\n");
  expect(screen).toContain("following");
  expect(screen).toContain("const two = 2;");
  const keyword = setup.find("const two");
  expect(keyword && setup.cell(keyword.x, keyword.y).fg).toBe(color.orange);
});
