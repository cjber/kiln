import { rmSync } from "node:fs";
import { launchDir, tmuxSocket } from "./tmux";

/**
 * Stops a private tmux server started with `-L name` and removes its socket file, which tmux leaves in
 * `$TMUX_TMPDIR/tmux-<uid>/` (`/tmp` when unset) after the server exits, and the launch files of panes it never ran.
 * For tests and scripts that run their own server.
 */
export function killServer(name: string): void {
  Bun.spawnSync(["tmux", "-L", name, "kill-server"], { stdout: "ignore", stderr: "ignore" });
  rmSync(tmuxSocket(name), { force: true });
  rmSync(launchDir(name), { recursive: true, force: true });
}
