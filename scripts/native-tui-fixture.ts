import { runKilnApp } from "../src/app";
import type { Session } from "../src/sessions";
import { defaults } from "../src/settings";
import { kill, start } from "../src/tmux";

const name = `pi-${crypto.randomUUID()}`;
Bun.env.TERM = "xterm-256color";
const session: Session = {
  agent: "pi",
  title: "Native conversation",
  cwd: process.cwd(),
  startedAt: Date.now(),
  place: { kind: "kiln", name },
};
if (!start(name, session.cwd, [process.execPath, `${import.meta.dir}/native-agent-fixture.ts`], "pi fixture"))
  throw new Error("could not start the native TUI fixture");
const cleanup = () => kill(name);
process.once("exit", cleanup);
try {
  const { done } = runKilnApp({
    initialSettings: { ...defaults, statusBar: false, notifications: false },
    loadQuota: async () => [],
    loadSessions: async () => [session],
  });
  process.exitCode = await done;
} finally {
  process.off("exit", cleanup);
  cleanup();
}
