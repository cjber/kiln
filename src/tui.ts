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
