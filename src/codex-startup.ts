/**
 * A Codex TUI startup prompt that waits for a person before the session can read its prompt. Kiln cannot answer these
 * unattended: workspace trust, hook review and daemon restarts change what Codex may run, so they are surfaced and the
 * launch fails instead of being bypassed.
 */
export type CodexStartupBlocker = {
  kind: "workspace-trust" | "hooks" | "daemon" | "daemon-conflict";
  reason: string;
};

/**
 * The startup blocker shown by Codex's terminal UI, if any. The screen is matched against Codex's own prompt copy,
 * not generic words such as "trust" or "hooks", so ordinary conversation and command output do not look like a block.
 */
export function codexStartupBlocker(text: string): CodexStartupBlocker | undefined {
  const screen = text.replace(/\s+/g, " ").trim().toLowerCase();
  if (!screen) return undefined;
  if (screen.includes("trust this folder? codex can read, edit, and run files here"))
    return {
      kind: "workspace-trust",
      reason: "Codex is waiting at the workspace trust prompt; answer it in a Codex terminal in this folder",
    };
  if (
    screen.includes("hooks need review") ||
    /(?:^|\s)\d*\s?hooks? (?:are|is) new or changed/.test(screen) ||
    screen.includes("continue without trusting (hooks won't run)")
  )
    return {
      kind: "hooks",
      reason: "Codex is waiting at the hook review prompt; review its hooks in a Codex terminal before retrying",
    };
  if (screen.includes("another codex process is using its local data"))
    return {
      kind: "daemon-conflict",
      reason: "another Codex process is using its local data; close that Codex process before retrying",
    };
  if (
    screen.includes("background server has incompatible feature settings") ||
    screen.includes("restart cannot resolve this compatibility check") ||
    (screen.includes("run without daemon this time") && screen.includes("restart with these settings"))
  )
    return {
      kind: "daemon",
      reason: "Codex is waiting at the daemon compatibility prompt; choose how to restart its background server",
    };
  return undefined;
}
