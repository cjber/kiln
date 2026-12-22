import { type Color, type Frame, inset, type Key, paint, text, truncate, wrap } from "tui";
import type { PullRequest } from "./dashboard";
import { agentColor } from "./edits-view";
import { sessionAction } from "./launcher";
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
import { color, displayWidth, isTyped, padToWidth, typed } from "./tui";

export type OrchestratorViewProps = {
  orchestrator: OrchestratorController;
  getSessions: () => readonly Session[];
  getPulls: () => ReadonlyMap<string, PullRequest[]>;
  getQuota: () => readonly QuotaAccount[];
  getNow: () => number;
  getProblem: () => string;
  getNotice?: () => string;
  clearNotice?: () => void;
  standalone?: boolean;
  onBack: () => void;
  onQuit: () => void;
  onAttach: (session: Session) => void;
  onAttachPane: (pane: string) => void;
  loadBeforeClose?: (session: Session) => Promise<Session[]>;
  onClose?: (session: Session) => void | Promise<void>;
  onRefresh: () => void;
  redraw: () => void;
};

type Panel = "status" | "orchestrator";

const blockerToneColor: Record<BlockerTone, Color> = {
  attention: color.yellow,
  danger: color.red,
  ready: color.ready,
  done: color.tealBright,
};

const activeToneColor: Record<ActiveTone, Color> = {
  active: color.green,
  ready: color.ready,
  attention: color.yellow,
  muted: color.comment,
};

const dividerColor = "#28262b" as Color;
const inputBg = "#1a191d" as Color;

