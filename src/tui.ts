import { homedir } from "node:os";
import { resolve } from "node:path";
import { type Key, widthOf } from "tui";

/** The one palette every view draws from. */
export const color = {
  bg: "#121113",
  bg2: "#222222",
  fg: "#b0b0b0",
  fgBright: "#d0d0d0",
  fgDim: "#777777",
  comment: "#555555",
  orange: "#e78a53",
  teal: "#5f8787",
  tealBright: "#659393",
  peach: "#fbcb97",
  yellow: "#e5c46b",
  red: "#c75a5a",
  green: "#6a9955",
  ready: "#7be3a8",
  purple: "#9d7cd8",
} as const;

/** Pointer moves, focus changes and terminal replies arrive as keys too; only these are typed. */
export function isTyped(key: Key): boolean {
  return key.name !== "mouse" && key.name !== "reply" && key.name !== "focus" && key.name !== "blur";
}

/** A capital letter: kitty reports Shift, while other terminals send only the uppercase character. */
export function shifted(key: Key): boolean {
  return key.shift || (key.name === "char" && key.text !== key.base && key.text === key.base.toUpperCase());
}

/** Printable input for the modes that take text; everything else is a command key. */
export function typed(key: Key): string | undefined {
  return key.name === "char" && !key.ctrl && !key.alt ? key.text : undefined;
}

export function tilde(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function untilde(path: string): string {
  return resolve(path === "~" || path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path);
}

/** Terminal display width: CJK, Hangul, fullwidth and emoji characters take two columns. */
export const displayWidth = widthOf;

/** Pad with spaces to a terminal column count, not a code-unit count. */
export function padToWidth(value: string, width: number): string {
  return value + " ".repeat(Math.max(0, width - displayWidth(value)));
}

/** Open a file in the user's editor on the terminal the TUI has given up; returns the editor's exit code. */
export function openInEditor(path: string): number {
  const editor = process.env.VISUAL || process.env.EDITOR || "vi";
  const result = Bun.spawnSync(["sh", "-c", `${editor} "$1"`, "sh", path], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode === null) throw new Error(`editor terminated by signal ${result.signalCode ?? "unknown"}`);
  return result.exitCode;
}

/** How long ago a time was, in its largest unit. */
export function age(time: number | undefined, now: number): string {
  if (!time) return "unknown";
  const seconds = Math.max(0, Math.floor((now - time) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

const graphemes = new Intl.Segmenter();

/** Shorten with an ellipsis by terminal columns, keeping the end of a path or the start of a title. */
export function fit(value: string, width: number, cut: "start" | "end"): string {
  if (displayWidth(value) <= width) return value;
  const parts = Array.from(graphemes.segment(value), (part) => part.segment);
  if (cut === "start") parts.reverse();
  const kept: string[] = [];
  let used = 1; // one column for the ellipsis
  for (const part of parts) {
    if (used + displayWidth(part) > width) break;
    used += displayWidth(part);
    kept.push(part);
  }
  return cut === "start" ? `…${kept.reverse().join("")}` : `${kept.join("")}…`;
}

/** Join hints in their written order, dropping the lowest priority ones (latest in `byPriority`) until they fit. */
export function fitHints(hints: readonly string[], byPriority: readonly string[], width: number): string {
  const kept = new Set(hints);
  for (const hint of [...byPriority].reverse()) {
    if (displayWidth([...kept].join(" · ")) <= width || kept.size === 1) break;
    kept.delete(hint);
  }
  return fit([...kept].join(" · "), width, "end");
}
