import { runAttachCli } from "./attach-cli";
import { callerIdentity, terminal } from "./messages";
import {
  coordinatorBrief,
  findProject,
  overview,
  remember,
  sendToProject,
  spawnThread,
  threadRequest,
} from "./projects";
import { loadSettings } from "./settings";
import { tilde } from "./tui";

const usage = `usage: kiln project list [--json]
       kiln project show <project> [--json]      the coordinator and threads, those waiting on you first
       kiln project send <project> [--fresh] <text|->
                                  give the coordinator work, starting or resuming it if needed; --fresh starts a
                                  new conversation, keeping only the project's memory
       kiln project open <project>               open the coordinator's terminal
       kiln project spawn <project> <agent|auto> [kiln msg spawn options] -- <prompt>
                                  start a thread that knows the project's goal, instructions and memory
       kiln project remember <project> <note>    add a note every later thread starts with
       kiln project brief <project>              print what a coordinator starts with`;

export async function runProjectCli(args: string[]): Promise<number> {
  const [command, name, ...rest] = args;
  const settings = loadSettings();
  if (command === "list" && (name === undefined || (name === "--json" && !rest.length))) {
    if (name) console.log(JSON.stringify(settings.projects, null, 2));
    else if (!settings.projects.length) console.log("no projects; add a [[projects]] entry to config.toml");
    else
      for (const { name, dir, goal } of settings.projects)
        console.log([name, tilde(dir), goal ?? ""].join("  ").trim());
    return 0;
  }
  if (!name || !["show", "send", "open", "spawn", "remember", "brief"].includes(command ?? "")) throw new Error(usage);
  const project = findProject(settings, name);
  switch (command) {
    case "show": {
      if (rest.length > 1 || (rest[0] !== undefined && rest[0] !== "--json")) break;
      const found = await overview(project);
      if (rest[0]) {
        console.log(JSON.stringify(found, null, 2));
        return 0;
      }
      console.log(`${found.project}  ${tilde(found.directory)}`);
      if (found.goal) console.log(`goal: ${found.goal}`);
      console.log(
        `coordinator: ${found.coordinator ? `${found.coordinator.name}  ${found.coordinator.state}` : "not started"}`,
      );
      if (!found.threads.length) console.log("no threads");
      for (const thread of found.threads)
        console.log(
          [
            thread.state === "waiting" ? "needs input" : thread.state,
            thread.name,
            thread.title,
            thread.directory ? tilde(thread.directory) : "",
          ]
            .filter(Boolean)
            .join("  "),
        );
      return 0;
    }
    case "send": {
      const fresh = rest[0] === "--fresh";
      const [text, ...extra] = fresh ? rest.slice(1) : rest;
      if (text === undefined || extra.length) break;
      const body = (text === "-" ? await Bun.stdin.text() : text).trim();
      if (!body) throw new Error("the message is empty");
      const sent = await sendToProject(project, body, callerIdentity() ?? terminal, { fresh });
      console.log(
        `${sent.coordinator}: ${sent.started ? "started with it" : sent.delivered ? "delivered" : `queued; ${sent.reason}`}`,
      );
      return 0;
    }
    case "open": {
      if (rest.length) break;
      const { coordinator } = await overview(project);
      if (!coordinator || coordinator.state === "ended")
        throw new Error(`${name} has no coordinator running; start it with kiln project send ${name} "<work>"`);
      return runAttachCli([coordinator.name]);
    }
    case "spawn":
      console.log(await spawnThread(project, threadRequest(project, rest, settings)));
      return 0;
    case "remember":
      if (rest.length !== 1 || rest[0] === undefined) break;
      remember(project, rest[0]);
      console.log(`noted in ${tilde(project.memory)}`);
      return 0;
    case "brief":
      if (rest.length) break;
      console.log(coordinatorBrief(project));
      return 0;
  }
  throw new Error(usage);
}