function age(time: number | undefined, now: number): string {
  if (!time) return "-";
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

type PendingClose = { item: OrchestratorBlocker; verb: string };

function closeAction(session: Session) {
  if (session.activity === "working") return { reason: "Session is working" };
  if (!session.activity && session.lifecycle !== "completed") return { reason: "Session status unknown" };
  return sessionAction(session);
}

function padLeft(value: string, width: number): string {
  return " ".repeat(Math.max(0, width - displayWidth(value))) + value;
}

function treeTitle(text: string, depth = 0): string {
  return depth ? `${"  ".repeat(depth - 1)}↳ ${text}` : text;
}

const graphemes = new Intl.Segmenter();

// Prose wrapping trims whitespace. The editor must keep every cell, including trailing spaces.
function inputLines(value: string, width: number): string[] {
  const lines = [];
  let line = "";
  let columns = 0;
  for (const { segment } of graphemes.segment(value)) {
    const size = displayWidth(segment);
    if (segment === "\n" || (columns && columns + size > width)) {
      lines.push(line);
      line = "";
      columns = 0;
    }
    if (segment !== "\n") {
      line += segment;
      columns += size;
    }
  }
  lines.push(line);
  return lines;
}

function dropLastGrapheme(value: string): string {
  const parts = Array.from(graphemes.segment(value), (part) => part.segment);
  parts.pop();
  return parts.join("");
}

type StyledSegment = { text: string; fg: Color; bold?: boolean };

function buildChatLines(messages: readonly OrchestratorMessage[], width: number): StyledSegment[][] {
  const lines: StyledSegment[][] = [];
  const textWidth = Math.max(1, width);
  for (const message of messages) {
    if (message.kind === "you") {
      if (lines.length) lines.push([]);
      const bodyWidth = Math.max(1, textWidth - 5);
      const paragraphs = message.text.split("\n");
      let firstLine = true;
      for (const para of paragraphs) {
        const wrapped = para ? wrap(para, bodyWidth) : [""];
        for (const part of wrapped.length ? wrapped : [""]) {
          lines.push([
            { text: firstLine ? "you  " : "     ", fg: color.peach, bold: firstLine },
            { text: part, fg: message.pending ? color.fgDim : color.fgBright, bold: !message.pending },
          ]);
          firstLine = false;
        }
      }
    } else if (message.kind === "tool") {
      const bodyWidth = Math.max(1, textWidth - 5);
      const firstLine = message.text.split("\n")[0] ?? message.text;
      lines.push([
        { text: "  -> ", fg: color.green },
        { text: fitEnd(firstLine, bodyWidth), fg: color.fgDim },
      ]);
    } else if (message.kind === "notice") {
      const bodyWidth = Math.max(1, textWidth - 4);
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
  let blinkStart = props.getNow();
  let frozenBlockers: readonly OrchestratorBlocker[] | undefined;
  let chatScrollFromBottom = 0;
  let closing = false;
  let pendingClose: PendingClose | undefined;
  let notice = "";

  function liveStatus(sessions = props.getSessions()) {
    const snap = props.orchestrator.snapshot();
    return classifySessions(sessions, props.getPulls(), {
      excludeIdentity: snap.identity,
      excludePane: snap.pane,
    });
  }

  /** Display and submit the exact same numbered blocker list while drafting so numbers never drift mid-sentence. */
  function displayedStatus() {
    const live = liveStatus();
    if (!frozenBlockers) return { status: live, outstanding: live.needsYou.length, staleIds: new Set<string>() };
    const liveById = new Map(live.needsYou.map((item) => [item.identity, item]));
    const staleIds = new Set<string>();
    const frozenIds = new Set<string>();
    const needsYou = frozenBlockers.map((item) => {
      frozenIds.add(item.identity);
      const current = liveById.get(item.identity);
      if (!current) {
        staleIds.add(item.identity);
        return { ...item, detail: "resolved" };
      }
      return { ...current, number: item.number };
    });
    return {
      status: {
        needsYou,
        active: live.active.filter((item) => !frozenIds.has(item.identity)),
        done: live.done.filter((item) => !frozenIds.has(item.identity)),
      },
      staleIds,
      outstanding: live.needsYou.length,
    };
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

  function ensureDraftFreeze(needsYou: readonly OrchestratorBlocker[]) {
    if (!frozenBlockers && input.length > 0) frozenBlockers = needsYou;
    if (input.length === 0) frozenBlockers = undefined;
  }

  async function confirmPendingClose({ item, verb }: PendingClose) {
    // A provider can start a turn between the last list tick and confirmation.
    const fresh = props.loadBeforeClose ? await props.loadBeforeClose(item.session) : props.getSessions();
    const live = liveStatus(fresh).needsYou.find((row) => row.identity === item.identity)?.session;
    const original = item.session;
    if (
      !live ||
      live.pid !== original.pid ||
      live.processStart !== original.processStart ||
      (original.place.kind === "thread" && live.lastActiveAt !== original.lastActiveAt) ||
      live.startedAt !== original.startedAt ||
      (original.place.kind === "kiln" && (live.place.kind !== "kiln" || live.place.name !== original.place.name))
    ) {
      notice = "Session changed, close cancelled";
    } else {
      const action = closeAction(live);
      if ("reason" in action) notice = action.reason;
      else if (action.verb !== verb) notice = "Action changed, close cancelled";
      else await props.onClose?.(live);
    }
  }

  function submitDraft() {
    const textToSend = input.trim();
    if (!textToSend) return;
    const blockers = frozenBlockers ?? liveStatus().needsYou;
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
    blinkStart = props.getNow();
    if (key.ctrl && name === "c") {
      props.onQuit();
      return true;
    }
    if (pendingClose) {
      const pending = pendingClose;
      pendingClose = undefined;
      notice = "";
      props.clearNotice?.();
      if (name === "y" && key.alone && !key.ctrl && !key.alt) {
        closing = true;
        void confirmPendingClose(pending)
          .catch((error: unknown) => {
            notice = error instanceof Error ? error.message : String(error);
          })
          .finally(() => {
            closing = false;
            props.redraw();
          });
      }
      return true;
    }

    const { status, staleIds } = displayedStatus();
    const rows = statusRows(status);
    const { index, current } = resolveRows(rows);

    if (key.name === "paste") {
      if (panel !== "orchestrator" || !typing) return false;
      input += key.text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
      ensureDraftFreeze(status.needsYou);
      return true;
    }

    notice = "";
    props.clearNotice?.();

    if (panel === "orchestrator" && typing) {
      if (name === "escape") {
        typing = false;
      } else if (name === "tab") {
        typing = false;
        panel = "status";
      } else if (name === "enter") {
        submitDraft();
      } else if (name === "newline") {
        input += "\n";
        ensureDraftFreeze(status.needsYou);
      } else if (name === "backspace") {
        input = dropLastGrapheme(input);
        ensureDraftFreeze(status.needsYou);
      } else if (key.ctrl && name === "u") {
        input = "";
        frozenBlockers = undefined;
      } else {
        const value = typed(key);
        if (value) {
          input += value;
          ensureDraftFreeze(status.needsYou);
        }
      }
      return true;
    }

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
      case "x":
        if (!closing && panel === "status" && current?.kind === "needsYou" && props.onClose) {
          const action = closeAction(current.item.session);
          if (staleIds.has(current.item.identity)) notice = "Session already resolved";
          else if ("reason" in action) notice = action.reason;
          else pendingClose = { item: current.item, verb: action.verb };
        }
        break;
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
    const { status, staleIds, outstanding } = displayedStatus();
    const rows = statusRows(status);
    const { index: selectedRowIndex, current } = resolveRows(rows);
    const snap = props.orchestrator.snapshot();
    const allFooterLines = quotaFooter(props.getQuota(), now);
    const problem = props.getProblem();
    const externalNotice = props.getNotice?.() ?? "";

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
    hx = outstanding
      ? writeAt(hx, 0, `${outstanding} need you`, color.yellow, color.bg, true)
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

    // Reserve at least 8 body rows before drawing quota lines so the input box is never clipped on short terminals.
    const bodyTop = 2;
    const minBodyRows = 8;
    const maxQuotaLines = Math.max(0, height - bodyTop - minBodyRows - 2);
    const footerLines = allFooterLines.slice(0, maxQuotaLines);
    const footerHeight = footerLines.length + 2; // divider + quota + hints
    const bodyBottom = Math.max(bodyTop + 4, height - footerHeight);
    const bodyHeight = Math.max(4, bodyBottom - bodyTop);
    const useSideBySide = sideBySide && area.columns >= 100;

    function drawStatusPanel(px: number, py: number, pw: number, ph: number, focused: boolean) {
      if (ph <= 0 || pw <= 0) return;
      const panelRect = { x: px, y: py, columns: pw, rows: ph };
      const writePanel = (x: number, y: number, value: string, fg: Color, bg: Color = color.bg, bold = false) =>
        text(frame, x, y, value, { fg, bg, bold }, panelRect);
      const barFg = focused ? color.peach : dividerColor;
      const showPeek = ph >= 4;
      const peekY = py + ph - 1;
      const listBottom = showPeek ? peekY - 1 : py + ph;
      let y = py;

      type VisualLine = { rowIndex?: number; draw: (rowY: number) => void };
      const visual: VisualLine[] = [];

      visual.push({
        draw: (rowY) => {
          let x = writePanel(px, rowY, focused ? "▎ " : "  ", barFg);
          x = writePanel(x, rowY, "needs you", outstanding ? color.yellow : color.green, color.bg, true);
          writePanel(x, rowY, outstanding ? ` · ${outstanding}` : " · zero ✓", color.comment);
        },
      });

      let rowCounter = 0;
      if (!status.needsYou.length) {
        visual.push({
          draw: (rowY) => {
            writePanel(px + 4, rowY, "Nothing waiting on you.", color.fgDim);
          },
        });
      } else {
        for (const item of status.needsYou) {
          const idx = rowCounter++;
          const stale = staleIds.has(item.identity);
          visual.push({
            rowIndex: idx,
            draw: (rowY) => {
              const sel = focused && idx === selectedRowIndex;
              const bg = sel ? color.bg2 : color.bg;
              if (sel) paint(frame, { x: px, y: rowY, columns: pw, rows: 1 }, { bg });
              const showRight = pw >= 56;
              const rightWidth = showRight ? 14 : 3;
              const numStr = `${item.number}  `;
              const mainWidth = Math.max(8, pw - rightWidth - 3 - numStr.length);
              const titleBudget = Math.max(8, Math.floor(mainWidth * 0.56));
              const detailBudget = Math.max(0, mainWidth - titleBudget - 2);
              let x = writePanel(px + 1, rowY, sel ? "› " : "  ", sel ? color.peach : color.comment, bg, sel);
              x = writePanel(x, rowY, numStr, stale ? color.comment : color.yellow, bg, !stale);
              x = writePanel(
                x,
                rowY,
                fitEnd(treeTitle(item.title, item.depth), titleBudget),
                stale ? color.comment : sel ? color.fgBright : color.fg,
                bg,
                sel && !stale,
              );
              if (detailBudget >= 8 && item.detail) {
                x = writePanel(x, rowY, "  ", color.comment, bg);
                writePanel(
                  x,
                  rowY,
                  fitEnd(item.detail, detailBudget),
                  stale ? color.comment : blockerToneColor[item.tone],
                  bg,
                  !stale && item.tone !== "done",
                );
              }
              if (showRight) {
                const rx = px + pw - rightWidth;
                let cx = writePanel(
                  rx,
                  rowY,
                  padLeft(fitEnd(item.repo, 10), 10),
                  stale ? color.comment : color.orange,
                  bg,
                );
                cx = writePanel(cx, rowY, "  ", color.comment, bg);
                writePanel(cx, rowY, "●", stale ? color.comment : blockerToneColor[item.tone], bg);
              } else {
                writePanel(px + pw - 2, rowY, "●", stale ? color.comment : blockerToneColor[item.tone], bg);
              }
            },
          });
        }
      }

      visual.push({ draw: () => {} });
      visual.push({
        draw: (rowY) => {
          let x = writePanel(px, rowY, focused ? "▎ " : "  ", barFg);
          x = writePanel(x, rowY, "active", color.tealBright, color.bg, true);
          writePanel(x, rowY, ` · ${status.active.length}`, color.comment);
        },
      });

      if (!status.active.length) {
        visual.push({
          draw: (rowY) => {
            writePanel(px + 4, rowY, "No other running sessions.", color.comment);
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
              const titleWidth = Math.max(10, Math.min(34, Math.floor((pw - 18) * 0.45)));
              const stateBudget = Math.max(0, pw - rightWidth - titleWidth - 15);
              let x = writePanel(px + 1, rowY, sel ? "› " : "  ", sel ? color.peach : color.comment, bg, sel);
              x = writePanel(x, rowY, padToWidth(agentName(item.session.agent), 9), agentColor[item.session.agent], bg);
              x = writePanel(
                x,
                rowY,
                padToWidth(fitEnd(treeTitle(item.title, item.depth), titleWidth), titleWidth),
                sel ? color.fgBright : color.fg,
                bg,
                sel,
              );
              if (stateBudget >= 8) {
                x = writePanel(x, rowY, "  ", color.comment, bg);
                writePanel(x, rowY, fitEnd(item.state, stateBudget), color.comment, bg);
              }
              const rx = px + pw - rightWidth;
              const cx = writePanel(rx, rowY, "● ", activeToneColor[item.tone], bg);
              writePanel(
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
            let x = writePanel(px, rowY, focused ? "▎ " : "  ", barFg);
            x = writePanel(x, rowY, "done", color.green, color.bg, true);
            writePanel(x, rowY, ` · ${status.done.length}`, color.comment);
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
              const sumBudget = Math.max(8, pw - rightWidth - 6);
              let x = writePanel(px + 1, rowY, sel ? "› " : "  ", sel ? color.peach : color.comment, bg, sel);
              x = writePanel(x, rowY, "✓ ", color.green, bg);
              writePanel(
                x,
                rowY,
                fitEnd(treeTitle(item.summary, item.depth), sumBudget),
                sel ? color.fg : color.fgDim,
                bg,
                sel,
              );
              const rx = px + pw - rightWidth;
              if (showId) {
                let cx = writePanel(rx, rowY, padLeft(fitEnd(item.identity, 18), 18), color.comment, bg);
                cx = writePanel(cx, rowY, "  ", color.comment, bg);
                writePanel(cx, rowY, padLeft(age(item.session.lastActiveAt, now), 4), color.comment, bg);
              } else {
                writePanel(rx, rowY, padLeft(age(item.session.lastActiveAt, now), 4), color.comment, bg);
              }
            },
          });
        }
      }

      const budget = Math.max(1, listBottom - py);
      let start = 0;
      if (visual.length > budget) {
        const selectedVisual = visual.findIndex((line) => line.rowIndex === selectedRowIndex);
        if (selectedVisual >= budget)
          start = Math.min(selectedVisual, Math.min(visual.length - budget, selectedVisual - budget + 2));
      }
      for (const line of visual.slice(start, start + budget)) {
        if (y >= listBottom) break;
        line.draw(y);
        y++;
      }

      if (showPeek) {
        if (focused && current) {
          const suffix = "  [enter attach]";
          const idBudget = Math.max(8, Math.min(displayWidth(current.item.identity), pw - displayWidth(suffix) - 4));
          const shownId = fitEnd(current.item.identity, idBudget);
          const ctxBudget = Math.max(0, pw - displayWidth(shownId) - displayWidth(suffix) - 6);
          let x = writePanel(px + 2, peekY, shownId, color.peach);
          if (ctxBudget >= 8 && current.item.context) {
            x = writePanel(x, peekY, " · ", color.comment);
            x = writePanel(x, peekY, fitEnd(current.item.context, ctxBudget), color.fgDim);
          }
          writePanel(x, peekY, suffix, color.comment);
        } else {
          writePanel(px + 2, peekY, fitEnd("h or Tab to browse status & attach sessions", pw - 3), color.comment);
        }
      }
    }

    function drawOrchestratorPanel(px: number, py: number, pw: number, ph: number, focused: boolean) {
      if (ph <= 0) return;
      const barFg = focused ? color.peach : dividerColor;
      let hx = writeAt(px, py, focused ? "▎ " : "  ", barFg);
      hx = writeAt(hx, py, "orchestrator", color.peach, color.bg, true);
      hx = writeAt(hx, py, " · ", color.comment);
      hx = writeAt(hx, py, "auto", color.tealBright, color.bg, true);
      if (snap.agent) {
        const meta = ` (${agentName(snap.agent)}${snap.account ? ` · ${snap.account}` : ""})`;
        writeAt(hx, py, fitEnd(meta, Math.max(0, px + pw - hx - 1)), color.comment);
      }

      // Always keep the input box visible inside the panel, shrinking chat rows first on short terminals.
      const inputRows = ph >= 6 ? 2 : 1;
      const inputY = py + ph - inputRows;
      const inputDividerY = inputY - 1;
      const chatTop = py + (ph >= 5 ? 2 : 1);
      const chatHeight = Math.max(0, inputDividerY - chatTop);
      const textWidth = Math.max(1, pw - 4);

      if (chatHeight > 0) {
        let lines: StyledSegment[][];
        if (snap.messages.length) {
          lines = buildChatLines(snap.messages, textWidth);
        } else if (snap.error) {
          lines = [];
        } else {
          lines = [
            [
              {
                text: fitEnd(
                  snap.state === "starting"
                    ? "Starting persistent orchestrator session via auto…"
                    : "Tell the orchestrator what to relay, start (auto), or close across all sessions.",
                  textWidth,
                ),
                fg: color.fgDim,
              },
            ],
            [
              {
                text: fitEnd(
                  'Examples: "1 approved, link 2, close 3" · "start a session in fastbrowse to fix …"',
                  textWidth,
                ),
                fg: color.comment,
              },
            ],
          ];
        }
        if (snap.error) {
          if (lines.length) lines.push([]);
          for (const part of wrap(`error: ${snap.error}`, textWidth)) {
            lines.push([{ text: part, fg: color.red }]);
          }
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
      }

      if (inputDividerY > py) {
        hline(px + 1, inputDividerY, pw - 2);
        const progress = snap.error
          ? "blocked"
          : snap.state === "starting"
            ? "starting…"
            : snap.busy
              ? "working…"
              : snap.queued
                ? ""
                : snap.messages.at(-1)?.pending
                  ? "sending…"
                  : "";
        const label = [progress, snap.queued ? `${snap.queued} queued` : ""].filter(Boolean).join(" · ");
        if (label)
          writeAt(
            px + 2,
            inputDividerY,
            fitEnd(` ● ${label} `, Math.max(0, pw - 4)),
            snap.error ? color.red : color.yellow,
            color.bg,
            true,
          );
      }
      const activeInput = focused && typing;
      const bg = activeInput ? inputBg : color.bg;
      paint(frame, { x: px + 1, y: inputY, columns: Math.max(1, pw - 2), rows: inputRows }, { bg });

      if (activeInput || input.length > 0) {
        const avail = Math.max(1, pw - 6);
        const shown = inputLines(input, avail).slice(-inputRows);
        const cursorVisible = Math.floor((now - blinkStart) / 500) % 2 === 0;
        shown.forEach((line, idx) => {
          const prefix = idx === 0 ? "› " : "  ";
          let x = writeAt(px + 2, inputY + idx, prefix, activeInput ? color.peach : color.fgDim, bg, activeInput);
          x = writeAt(x, inputY + idx, line, activeInput ? color.fgBright : color.fg, bg, activeInput);
          if (activeInput && cursorVisible && idx === shown.length - 1)
            writeAt(x, inputY + idx, "▌", color.peach, bg, true);
        });
      } else {
        const phText = 'tell orchestrator: "1 approved, link 2, close 3" or "start a session in …"';
        const x = writeAt(px + 2, inputY, "› ", color.comment, bg);
        writeAt(x, inputY, fitEnd(phText, Math.max(0, pw - 6)), color.comment, bg);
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
      // Leave at least 5 rows for the orchestrator panel so the input box never clips on short terminals.
      const maxStatusHeight = Math.max(2, bodyHeight - 6);
      const statusHeight = Math.min(desiredStatus, maxStatusHeight, Math.max(2, Math.floor(bodyHeight * 0.5)));
      const divY = bodyTop + statusHeight;
      const orchHeight = Math.max(3, bodyBottom - (divY + 1));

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
    const action =
      panel === "status" && current?.kind === "needsYou" && props.onClose && !staleIds.has(current.item.identity)
        ? closeAction(current.item.session)
        : undefined;
    const closeHint = action && "verb" in action ? ` · x ${action.verb}` : "";
    const shownNotice = pendingClose
      ? `${pendingClose.verb} #${pendingClose.item.number}? y to confirm · ${pendingClose.item.title}`
      : closing
        ? "Closing session…"
        : notice || externalNotice || problem;
    const hintText = shownNotice
      ? shownNotice
      : panel === "orchestrator" && typing
        ? "enter send · tab status · esc nav mode (h/l panels, v layout, a attach pane, q back)"
        : `h/l panels · j/k move · enter ${panel === "status" ? "attach" : "type"}${closeHint} · i type · a pane · v layout · r refresh · q ${props.standalone ? "quit" : "back"}`;
    writeAt(area.x, height - 1, fitEnd(hintText, area.columns), shownNotice ? color.peach : color.comment);
  }

  return { view, keys };
}
