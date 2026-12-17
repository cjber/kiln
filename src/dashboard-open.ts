import { homedir } from "node:os";
import { kilnCommand } from "./setup";

type Spawn = (argv: string[]) => void;

/** Starts `argv` in its own session, so it outlives the kiln that started it. */
const detached: Spawn = (argv) =>
  Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true }).unref();

/** How many pages the dashboard on `port` has open, or undefined when nothing answers there. */
async function viewers(url: string): Promise<number | undefined> {
  try {
    const response = await fetch(`${url}v1/status`, { signal: AbortSignal.timeout(1_000) });
    return ((await response.json()) as { viewers: number }).viewers;
  } catch {
    return undefined;
  }
}

/**
 * Shows the dashboard when kiln starts: starts `kiln dashboard` if nothing serves the port, then runs
 * `command` (the `dashboard_window` setting) unless a page already has it open. Needs a desktop, so a
 * kiln in a browser terminal or over SSH opens nothing.
 */
export async function openDashboard(
  command: readonly string[],
  {
    port = 7438,
    env = process.env,
    spawn = detached,
    status = viewers,
    startWait = 5_000,
  }: {
    port?: number;
    env?: Record<string, string | undefined>;
    spawn?: Spawn;
    status?: (url: string) => Promise<number | undefined>;
    startWait?: number;
  } = {},
): Promise<void> {
  if (!command.length || !(env.WAYLAND_DISPLAY || env.DISPLAY)) return;
  const url = `http://127.0.0.1:${port}/`;
  let open = await status(url);
  if (open === undefined) {
    spawn([...kilnCommand(), "dashboard", "--port", String(port)]);
    for (const end = Date.now() + startWait; open === undefined && Date.now() < end; ) {
      await Bun.sleep(200);
      open = await status(url);
    }
  }
  if (open !== 0) return;
  spawn(
    command.map((part) =>
      part
        .replaceAll("{url}", url)
        .replace(/^~(?=\/)/, homedir())
        .replace(/=~(?=\/)/, `=${homedir()}`),
    ),
  );
}
