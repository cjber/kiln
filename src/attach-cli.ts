import { openSession } from "./launcher";
import { answersTo, listSessions } from "./sessions";
import { loadSettings } from "./settings";
import { attach, exists } from "./tmux";

/**
 * `kiln attach <name>`: what Enter does on a row, for the session `kiln msg list` names (its identity or process
 * alias). Attaching hands this terminal to the session's tmux session until it is detached.
 */
export async function runAttachCli(args: string[]): Promise<number> {
  const [name] = args;
  const settings = loadSettings();
  if (name === "--pane") {
    const pane = args[1];
    if (args.length !== 2 || !pane || !/^[a-z]+-[A-Za-z0-9-]{1,64}$/.test(pane))
      throw new Error("usage: kiln attach --pane <name>");
    if (!exists(pane)) throw new Error(`no terminal "${pane}"`);
    await attach(pane, settings);
    return 0;
  }
  if (args.length !== 1 || !name) throw new Error("usage: kiln attach <name>");
  const session = (await listSessions({ kitty: false, remotes: settings.remotes }, true)).find((item) =>
    answersTo(item, name),
  );
  if (!session) {
    console.error(`kiln: no session "${name}"`);
    return 1;
  }
  const outcome = await openSession(session, settings);
  switch (outcome.kind) {
    case "attach":
      await attach(outcome.name, settings);
      if (outcome.notice) console.error(outcome.notice);
      return 0;
    case "notice":
      console.error(`kiln: ${outcome.text}`);
      return 1;
    case "done":
      return 0;
  }
}
