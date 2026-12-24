import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { refractor } from "refractor/core";
import jsx from "refractor/jsx";
import markdown from "refractor/markdown";
import tsx from "refractor/tsx";
import zig from "refractor/zig";
import { type Color, type Frame, inset, type Key, paint, split, text, truncate } from "tui";
import { blame, type Owned } from "./blame";
import {
  fileChange,
  fileHistory,
  type Ledger,
  lineCounts,
  splitLines,
  type Turn,
  turnSummaries,
  type Writer,
} from "./edits";
import { reachable } from "./messages";
import { type Agent, agentName, type Session, sessionDirectory, sessionIdentity } from "./sessions";
import { color, displayWidth, isTyped, shifted, tilde, typed } from "./tui";
import { checkout } from "./workdir";

export const agentColor: Record<Agent, Color> = {
  claude: color.peach,
  codex: color.teal,
  opencode: color.fgBright,
  pi: color.purple,
  muse: color.yellow,
  agy: color.peach,
  nebula: color.tealBright,
};

/** Line backgrounds: the turn being reviewed, lines written since the view opened, the cursor and a selection. */
const shade = { turn: "#1f2a1c", fresh: "#33452a", cursor: "#2c2c2c", selected: "#2b2b45" } as const;

// TSX registers JavaScript and TypeScript, and Markdown also uses the standalone JSX grammar.
for (const grammar of [jsx, tsx, markdown, zig]) refractor.register(grammar);

/** File types with syntax coloring; all other files show as plain text. */
const filetypes: Record<string, string> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".md": "markdown",
  ".zig": "zig",
};

const syntax: Record<string, Color> = {
  keyword: color.orange,
  string: color.green,
  "template-string": color.green,
  "attr-value": color.green,
  char: color.green,
  comment: color.comment,
  number: color.yellow,
  boolean: color.yellow,
  constant: color.yellow,
  function: color.peach,
  "class-name": color.teal,
  builtin: color.teal,
  property: color.fgBright,
  operator: color.fgDim,
  punctuation: color.fgDim,
  title: color.orange,
};

type CodeSpan = { value: string; fg: Color };

function codeSpans(file: string, lines: string[]): CodeSpan[][] {
  const language = filetypes[extname(file)];
  if (!language) return lines.map((value) => [{ value, fg: color.fg }]);

  const rows: CodeSpan[][] = [[]];
  let row = rows[0];
  const tree = refractor.highlight(lines.join("\n"), language);
  function collect(nodes: typeof tree.children, fg: Color) {
    for (const node of nodes) {
      if (node.type === "text") {
        for (const [index, value] of node.value.split("\n").entries()) {
          if (index) {
            row = [];
            rows.push(row);
          }
          if (value) row.push({ value, fg });
        }
      } else if (node.type === "element") {
        const classes = node.properties.className;
        const tokenColor = Array.isArray(classes)
          ? classes.map((name) => syntax[String(name)]).find(Boolean)
          : undefined;
        collect(node.children, tokenColor ?? fg);
      }
    }
  }
  collect(tree.children, color.fg);
  return rows;
}

export type EditsViewProps = {
  /** The session whose edits are reviewed, as the list now has it. */
  getSession: () => Session;
  /** Every listed session, so lines another agent wrote are credited to it. */
  getSessions: () => readonly Session[];
  redraw?: () => void;
  read: (session: Session) => Ledger;
  /** Put a question in front of a session; resolves to what to tell the person. */
  ask: (to: Session, body: string) => Promise<string>;
  onBack: () => void;
  /** Open straight into following the session's newest edit. */
  follow?: boolean;
  readText?: (path: string) => string | undefined;
};

type Row = { kind: "turn"; turn: number } | { kind: "file"; turn: number; file: string };

type FileState = {
  file: string;
  turn: number;
  cursor: number;
  anchor?: number;
  top: number;
  source?: string;
  lines: string[];
  spans: CodeSpan[][];
  history: ReturnType<typeof fileHistory>;
  owners: (Owned<Writer> | undefined)[];
};

