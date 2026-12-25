import {
  isPaused,
  nextRun,
  pauseSchedule,
  type Run,
  resumeSchedule,
  runSchedule,
  runsHere,
  runsOf,
  schedulerRunning,
} from "./schedules";
import { loadSettings } from "./settings";

const usage = `usage: kiln schedule list [--json]         when each schedule runs next, and how its last run went
       kiln schedule log <name> [--json]   its latest runs
       kiln schedule run <name> [--force]  run it now; --force skips its check and a run still going
       kiln schedule pause|resume <name>   stop and restart it without changing the settings file`;

const when = (at: number) => new Date(at).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
const firstLine = (text: string | undefined) => text?.split("\n")[0] ?? "";
const describe = (run: Run) => [run.state, run.session, firstLine(run.detail)].filter(Boolean).join("  ");

export async function runScheduleCli(args: string[]): Promise<number> {
  const [command, name, flag, ...extra] = args;
  const settings = loadSettings();
  if (command === "list" && (name === undefined || name === "--json") && flag === undefined) {
    const found = settings.schedules.map((schedule) => ({
      schedule,
      next: nextRun(schedule),
      last: runsOf(schedule.name)[0],
    }));
    const looking = schedulerRunning();
    if (name)
      console.log(
        JSON.stringify(
          found.map(({ schedule, next, last }) => ({
            name: schedule.name,
            at: schedule.at,
            computer: schedule.computer ?? null,
            here: runsHere(schedule),
            paused: isPaused(schedule),
            scheduler: looking,
            next: next ?? null,
            last: last ?? null,
          })),
          null,
          2,
        ),
      );
    else {
      if (!found.length) console.log("no schedules; add a [[schedules]] entry to config.toml");
      for (const { schedule, next, last } of found)
        console.log(
          [
            schedule.name,
            schedule.at,
            isPaused(schedule)
              ? "paused"
              : !runsHere(schedule)
                ? `runs on ${schedule.computer}`
                : `next ${next === undefined ? "never" : when(next)}`,
            last ? `last ${when(last.startedAt)} ${describe(last)}` : "not run yet",
          ].join("  "),
        );
      if (!looking && found.some(({ next }) => next !== undefined))
        console.error("kiln: kiln serve is not running, so no schedule starts; kiln setup installs it");
    }
    return 0;
  }
  if (!name || extra.length || !["log", "run", "pause", "resume"].includes(command ?? "")) throw new Error(usage);
  const schedule = settings.schedules.find((item) => item.name === name);
  if (!schedule) throw new Error(`no schedule "${name}"; run kiln schedule list`);
  if (command === "pause" || command === "resume") {
    if (flag !== undefined) throw new Error(usage);
    if (command === "pause") pauseSchedule(schedule);
    else resumeSchedule(schedule);
    console.log(`${name} ${command}d`);
    return 0;
  }
  if (command === "log") {
    if (flag !== undefined && flag !== "--json") throw new Error(usage);
    const runs = runsOf(name);
    if (flag) console.log(JSON.stringify(runs, null, 2));
    else if (!runs.length) console.log("not run yet");
    else for (const run of runs) console.log(`${when(run.startedAt)}  ${describe(run)}`);
    return 0;
  }
  if (flag !== undefined && flag !== "--force") throw new Error(usage);
  const run = await runSchedule(schedule, settings, { force: flag === "--force" });
  if (!run) throw new Error(`${name} is already starting`);
  console.log(describe(run));
  return run.state === "failed" ? 1 : 0;
}
