import { type Color, type Frame, inset, type Key, paint, text, truncate, wrap } from "tui";
import type { PullRequest } from "./dashboard";
import { agentColor } from "./edits-view";
import type { OrchestratorController, OrchestratorMessage } from "./orchestrator";
import {
  type ActiveTone,
  type BlockerTone,
  classifySessions,
  type OrchestratorBlocker,
  type OrchestratorRow,
  statusRows,
} from "./orchestrator-status";
import { type QuotaAccount, quotaFooter } from "./quota";
import { agentName, type Session } from "./sessions";
import { color, displayWidth, isTyped, typed } from "./tui";

export type OrchestratorViewProps = {
  orchestrator: OrchestratorController;
  getSessions: () => readonly Session[];
  getPulls: () => ReadonlyMap<string, PullRequest[]>;
  getQuota: () => readonly QuotaAccount[];
  getNow: () => number;
  getProblem: () => string;
  standalone?: boolean;
  onBack: () => void;
  onAttach: (session: Session) => void;
  onAttachPane: (pane: string) => void;
  onRefresh: () => void;
  redraw: () => void;
};

type Panel = "status" | "orchestrator";

const blockerToneColor: Record<BlockerTone, Color> = {
  attention: color.yellow,
  danger: color.red,
  ready: color.green,
  done: color.tealBright,
};

const activeToneColor: Record<ActiveTone, Color> = {
  active: color.green,
  ready: color.tealBright,
  attention: color.yellow,
  muted: color.comment,
};

const dividerColor = "#28262b" as Color;
const inputBg = "#1a191d" as Color;