const readDisk = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const ago = (time: number | undefined, now: number) => {
  if (!time) return "";
  const seconds = Math.max(0, Math.floor((now - time) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
};

const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

/** The file's path inside its checkout, else with `~`. */
function shortPath(file: string): string {
  const root = checkout(file);
  return root ? file.slice(root.length + 1) : tilde(file);
}

/**
 * The sessions whose edits can reach a file: the reviewed one, any working in the file's checkout, and any whose
 * directory holds it. Reading only these keeps opening a file from reading every transcript kiln lists.
 */
function candidates(sessions: readonly Session[], session: Session, file: string): Session[] {
  const root = checkout(file);
  const holds = (directory: string) =>
    file.startsWith(`${directory}/`) || (root !== undefined && checkout(directory) === root);
  const near = sessions.filter(
    (other) => other.id && other.place.kind !== "cloud" && (holds(sessionDirectory(other)) || holds(other.cwd)),
  );
  return near.some((other) => sessionIdentity(other) === sessionIdentity(session)) ? near : [session, ...near];
}

export function createEditsView({
  getSession,
  getSessions,
  read,
  ask,
  onBack,
  follow = false,
  readText = readDisk,
  redraw = () => {},
}: EditsViewProps) {
  const opened = Date.now();
  let now = opened;
  let session: Session;
  let ledger: Ledger;
  let turns: ReturnType<typeof turnSummaries>;
  let rows: Row[] = [];
  let selected = 0;
  let open: FileState | undefined;
  let following = follow;
  let followed: string | undefined;
  let question: string | undefined;
  let notice = "";
  let bodyHeight = 0;

  function reveal(state: FileState) {
    if (state.cursor < state.top + 1) state.top = state.cursor - 1;
    else if (state.cursor > state.top + bodyHeight - 2) state.top = state.cursor - bodyHeight + 2;
    const lastTop = Math.max(0, state.lines.length - bodyHeight);
    state.top = Math.max(0, Math.min(lastTop, state.cursor, state.top));
  }

  function readFile(state: FileState) {
    const source = readText(state.file);
    if (source !== state.source) {
      state.source = source;
      state.lines = source === undefined ? [] : splitLines(source);
      state.spans = codeSpans(state.file, state.lines);
    }
    state.history = fileHistory(candidates(getSessions(), session, state.file), read, state.file);
    state.owners = blame(state.lines, state.history);
    state.cursor = Math.max(0, Math.min(state.cursor, state.lines.length - 1));
    state.top = Math.min(state.top, Math.max(0, state.lines.length - bodyHeight));
  }

  function openFile(file: string, turn: number) {
    const state: FileState = { file, turn, cursor: 0, top: 0, lines: [], spans: [], history: [], owners: [] };
    readFile(state);
    const newest = ledger.edits.at(-1);
    const target = state.owners.findIndex((owned) => owned && owned.edit.id === newest?.id);
    const first = target !== -1 ? target : state.owners.findIndex((owned) => owned?.owner.turn === ledger.turns[turn]);
    state.cursor = Math.max(0, first);
    if (bodyHeight) reveal(state);
    open = state;
  }

  function followNewest() {
    const newest = ledger.edits.at(-1);
    if (!following || !newest || followed === newest.id) return false;
    followed = newest.id;
    openFile(newest.file, newest.turn);
    return true;
  }

  function refresh() {
    now = Date.now();
    session = getSession();
    ledger = read(session);
    turns = turnSummaries(ledger);
    rows = turns.flatMap((turn): Row[] => [
      { kind: "turn", turn: turn.turn },
      ...turn.files.map(({ file }) => ({ kind: "file" as const, turn: turn.turn, file })),
    ]);
    selected = Math.max(0, Math.min(selected, rows.length - 1));
    if (!followNewest() && open) readFile(open);
    redraw();
  }

  function moveFile(state: FileState, delta: number) {
    const files = turns.find((turn) => turn.turn === state.turn)?.files;
    if (!files?.length) return;
    const index = files.findIndex((entry) => entry.file === state.file);
    const next = files[(index + delta + files.length) % files.length];
    if (next) openFile(next.file, state.turn);
  }

  function report(value: string) {
    notice = value;
    redraw();
  }

  /** The wheel scrolls an open file; every other pointer event is ignored. */
  function scroll(key: Key): boolean {
    const mouse = key.mouse;
    const state = open;
    if (!state || !mouse || mouse.y < 1 || mouse.y > bodyHeight) return false;
    if (mouse.action !== "scroll-up" && mouse.action !== "scroll-down") return false;
    const delta = mouse.action === "scroll-up" ? -3 : 3;
    state.top = Math.max(0, Math.min(state.lines.length - bodyHeight, state.top + delta));
    return true;
  }

  function keys(key: Key): boolean {
    if (key.name === "mouse") return scroll(key);
    if (!isTyped(key)) return false;
    if (key.ctrl && key.base === "c") {
      onBack();
      return true;
    }
    const cleared = notice !== "";
    notice = "";
    const state = open;
    if (question !== undefined) {
      if (key.name === "escape") question = undefined;
      else if (key.name === "backspace") question = question.slice(0, -1);
      else if (key.name === "enter") {
        const draft = question.trim();
        question = undefined;
        if (state && draft) {
          const [low, high] = selectedLines(state);
          const to = recipient(state.owners.slice(low, high + 1), session);
          const excerpt = state.lines.slice(low, high + 1).join("\n");
          const range = low === high ? `line ${low + 1}` : `lines ${low + 1}-${high + 1}`;
          const body = `About ${state.file} ${range}, which you wrote:\n\n\`\`\`\n${excerpt}\n\`\`\`\n\n${draft}`;
          state.anchor = undefined;
          void ask(to, body).then(report, (error) => report(error instanceof Error ? error.message : String(error)));
        }
      } else {
        const value = typed(key);
        if (value) question += value;
      }
      return true;
    }

    const name = key.base;
    if (!state) {
      const row = rows[selected];
      if (name === "q" || name === "escape" || name === "left") onBack();
      else if (name === "j" || name === "down") selected = Math.max(0, Math.min(rows.length - 1, selected + 1));
      else if (name === "k" || name === "up") selected = Math.max(0, selected - 1);
      else if (name === "g") selected = shifted(key) ? Math.max(0, rows.length - 1) : 0;
      else if (name === "f") {
        following = true;
        followed = undefined;
        followNewest();
      } else if ((name === "enter" || name === "right" || name === "l") && row) {
        const target = row.kind === "file" ? row.file : turns.find((turn) => turn.turn === row.turn)?.files[0]?.file;
        if (target) openFile(target, row.turn);
      } else return cleared;
      return true;
    }

    const last = Math.max(0, state.lines.length - 1);
    const go = (line: number) => {
      // Moving by hand stops following so a new edit can't move the cursor away.
      following = false;
      state.cursor = Math.max(0, Math.min(last, line));
      reveal(state);
    };
    const current = state.cursor;
    if (name === "q" || name === "escape" || name === "h" || name === "left") {
      if (state.anchor !== undefined && name === "escape") state.anchor = undefined;
      else {
        following = false;
        open = undefined;
      }
    } else if (name === "j" || name === "down") go(current + 1);
    else if (name === "k" || name === "up") go(current - 1);
    else if (key.ctrl && name === "d") go(current + Math.floor(bodyHeight / 2));
    else if (key.ctrl && name === "u") go(current - Math.floor(bodyHeight / 2));
    else if (name === "g") go(shifted(key) ? last : 0);
    else if (name === "]" || name === "[") {
      const starts = state.owners.flatMap((owned, index) =>
        owned && state.owners[index - 1]?.edit !== owned.edit ? [index] : [],
      );
      const target =
        name === "]" ? starts.find((first) => first > current) : starts.findLast((first) => first < current);
      if (target === undefined)
        notice = name === "]" ? "no later change in this file" : "no earlier change in this file";
      else go(target);
    } else if (name === "n") moveFile(state, shifted(key) ? -1 : 1);
    else if (name === "v") state.anchor = state.anchor === undefined ? current : undefined;
    else if (name === "f") {
      following = !following;
      followed = undefined;
      followNewest();
    } else if (name === "a") question = "";
    else return cleared;
    return true;
  }

  function view(frame: Frame) {
    paint(frame, frame.rect, { bg: color.bg });
    const area = inset(frame.rect, [0, 1]);
    const width = area.columns;
    const height = Math.max(1, area.rows - 3);
    if (height !== bodyHeight) {
      bodyHeight = height;
      if (open) reveal(open);
    }
    if (!open) {
      const [header, body, footer] = split(area, "rows", [1, -1, 1]);
      const start = Math.max(0, Math.min(selected - Math.floor(bodyHeight / 2), rows.length - bodyHeight));
      let x = text(frame, header.x, header.y, "kiln edits", { fg: color.fgBright, bold: true }, header);
      x = text(frame, x, header.y, ` ${agentName(session.agent)}`, { fg: agentColor[session.agent] }, header);
      text(
        frame,
        x,
        header.y,
        truncate(` ${tilde(sessionDirectory(session))}`, Math.max(1, width - 18)),
        { fg: color.comment },
        header,
      );
      if (!rows.length)
        text(frame, body.x, body.y, "no edits yet · f waits for the first one", { fg: color.comment }, body);
      rows.slice(start, start + bodyHeight).forEach((row, offset) => {
        const turn = turns.find((entry) => entry.turn === row.turn);
        if (!turn) return;
        const active = start + offset === selected;
        const bg = active ? color.bg2 : color.bg;
        const y = body.y + offset;
        if (active) paint(frame, { x: body.x, y, rows: 1, columns: width }, { bg });
        text(frame, body.x, y, active ? "›" : " ", { fg: color.peach, bg }, body);
        if (row.kind === "turn") {
          const counts = `${turn.files.length} ${turn.files.length === 1 ? "file" : "files"} ${lineCounts(turn)}`;
          const room = Math.max(1, width - 7 - displayWidth(counts));
          text(frame, body.x + 2, y, ago(turn.at, now).padStart(3), { fg: color.comment, bg }, body);
          text(
            frame,
            body.x + 6,
            y,
            truncate(firstLine(turn.prompt) || "before the first prompt", room),
            { fg: color.fgBright, bg },
            body,
          );
          text(frame, body.x + 7 + room, y, counts, { fg: color.comment, bg }, body);
        } else {
          const entry = turn.files.find((item) => item.file === row.file);
          const counts = entry ? fileChange(entry) + lineCounts(entry) : "";
          const room = Math.max(1, width - 9 - displayWidth(counts));
          text(frame, body.x + 8, y, truncate(shortPath(row.file), room), { fg: color.fg, bg }, body);
          text(frame, body.x + 9 + room, y, counts, { fg: color.green, bg }, body);
        }
      });
      text(
        frame,
        footer.x,
        footer.y,
        truncate(notice || "j/k move · enter open · f follow newest edit · q back", width),
        { fg: notice ? color.peach : color.comment },
        footer,
      );
      return;
    }

    const state = open;
    const [header, body, attribution, footer] = split(area, "rows", [1, -1, 1, 1]);
    const writers = new Set(state.history.map(({ owner }) => sessionIdentity(owner.session)));
    writers.delete(sessionIdentity(session));
    let x = text(
      frame,
      header.x,
      header.y,
      truncate(shortPath(state.file), Math.max(1, width - 28)),
      { fg: color.fgBright, bold: true },
      header,
    );
    if (following) x = text(frame, x, header.y, " · following", { fg: color.green }, header);
    if (writers.size)
      text(
        frame,
        x,
        header.y,
        ` · also ${[...writers].map((name) => name.slice(0, 14)).join(", ")}`,
        { fg: color.yellow },
        header,
      );

    const gutterWidth = Math.max(4, String(state.lines.length).length + 1);
    const codeX = body.x + gutterWidth + 1;
    const [low, high] = state.anchor === undefined ? [-1, -1] : selectedLines(state);
    for (let offset = 0; offset < body.rows && state.top + offset < state.lines.length; offset++) {
      const index = state.top + offset;
      const y = body.y + offset;
      const owned = state.owners[index];
      const bg =
        index >= low && index <= high
          ? shade.selected
          : index === state.cursor
            ? shade.cursor
            : owned?.edit.at !== undefined && owned.edit.at > opened
              ? shade.fresh
              : inTurn(owned, session, ledger.turns[state.turn])
                ? shade.turn
                : color.bg;
      if (codeX < body.x + width) paint(frame, { x: codeX, y, columns: width - gutterWidth - 1, rows: 1 }, { bg });
      if (owned) text(frame, body.x, y, "▌", { fg: agentColor[owned.owner.session.agent] }, body);
      text(frame, body.x + 1, y, String(index + 1).padStart(gutterWidth - 1), { fg: color.comment }, body);
      let column = codeX;
      for (const { value, fg } of state.spans[index] ?? []) {
        for (const [part, chunk] of value.split("\t").entries()) {
          if (part) column = text(frame, column, y, " ".repeat(4 - ((column - codeX) % 4)), { fg, bg }, body);
          column = text(frame, column, y, chunk, { fg, bg }, body);
        }
      }
    }

    const owned = state.owners[state.cursor];
    const byline = owned
      ? `${sessionIdentity(owned.owner.session).slice(0, 18)} · ${ago(owned.edit.at, now)} · ${firstLine(owned.owner.turn?.prompt ?? "before the first prompt")}`
      : state.lines.length
        ? `line ${state.cursor + 1} · no recorded edit wrote it as it is now`
        : state.source === undefined
          ? "this file is not on disk"
          : "empty file";
    text(
      frame,
      attribution.x,
      attribution.y,
      truncate(byline, width),
      { fg: owned ? agentColor[owned.owner.session.agent] : color.comment },
      attribution,
    );
    if (question !== undefined) {
      let column = text(
        frame,
        footer.x,
        footer.y,
        `ask ${recipientName(state, session)}: `,
        { fg: color.peach },
        footer,
      );
      column = text(frame, column, footer.y, question, { fg: color.fgBright }, footer);
      text(frame, column, footer.y, "▏", { fg: color.peach }, footer);
    } else {
      const guidance = `${state.anchor !== undefined ? "selecting · " : ""}j/k move · ]/[ next change · n file · v select · a ask the writer · f ${following ? "stop following" : "follow"} · q back`;
      text(
        frame,
        footer.x,
        footer.y,
        truncate(notice || guidance, width),
        { fg: notice ? color.peach : color.comment },
        footer,
      );
    }
  }

  refresh();
  return { view, keys, refresh };
}

function selectedLines(state: FileState): [number, number] {
  const { anchor, cursor } = state;
  return anchor === undefined ? [cursor, cursor] : [Math.min(anchor, cursor), Math.max(anchor, cursor)];
}

/** Whether the reviewed session wrote this line while answering `turn`. */
function inTurn(owned: Owned<Writer> | undefined, session: Session, turn: Turn | undefined): boolean {
  return (
    owned !== undefined &&
    turn !== undefined &&
    sessionIdentity(owned.owner.session) === sessionIdentity(session) &&
    owned.owner.turn === turn
  );
}

/** Who a question about these lines goes to: their one writer, else the reviewed session. */
function recipient(owners: readonly (Owned<Writer> | undefined)[], session: Session): Session {
  const writers = new Map(
    owners.flatMap((owned) => (owned ? [[sessionIdentity(owned.owner.session), owned.owner.session]] : [])),
  );
  const [only] = writers.values();
  return writers.size === 1 && only ? only : session;
}

function recipientName(state: FileState, session: Session): string {
  const [low, high] = selectedLines(state);
  const to = recipient(state.owners.slice(low, high + 1), session);
  return `${sessionIdentity(to).slice(0, 18)}${reachable(to) ? "" : " (not running)"}`;
}