function age(time: number | undefined, now: number): string {
  if (!time) return "—";
  const seconds = Math.max(0, Math.floor((now - time) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function ageColor(time: number | undefined, now: number): Color {
  if (!time) return color.comment;
  const seconds = (now - time) / 1_000;
  if (seconds < 60) return color.green;
  if (seconds < 600) return color.teal;
  if (seconds < 3600) return color.fgDim;
  return color.comment;
}

function fitEnd(value: string, width: number): string {
  if (width <= 0) return "";
  return truncate(value, width);
}

function padRight(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - displayWidth(value)));
}

function padLeft(value: string, width: number): string {
  return " ".repeat(Math.max(0, width - displayWidth(value))) + value;
}

function dropLastGrapheme(value: string): string {
  const parts = Array.from(new Intl.Segmenter().segment(value), (part) => part.segment);
  parts.pop();
  return parts.join("");
}

type StyledSegment = { text: string; fg: Color; bold?: boolean };

function buildChatLines(messages: readonly OrchestratorMessage[], width: number): StyledSegment[][] {
  const lines: StyledSegment[][] = [];
  const textWidth = Math.max(12, width);
  for (const message of messages) {
    if (message.kind === "you") {
      if (lines.length) lines.push([]);
      const bodyWidth = Math.max(8, textWidth - 5);
      const wrapped = wrap(message.text, bodyWidth);
      for (const [index, part] of (wrapped.length ? wrapped : [""]).entries()) {
        lines.push([
          { text: index === 0 ? "you  " : "     ", fg: color.peach, bold: index === 0 },
          { text: part, fg: message.pending ? color.fgDim : color.fgBright, bold: !message.pending },
        ]);
      }
    } else if (message.kind === "tool") {
      const bodyWidth = Math.max(8, textWidth - 5);
      const firstLine = message.text.split("\n")[0] ?? message.text;
      lines.push([
        { text: "  -> ", fg: color.green },
        { text: fitEnd(firstLine, bodyWidth), fg: color.fgDim },
      ]);
    } else if (message.kind === "notice") {
      const bodyWidth = Math.max(8, textWidth - 4);
      for (const part of wrap(message.text, bodyWidth)) {
        lines.push([
          { text: "  · ", fg: color.tealBright },
          { text: part, fg: color.fgDim },
        ]);
      }
    } else {
      if (lines.length) lines.push([]);
      for (const paragraph of message.text.split("\n")) {
        if (!paragraph.trim()) {
          lines.push([]);
          continue;
        }
        for (const part of wrap(paragraph, textWidth)) {
          lines.push([{ text: part, fg: color.fg }]);
        }
      }
    }
  }
  return lines;
}

export function createOrchestratorView(props: OrchestratorViewProps) {
  let panel: Panel = "orchestrator";
  let typing = true;
  let selectedKey: string | undefined;
  let selectedIndex = 0;
  let sideBySide = false;
  let input = "";
  let frozenBlockers: readonly OrchestratorBlocker[] | undefined;
  let chatScrollFromBottom = 0;
  let notice = "";

  function currentStatus() {
    const snap = props.orchestrator.snapshot();
    return classifySessions(props.getSessions(), props.getPulls(), {
      excludeIdentity: snap.identity,
      excludePane: snap.pane,
    });
  }

  function resolveRows(rows: readonly OrchestratorRow[]): { index: number; current?: OrchestratorRow } {
    if (!rows.length) {
      selectedIndex = 0;
      selectedKey = undefined;
      return { index: 0, current: undefined };
    }
    const found = selectedKey ? rows.findIndex((row) => row.item.identity === selectedKey) : -1;
    const index = found >= 0 ? found : Math.max(0, Math.min(rows.length - 1, selectedIndex));
    const current = rows[index];
    selectedIndex = index;
    selectedKey = current?.item.identity;
    return { index, current };
  }

  function ensureDraftFreeze(status: ReturnType<typeof currentStatus>) {
    if (!frozenBlockers && input.length > 0) frozenBlockers = status.needsYou;
    if (input.length === 0) frozenBlockers = undefined;
  }

  function submitDraft() {
    const textToSend = input.trim();
    if (!textToSend) return;
    const status = currentStatus();
    const blockers = frozenBlockers ?? status.needsYou;
    input = "";
    frozenBlockers = undefined;
    chatScrollFromBottom = 0;
    void props.orchestrator
      .send(textToSend, blockers, props.getSessions())
      .then(() => props.redraw())
      .catch((err: unknown) => {
        notice = err instanceof Error ? err.message : String(err);
        props.redraw();
      });
  }

  function keys(key: Key): boolean {
    if (!isTyped(key)) return false;
    const name = key.base;
    if (key.ctrl && name === "c") {
      props.onBack();
      return true;
    }

    const status = currentStatus();
    const rows = statusRows(status);
    const { index, current } = resolveRows(rows);

    if (key.name === "paste") {
      if (panel !== "orchestrator" || !typing) return false;
      input += key.text.replaceAll("\r", " ").replaceAll("\n", " ");
      ensureDraftFreeze(status);
      return true;
    }

    notice = "";

    if (panel === "orchestrator" && typing) {
      if (name === "escape") {
        typing = false;
      } else if (name === "tab") {
        typing = false;
        panel = "status";
      } else if (name === "enter") {
        submitDraft();
      } else if (name === "backspace") {
        input = dropLastGrapheme(input);
        ensureDraftFreeze(status);
      } else if (key.ctrl && name === "u") {
        input = "";
        frozenBlockers = undefined;
      } else {
        const value = typed(key);
        if (value) {
          input += value;
          ensureDraftFreeze(status);
        }
      }
      return true;
    }

    // Navigation mode (vim-style h/l panels, j/k move/scroll)
    if (key.ctrl || key.alt) {
      if (key.ctrl && name === "d" && panel === "orchestrator")
        chatScrollFromBottom = Math.max(0, chatScrollFromBottom - 10);
      if (key.ctrl && name === "u" && panel === "orchestrator") chatScrollFromBottom += 10;
      return true;
    }

    switch (name) {
      case "q":
      case "escape":
        props.onBack();
        break;
      case "h":
      case "left":
        panel = "status";
        typing = false;
        break;
      case "l":
      case "right":
        panel = "orchestrator";
        typing = true;
        break;
      case "tab":
        panel = panel === "status" ? "orchestrator" : "status";
        typing = panel === "orchestrator";
        break;
      case "i":
      case "/":
        panel = "orchestrator";
        typing = true;
        break;
      case "j":
      case "down":
        if (panel === "status" && rows.length) {
          const next = (index + 1) % rows.length;
          selectedIndex = next;
          selectedKey = rows[next]?.item.identity;
        } else if (panel === "orchestrator") {
          chatScrollFromBottom = Math.max(0, chatScrollFromBottom - 1);
        }
        break;
      case "k":
      case "up":
        if (panel === "status" && rows.length) {
          const prev = (index - 1 + rows.length) % rows.length;
          selectedIndex = prev;
          selectedKey = rows[prev]?.item.identity;
        } else if (panel === "orchestrator") {
          chatScrollFromBottom += 1;
        }
        break;
      case "enter":
        if (panel === "status") {
          if (current) props.onAttach(current.item.session);
        } else {
          typing = true;
        }
        break;
      case "a": {
        const snap = props.orchestrator.snapshot();
        if (snap.session) props.onAttach(snap.session);
        else if (snap.pane) props.onAttachPane(snap.pane);
        else notice = "orchestrator session has not started yet";
        break;
      }
      case "v":
        sideBySide = !sideBySide;
        break;
      case "r":
        props.onRefresh();
        break;
    }
    return true;
  }

  function view(frame: Frame) {
    const { rows: height } = frame.rect;
    const now = props.getNow();
    const status = currentStatus();
    const rows = statusRows(status);
    const { index: selectedRowIndex, current } = resolveRows(rows);
    const snap = props.orchestrator.snapshot();
    const footerLines = quotaFooter(props.getQuota(), now);
    const problem = props.getProblem();

    paint(frame, frame.rect, { bg: color.bg });
    const area = inset(frame.rect, [0, 1]);
    const writeAt = (x: number, y: number, value: string, fg: Color, bg: Color = color.bg, bold = false) =>
      text(frame, x, y, value, { fg, bg, bold }, area);

    const hline = (x: number, y: number, len: number) => {
      if (len > 0 && y >= 0 && y < height) writeAt(x, y, "─".repeat(len), dividerColor);
    };

    // Row 0: Header
    let hx = area.x;
    hx = writeAt(hx, 0, "kiln", color.fgBright, color.bg, true);
    hx = writeAt(hx, 0, "  ", color.fg);
    hx = status.needsYou.length
      ? writeAt(hx, 0, `${status.needsYou.length} need you`, color.yellow, color.bg, true)
      : writeAt(hx, 0, "all caught up ✓", color.green, color.bg, true);
    hx = writeAt(hx, 0, " · ", color.comment);
    hx = writeAt(hx, 0, `${status.active.length} active`, color.tealBright);
    if (status.done.length) {
      hx = writeAt(hx, 0, " · ", color.comment);
      hx = writeAt(hx, 0, `${status.done.length} done`, color.green);
    }

    const navLabel0 = panel === "status" ? "[status]" : "status";
    const navLabel1 = panel === "orchestrator" ? "[orchestrator]" : "orchestrator";
    const navWidth = displayWidth(`${navLabel0} · ${navLabel1}`);
    const navX = Math.max(hx + 2, area.x + area.columns - navWidth);
    if (navX + navWidth <= area.x + area.columns) {
      let nx = writeAt(
        navX,
        0,
        navLabel0,
        panel === "status" ? color.peach : color.comment,
        color.bg,
        panel === "status",
      );
      nx = writeAt(nx, 0, " · ", color.comment);
      writeAt(
        nx,
        0,
        navLabel1,
        panel === "orchestrator" ? color.peach : color.comment,
        color.bg,
        panel === "orchestrator",
      );
    }

    hline(area.x, 1, area.columns);

    const footerHeight = footerLines.length + 2; // divider + quota lines + hints
    const bodyTop = 2;
    const bodyBottom = Math.max(bodyTop + 6, height - footerHeight);
    const bodyHeight = bodyBottom - bodyTop;
    const useSideBySide = sideBySide && area.columns >= 100;

    function drawStatusPanel(px: number, py: number, pw: number, ph: number, focused: boolean) {
      const barFg = focused ? color.peach : dividerColor;
      const peekY = py + ph - 1;
      const listBottom = Math.max(py + 1, peekY - 1);
      let y = py;

      // Build visual lines with row index mapping so cursor always stays in view
      type VisualLine = { rowIndex?: number; draw: (rowY: number) => void };
      const visual: VisualLine[] = [];

      visual.push({
        draw: (rowY) => {
          let x = writeAt(px, rowY, focused ? "▎ " : "  ", barFg);
          x = writeAt(x, rowY, "needs you", status.needsYou.length ? color.yellow : color.green, color.bg, true);
          writeAt(x, rowY, status.needsYou.length ? ` · ${status.needsYou.length}` : " · zero ✓", color.comment);
        },
      });

      let rowCounter = 0;
      if (!status.needsYou.length) {
        visual.push({
          draw: (rowY) => {
            writeAt(px + 4, rowY, "Nothing waiting on you.", color.fgDim);
          },
        });
      } else {
        for (const item of status.needsYou) {
          const idx = rowCounter++;
          visual.push({
            rowIndex: idx,
            draw: (rowY) => {
              const sel = focused && idx === selectedRowIndex;
              const bg = sel ? color.bg2 : color.bg;
              if (sel) paint(frame, { x: px, y: rowY, columns: pw, rows: 1 }, { bg });
              const showRight = pw >= 56;
              const rightWidth = showRight ? 14 : 3;
              const mainWidth = Math.max(10, pw - rightWidth - 6);
              const titleBudget = Math.max(10, Math.floor(mainWidth * 0.56));
              const detailBudget = Math.max(0, mainWidth - titleBudget - 2);
              let x = writeAt(px + 1, rowY, sel ? "› " : "  ", sel ? color.peach : color.comment, bg, sel);
              x = writeAt(x, rowY, `${item.number}  `, color.yellow, bg, true);
              x = writeAt(x, rowY, fitEnd(item.title, titleBudget), sel ? color.fgBright : color.fg, bg, sel);
              if (detailBudget >= 8 && item.detail) {
                x = writeAt(x, rowY, "  ", color.comment, bg);
                writeAt(x, rowY, fitEnd(item.detail, detailBudget), color.fgDim, bg);
              }
              if (showRight) {
                const rx = px + pw - rightWidth;
                let cx = writeAt(rx, rowY, padLeft(fitEnd(item.repo, 10), 10), color.orange, bg);
                cx = writeAt(cx, rowY, "  ", color.comment, bg);
                writeAt(cx, rowY, "●", blockerToneColor[item.tone], bg);
              } else {
                writeAt(px + pw - 2, rowY, "●", blockerToneColor[item.tone], bg);
              }
            },
          });
        }
      }

      visual.push({ draw: () => {} });
      visual.push({
        draw: (rowY) => {
          let x = writeAt(px, rowY, focused ? "▎ " : "  ", barFg);
          x = writeAt(x, rowY, "active", color.tealBright, color.bg, true);
          writeAt(x, rowY, ` · ${status.active.length}`, color.comment);
        },
      });

      if (!status.active.length) {
        visual.push({
          draw: (rowY) => {
            writeAt(px + 4, rowY, "No other running sessions.", color.comment);
          },
        });
      } else {
        for (const item of status.active) {
          const idx = rowCounter++;
          visual.push({
            rowIndex: idx,
            draw: (rowY) => {
              const sel = focused && idx === selectedRowIndex;
              const bg = sel ? color.bg2 : color.bg;
              if (sel) paint(frame, { x: px, y: rowY, columns: pw, rows: 1 }, { bg });
              const rightWidth = 7;
              const titleWidth = Math.max(12, Math.min(34, Math.floor((pw - 18) * 0.45)));
              const stateBudget = Math.max(0, pw - rightWidth - titleWidth - 15);
              let x = writeAt(px + 1, rowY, sel ? "› " : "  ", sel ? color.peach : color.comment, bg, sel);
              x = writeAt(x, rowY, padRight(agentName(item.session.agent), 9), agentColor[item.session.agent], bg);
              x = writeAt(
                x,
                rowY,
                padRight(fitEnd(item.title, titleWidth), titleWidth),
                sel ? color.fgBright : color.fg,
                bg,
                sel,
              );
              if (stateBudget >= 8) {
                x = writeAt(x, rowY, "  ", color.comment, bg);
                writeAt(x, rowY, fitEnd(item.state, stateBudget), color.comment, bg);
              }
              const rx = px + pw - rightWidth;
              const cx = writeAt(rx, rowY, "● ", activeToneColor[item.tone], bg);
              writeAt(
                cx,
                rowY,
                padLeft(age(item.session.lastActiveAt, now), 4),
                ageColor(item.session.lastActiveAt, now),
                bg,
              );
            },
          });
        }
      }

      if (status.done.length) {
        visual.push({ draw: () => {} });
        visual.push({
          draw: (rowY) => {
            let x = writeAt(px, rowY, focused ? "▎ " : "  ", barFg);
            x = writeAt(x, rowY, "done", color.green, color.bg, true);
            writeAt(x, rowY, ` · ${status.done.length}`, color.comment);
          },
        });
        for (const item of status.done) {
          const idx = rowCounter++;
          visual.push({
            rowIndex: idx,
            draw: (rowY) => {
              const sel = focused && idx === selectedRowIndex;
              const bg = sel ? color.bg2 : color.bg;
              if (sel) paint(frame, { x: px, y: rowY, columns: pw, rows: 1 }, { bg });
              const showId = pw >= 68;
              const rightWidth = showId ? 24 : 6;
              const sumBudget = Math.max(10, pw - rightWidth - 6);
              let x = writeAt(px + 1, rowY, sel ? "› " : "  ", sel ? color.peach : color.comment, bg, sel);
              x = writeAt(x, rowY, "✓ ", color.green, bg);
              writeAt(x, rowY, fitEnd(item.summary, sumBudget), sel ? color.fg : color.fgDim, bg, sel);
              const rx = px + pw - rightWidth;
              if (showId) {
                let cx = writeAt(rx, rowY, padLeft(fitEnd(item.identity, 18), 18), color.comment, bg);
                cx = writeAt(cx, rowY, "  ", color.comment, bg);
                writeAt(cx, rowY, padLeft(age(item.session.lastActiveAt, now), 4), color.comment, bg);
              } else {
                writeAt(rx, rowY, padLeft(age(item.session.lastActiveAt, now), 4), color.comment, bg);
              }
            },
          });
        }
      }

      // Viewport around selected row
      const budget = Math.max(1, listBottom - py);
      let start = 0;
      if (visual.length > budget) {
        const selectedVisual = visual.findIndex((line) => line.rowIndex === selectedRowIndex);
        if (selectedVisual >= budget) start = Math.min(visual.length - budget, selectedVisual - budget + 2);
      }
      for (const line of visual.slice(start, start + budget)) {
        if (y >= listBottom) break;
        line.draw(y);
        y++;
      }

      // 1-line context peek at bottom of status panel
      if (peekY > py) {
        if (focused && current) {
          const id = current.item.identity;
          const suffix = "  [enter attach]";
          const ctxBudget = Math.max(0, pw - displayWidth(id) - displayWidth(suffix) - 6);
          let x = writeAt(px + 2, peekY, id, color.peach);
          if (ctxBudget >= 8 && current.item.context) {
            x = writeAt(x, peekY, " · ", color.comment);
            x = writeAt(x, peekY, fitEnd(current.item.context, ctxBudget), color.fgDim);
          }
          writeAt(x, peekY, suffix, color.comment);
        } else {
          writeAt(px + 2, peekY, fitEnd("h or Tab to browse status & attach sessions", pw - 3), color.comment);
        }
      }
    }

    function drawOrchestratorPanel(px: number, py: number, pw: number, ph: number, focused: boolean) {
      const barFg = focused ? color.peach : dividerColor;
      let hx = writeAt(px, py, focused ? "▎ " : "  ", barFg);
      hx = writeAt(hx, py, "orchestrator", color.peach, color.bg, true);
      hx = writeAt(hx, py, " · ", color.comment);
      hx = writeAt(hx, py, "auto", color.tealBright, color.bg, true);
      const meta = snap.agent
        ? ` (${agentName(snap.agent)}${snap.account ? ` · ${snap.account}` : ""}${snap.busy ? " · working…" : ""})`
        : snap.state === "starting"
          ? " (starting…)"
          : "";
      if (meta) hx = writeAt(hx, py, fitEnd(meta, Math.max(0, px + pw - hx - 1)), color.comment);
      if (snap.queued > 0 && hx + 12 < px + pw) {
        writeAt(hx, py, ` · ${snap.queued} queued`, color.yellow);
      }

      const chatTop = py + 2;
      const inputDividerY = py + ph - 3;
      const chatHeight = Math.max(1, inputDividerY - chatTop);
      const textWidth = Math.max(12, pw - 4);

      let lines: StyledSegment[][];
      if (snap.error) {
        lines = [[{ text: `error: ${snap.error}`, fg: color.red }]];
      } else if (snap.messages.length) {
        lines = buildChatLines(snap.messages, textWidth);
      } else {
        lines = [
          [
            {
              text:
                snap.state === "starting"
                  ? "Starting persistent orchestrator session via auto…"
                  : "Tell the orchestrator what to relay, start (auto), or close across all sessions.",
              fg: color.fgDim,
            },
          ],
          [
            {
              text: 'Examples: "1 approved, link 2, close 3" · "start a session in fastbrowse to fix …"',
              fg: color.comment,
            },
          ],
        ];
      }

      const maxScroll = Math.max(0, lines.length - chatHeight);
      chatScrollFromBottom = Math.min(chatScrollFromBottom, maxScroll);
      const end = lines.length - chatScrollFromBottom;
      const start = Math.max(0, end - chatHeight);
      let cy = chatTop;
      for (const segments of lines.slice(start, end)) {
        if (cy >= inputDividerY) break;
        let x = px + 2;
        for (const seg of segments) {
          x = writeAt(x, cy, seg.text, seg.fg, color.bg, Boolean(seg.bold));
        }
        cy++;
      }

      // Clean single input box
      hline(px + 1, inputDividerY, pw - 2);
      const iy = inputDividerY + 1;
      const inputRows = Math.max(1, Math.min(2, py + ph - iy));
      const activeInput = focused && typing;
      const bg = activeInput ? inputBg : color.bg;
      paint(frame, { x: px + 1, y: iy, columns: Math.max(1, pw - 2), rows: inputRows }, { bg });

      if (activeInput) {
        const avail = Math.max(8, pw - 6);
        const wrapped = input ? wrap(input, avail) : [""];
        const shown = wrapped.slice(-inputRows);
        shown.forEach((line, idx) => {
          const prefix = idx === 0 ? "› " : "  ";
          let x = writeAt(px + 2, iy + idx, prefix, color.peach, bg, true);
          x = writeAt(x, iy + idx, line, color.fgBright, bg, true);
          if (idx === shown.length - 1) writeAt(x, iy + idx, "▌", color.peach, bg, true);
        });
      } else {
        const phText = 'tell orchestrator: "1 approved, link 2, close 3" or "start a session in …"';
        const x = writeAt(px + 2, iy, "› ", color.comment, bg);
        writeAt(x, iy, fitEnd(phText, Math.max(0, pw - 6)), color.comment, bg);
      }
    }

    if (useSideBySide) {
      const leftW = Math.max(44, Math.floor(area.columns * 0.44));
      drawStatusPanel(area.x, bodyTop, leftW - 1, bodyHeight, panel === "status");
      for (let y = bodyTop; y < bodyBottom; y++) writeAt(area.x + leftW, y, "│", dividerColor);
      drawOrchestratorPanel(
        area.x + leftW + 2,
        bodyTop,
        Math.max(20, area.columns - leftW - 2),
        bodyHeight,
        panel === "orchestrator",
      );
    } else {
      const desiredStatus =
        2 +
        Math.max(1, status.needsYou.length) +
        2 +
        Math.max(1, status.active.length) +
        (status.done.length ? 2 + status.done.length : 0) +
        2;
      const statusHeight = Math.max(8, Math.min(Math.floor(bodyHeight * 0.5), desiredStatus));
      const divY = bodyTop + statusHeight;
      const orchHeight = Math.max(6, bodyBottom - (divY + 1));

      drawStatusPanel(area.x, bodyTop, area.columns, statusHeight, panel === "status");
      hline(area.x, divY, area.columns);
      drawOrchestratorPanel(area.x, divY + 1, area.columns, orchHeight, panel === "orchestrator");
    }

    // Footer: divider + quota + hints
    let fy = bodyBottom;
    hline(area.x, fy, area.columns);
    fy++;
    for (const line of footerLines) {
      if (fy >= height - 1) break;
      let fx = area.x;
      for (const seg of line) fx = writeAt(fx, fy, seg.text, seg.fg);
      fy++;
    }
    const hintText = notice
      ? notice
      : problem
        ? problem
        : panel === "orchestrator" && typing
          ? "enter send · tab status · esc nav mode (h/l panels, v layout, a attach pane, q back)"
          : `h/l panels · j/k move · enter ${panel === "status" ? "attach" : "type"} · i type · a pane · v layout · r refresh · q ${props.standalone ? "quit" : "back"}`;
    writeAt(area.x, height - 1, fitEnd(hintText, area.columns), notice || problem ? color.peach : color.comment);
  }

  return { view, keys };
}
