import { type Color, type Frame, inset, type Key, paint, text } from "tui";
import { nextDue, parseCron } from "./cron";
import {
  findProject,
  type Overview,
  overviewOf,
  type Project,
  remember,
  sendToProject,
  spawnThread,
  type Thread,
} from "./projects";
import {
  isPaused,
  nextRun,
  pauseSchedule,
  type Run,
  resumeSchedule,
  runsHere,
  runsOf,
  type Schedule,
  schedulerRunning,
} from "./schedules";
import { type Session, sessionIdentity } from "./sessions";
import { addToSettings, type Settings } from "./settings";
import { kilnCommand } from "./setup";
import { age, color, displayWidth, fit, fitHints, padToWidth, shifted, tilde, typed, untilde } from "./tui";

type Props = {
  getSessions: () => readonly Session[];
  getSettings: () => Settings;
  reloadSettings: () => Promise<void>;
  editSettings: () => Promise<void>;
  open: (session: Session) => Promise<void>;
  close: (session: Session) => Promise<void>;
  /** Send a running session a message; returns what to tell the person. */
  message: (to: Session, body: string) => string;
  refreshSessions: () => Promise<void>;
  onNotice: (message: string) => void;
  onBack: () => void;
  redraw: () => void;
  send?: typeof sendToProject;
  spawn?: typeof spawnThread;
  run?: (schedule: Schedule) => Promise<void>;
};

type ScheduleRow = {
  kind: "schedule";
  key: string;
  schedule: Schedule;
  paused: boolean;
  next: number | undefined;
  runs: Run[];
};
type Row =
  | { kind: "project"; key: string; project: Project; found: Overview }
  | { kind: "thread"; key: string; project: Project; thread: Thread }
  | ScheduleRow;

type Field = {
  label: string;
  value: string;
  /** Why a value cannot be used, or nothing when it can. */
  refuse?: (value: string) => string | undefined;
  optional?: boolean;
};
type Form = { title: string; fields: Field[]; at: number; submit: (values: string[]) => Promise<void> };

type Segment = { text: string; fg: Color; bold?: boolean };
type Line = { segments: Segment[]; row?: Row };

const states: Record<Thread["state"], { label: string; fg: Color; bold?: boolean }> = {
  waiting: { label: "● needs input", fg: color.yellow, bold: true },
  working: { label: "working", fg: color.fgDim },
  idle: { label: "● ready", fg: color.ready, bold: true },
  unknown: { label: "unknown", fg: color.comment },
  ended: { label: "ended", fg: color.comment },
};
const runColor: Record<Run["state"], Color> = {
  starting: color.fgDim,
  running: color.fgDim,
  done: color.green,
  skipped: color.comment,
  failed: color.red,
  interrupted: color.peach,
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The time alone for today, else with its weekday, else with its date. */
export function clock(at: number, now: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date(now).toDateString()) return time;
  if (Math.abs(at - now) < 6 * 86_400_000) return `${date.toLocaleDateString("en-GB", { weekday: "short" })} ${time}`;
  return `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${time}`;
}

/** Run it in a kiln of its own, so closing the TUI does not end a scheduled command. */
async function runApart(schedule: Schedule): Promise<void> {
  const child = Bun.spawn([...kilnCommand(), "schedule", "run", schedule.name], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
  await child.exited;
}

/** Every project with its coordinator and threads, and every schedule with its next and last runs. */
export function createProjectsView({
  getSessions,
  getSettings,
  reloadSettings,
  editSettings,
  open,
  close,
  message,
  refreshSessions,
  onNotice,
  onBack,
  redraw,
  send = sendToProject,
  spawn = spawnThread,
  run = runApart,
}: Props) {
  let rows: Row[] = [];
  let selected = "";
  let at = 0;
  let form: Form | undefined;
  let refused = "";
  let confirm: { question: string; act: () => Promise<void> } | undefined;
  let opened: ReadonlySet<string> = new Set();
  let looking = true;

  /** Read the state behind the rows: once per session refresh and after each action, not on every draw. */
  function refresh() {
    try {
      const settings = getSettings();
      const sessions = getSessions();
      looking = schedulerRunning();
      rows = [
        ...settings.projects.flatMap((project): Row[] => {
          const key = `project:${project.name}`;
          const found = overviewOf(project, sessions);
          return [
            { kind: "project", key, project, found },
            ...found.threads
              .filter((thread) => thread.state !== "ended" || opened.has(key))
              .map((thread): Row => ({ kind: "thread", key: `${key}:${thread.name}`, project, thread })),
          ];
        }),
        ...settings.schedules.map(
          (schedule): Row => ({
            kind: "schedule",
            key: `schedule:${schedule.name}`,
            schedule,
            paused: isPaused(schedule),
            next: nextRun(schedule),
            runs: runsOf(schedule.name).slice(0, 6),
          }),
        ),
      ];
    } catch (error) {
      onNotice(errorText(error));
    }
    const found = rows.findIndex((row) => row.key === selected);
    select(found < 0 ? at : found);
  }

  function select(index: number) {
    at = Math.max(0, Math.min(index, rows.length - 1));
    selected = rows[at]?.key ?? "";
  }

  function act(action: () => Promise<unknown>, doing?: string) {
    if (doing) onNotice(doing);
    void action()
      .catch((error: unknown) => onNotice(errorText(error)))
      .finally(() => {
        refresh();
        redraw();
      });
  }

  const sessionOf = (name: string | undefined) =>
    getSessions().find((session) => !session.remote && sessionIdentity(session) === name);

  /** The running session a row stands for: a project's coordinator or a thread. */
  const rowSession = (row: Row | undefined): Session | undefined => {
    switch (row?.kind) {
      case "project":
        return sessionOf(row.found.coordinator?.name);
      case "thread":
        return sessionOf(row.thread.name);
      case "schedule":
        return sessionOf(row.runs.find((item) => item.session)?.session);
      case undefined:
        return undefined;
    }
  };

  const ask = (title: string, fields: Field[], submit: Form["submit"]) => {
    refused = "";
    form = { title, fields, at: 0, submit };
  };

  const freeName = (names: readonly { name: string }[]) => (value: string) =>
    !/^\w[\w.-]*$/.test(value)
      ? 'letters, digits, ".", "_" and "-" only'
      : names.some((item) => item.name === value)
        ? "that name is taken"
        : undefined;

  const directory: Field = {
    label: "directory",
    value: tilde(process.cwd()),
    refuse: (value) => (/^[~/]/.test(value) ? undefined : 'start it with "/" or "~"'),
  };

  function newProject() {
    ask(
      "new project",
      [
        { label: "name", value: "", refuse: freeName(getSettings().projects) },
        { ...directory },
        { label: "goal", value: "", optional: true },
      ],
      async ([name = "", dir = "", goal = ""]) => {
        addToSettings("projects", { name, dir, ...(goal ? { goal } : {}) });
        await reloadSettings();
        selected = `project:${name}`;
        onNotice(`added ${name} to config.toml; press a to give it work`);
      },
    );
  }

  /** A schedule made on a project's row is work for that project; elsewhere it starts a session of its own. */
  function newSchedule(project: Project | undefined) {
    ask(
      project ? `new schedule for ${project.name}` : "new schedule",
      [
        { label: "name", value: "", refuse: freeName(getSettings().schedules) },
        {
          label: "at (minute hour day month weekday)",
          value: "",
          refuse: (value) => {
            try {
              parseCron(value);
              return undefined;
            } catch (error) {
              return errorText(error);
            }
          },
        },
        ...(project ? [] : [{ ...directory }]),
        { label: "prompt", value: "" },
      ],
      async (values) => {
        const [name = "", when = ""] = values;
        const prompt = values.at(-1) ?? "";
        addToSettings("schedules", {
          name,
          at: when,
          ...(project ? { project: project.name } : { dir: values[2] ?? "" }),
          prompt,
        });
        await reloadSettings();
        selected = `schedule:${name}`;
        const next = nextDue(parseCron(when), Date.now());
        onNotice(`added ${name} to config.toml; first runs ${next ? clock(next, Date.now()) : "never"}`);
      },
    );
  }

  function formKeys(current: Form, key: Key) {
    const field = current.fields[current.at];
    if (!field) return;
    const name = key.base;
    refused = "";
    if (key.name === "paste") field.value += key.text.replace(/[\r\n]+/g, " ");
    else if (name === "escape") form = undefined;
    else if (name === "backspace") field.value = [...field.value].slice(0, -1).join("");
    else if (name === "up" || (name === "tab" && key.shift)) current.at = Math.max(0, current.at - 1);
    else if (name === "enter" || name === "tab" || name === "down") {
      const value = field.value.trim();
      const why = value ? field.refuse?.(value) : field.optional ? undefined : `${field.label} is needed`;
      if (why) refused = why;
      else if (current.at < current.fields.length - 1) current.at++;
      else if (name === "enter") {
        form = undefined;
        act(() => current.submit(current.fields.map((item) => item.value.trim())));
      }
    } else field.value += typed(key) ?? "";
  }

  function keys(key: Key): boolean {
    const name = key.base;
    if (form) {
      formKeys(form, key);
      return true;
    }
    if (key.name === "paste") return false;
    if (confirm) {
      const { act: accepted } = confirm;
      confirm = undefined;
      if (name === "y" && !key.ctrl && !key.alt) act(accepted);
      return true;
    }
    if (key.ctrl || key.alt) {
      if (key.ctrl && name === "d") select(at + 10);
      if (key.ctrl && name === "u") select(at - 10);
      return true;
    }
    const row = rows[at];
    const session = rowSession(row);
    const project = row && row.kind !== "schedule" ? row.project : undefined;
    switch (name) {
      case "escape":
      case "q":
        onBack();
        break;
      case "j":
      case "down":
        select(at + 1);
        break;
      case "k":
      case "up":
        select(at - 1);
        break;
      case "g":
        select(shifted(key) ? rows.length - 1 : 0);
        break;
      case "space":
      case "left":
      case "right": {
        const owner = project ? `project:${project.name}` : row?.key;
        if (!owner) break;
        const next = new Set(opened);
        if (name === "left" || next.has(owner)) next.delete(owner);
        else next.add(owner);
        opened = next;
        refresh();
        break;
      }
      case "enter":
        if (session) act(() => open(session));
        else if (row?.kind === "project") onNotice("its coordinator is not running; press a to give it work");
        else if (row?.kind === "thread") onNotice("this thread has ended");
        else if (row) onNotice("no session of this schedule is running");
        break;
      case "a":
        if (row?.kind === "thread") {
          if (!session) onNotice("this thread has ended");
          else
            ask(
              `message to ${row.thread.title || row.thread.name}`,
              [{ label: "text", value: "" }],
              async ([body = ""]) => onNotice(message(session, body)),
            );
        } else if (project)
          ask(`work for ${project.name}`, [{ label: "work", value: "" }], async ([work = ""]) => {
            onNotice(session ? "sending…" : `starting ${project.name}'s coordinator…`);
            const sent = await send(findProject(getSettings(), project.name), work);
            await refreshSessions();
            onNotice(
              sent.started
                ? `started ${sent.coordinator} with it`
                : sent.delivered
                  ? `sent to ${sent.coordinator}`
                  : `queued for ${sent.coordinator}: ${sent.reason}`,
            );
          });
        break;
      case "t":
        if (project)
          ask(
            `new thread in ${project.name}`,
            [
              { label: "title", value: "" },
              { ...directory, value: tilde(project.dir) },
              { label: "brief", value: "" },
            ],
            async ([title = "", dir = "", prompt = ""]) => {
              onNotice(`starting ${title}…`);
              const started = await spawn(findProject(getSettings(), project.name), {
                agent: "auto",
                dir: untilde(dir),
                title,
                prompt,
              });
              await refreshSessions();
              onNotice(`started ${started}`);
            },
          );
        break;
      case "m":
        if (project)
          ask(`note for ${project.name}`, [{ label: "note", value: "" }], async ([note = ""]) => {
            remember(project, note);
            onNotice(`noted in ${tilde(project.memory)}`);
          });
        break;
      case "n":
        if (shifted(key)) newSchedule(project);
        else newProject();
        break;
      case "r":
        if (row?.kind === "schedule") {
          const { schedule } = row;
          if (!runsHere(schedule)) onNotice(`${schedule.name} runs on ${schedule.computer}`);
          else
            confirm = {
              question: `run ${schedule.name} now? y confirms`,
              act: async () => {
                onNotice(`running ${schedule.name}…`);
                await run(schedule);
                await refreshSessions();
                const last = runsOf(schedule.name)[0];
                onNotice(`${schedule.name}: ${last ? describe(last) : "did not start"}`);
              },
            };
        } else act(refreshSessions);
        break;
      case "p":
        if (row?.kind === "schedule")
          act(async () => {
            if (row.paused) resumeSchedule(row.schedule);
            else pauseSchedule(row.schedule);
            onNotice(`${row.schedule.name} ${row.paused ? "resumed" : "paused"}`);
          });
        break;
      case "x":
        if (!session) onNotice("no running session to close here");
        else
          confirm = {
            question: `close ${row?.kind === "project" ? `${row.project.name}'s coordinator` : session.title || sessionIdentity(session)}? y confirms`,
            act: () => close(session),
          };
        break;
      case "s":
        act(editSettings);
        break;
    }
    return true;
  }

  const describe = (item: Run) => [item.state, (item.detail ?? "").split("\n")[0]].filter(Boolean).join(": ");

  function lines(width: number, now: number): Line[] {
    const projects = rows.filter((row) => row.kind !== "schedule");
    const schedules = rows.filter((row) => row.kind === "schedule");
    const label = (row: Row) =>
      row.kind === "project"
        ? row.project.name
        : row.kind === "thread"
          ? `↳ ${row.thread.title || row.thread.name}`
          : row.schedule.name;
    const nameWidth = Math.min(
      Math.max(12, ...rows.map((row) => displayWidth(label(row)) + 2)),
      Math.max(12, Math.floor(width * 0.4)),
    );
    const name = (row: Row, fg: Color): Segment => ({
      text: padToWidth(fit(label(row), nameWidth - 1, "end"), nameWidth),
      fg: row.key === selected ? color.peach : fg,
    });
    const state = (value: Thread["state"]): Segment => ({ ...states[value], text: states[value].label.padEnd(15) });
    const heading = (value: string): Line => ({ segments: [{ text: value, fg: color.orange, bold: true }] });
    const out: Line[] = [heading("projects")];
    if (!projects.length) out.push({ segments: [{ text: "  none · n adds one", fg: color.comment }] });
    for (const row of projects) {
      if (row.kind === "thread") {
        out.push({
          row,
          segments: [
            name(row, color.fgDim),
            state(row.thread.state),
            { text: row.thread.directory ? tilde(row.thread.directory) : "", fg: color.comment },
          ],
        });
        continue;
      }
      if (row.kind !== "project") continue;
      const { coordinator, threads, maxThreads, goal } = row.found;
      const busy = threads.filter((thread) => thread.state !== "idle" && thread.state !== "ended").length;
      out.push({
        row,
        segments: [
          name(row, color.fg),
          coordinator && coordinator.state !== "ended"
            ? state(coordinator.state)
            : { text: "not running".padEnd(15), fg: color.comment },
          { text: `${busy}/${maxThreads} busy`.padEnd(11), fg: busy >= maxThreads ? color.yellow : color.fgDim },
          { text: goal ?? "", fg: color.comment },
        ],
      });
    }
    out.push({ segments: [] }, heading("schedules"));
    if (!schedules.length) out.push({ segments: [{ text: "  none · N adds one", fg: color.comment }] });
    for (const row of schedules) {
      const last = row.runs[0];
      const next = row.paused
        ? "paused"
        : !runsHere(row.schedule)
          ? `on ${row.schedule.computer}`
          : row.next === undefined
            ? "never"
            : `next ${clock(row.next, now)}`;
      out.push({
        row,
        segments: [
          name(row, color.fg),
          { text: padToWidth(fit(next, 17, "end"), 18), fg: row.paused ? color.comment : color.fgDim },
          ...(last
            ? [
                { text: `${age(last.startedAt, now)} ago `, fg: color.comment },
                { text: describe(last), fg: runColor[last.state] },
              ]
            : [{ text: "not run yet", fg: color.comment }]),
        ],
      });
      if (opened.has(row.key))
        for (const item of row.runs)
          out.push({
            segments: [
              { text: `    ${clock(item.startedAt, now).padEnd(14)}`, fg: color.comment },
              { text: describe(item), fg: runColor[item.state] },
            ],
          });
    }
    return out;
  }

  /** What the selected row is, in the line above the hints. */
  function detail(row: Row | undefined): string {
    switch (row?.kind) {
      case "project":
        return `${tilde(row.project.dir)} · ${row.found.coordinator?.name ?? "coordinator not started"} · memory ${tilde(row.project.memory)}`;
      case "thread":
        return row.thread.name;
      case "schedule": {
        const { work, at: when } = row.schedule;
        const what =
          work.kind === "command"
            ? work.command.map(tilde).join(" ")
            : work.kind === "project"
              ? `${work.project}: ${work.prompt}`
              : `${work.agent} in ${tilde(work.dir)}: ${work.prompt}`;
        return `${when} · ${what}`;
      }
      case undefined:
        return "";
    }
  }

  function hints(row: Row | undefined, width: number): string {
    const own: Record<Row["kind"], string[]> = {
      project: ["enter open", "a give work", "t thread", "m note", "x close"],
      thread: ["enter open", "a message", "x close"],
      schedule: [
        "r run now",
        row?.kind === "schedule" && row.paused ? "p resume" : "p pause",
        "enter open",
        "space runs",
      ],
    };
    const shown = [...(row ? own[row.kind] : []), "n project", "N schedule", "s settings", "q back"];
    return fitHints(shown, ["q back", ...shown.filter((hint) => hint !== "q back")], width);
  }

  function view(frame: Frame, notice: string, problem: string) {
    const area = inset(frame.rect, [0, 1]);
    const now = Date.now();
    paint(frame, frame.rect, { bg: color.bg });
    const waiting = rows.filter(
      (row) =>
        (row.kind === "thread" && row.thread.state === "waiting") ||
        (row.kind === "project" && row.found.coordinator?.state === "waiting"),
    ).length;
    let x = text(frame, area.x, 0, "kiln projects", { fg: color.fgBright, bold: true }, area);
    if (waiting) x = text(frame, x, 0, ` · ${waiting} need input`, { fg: color.yellow }, area);
    const warning =
      problem ||
      (looking || !rows.some((row) => row.kind === "schedule")
        ? ""
        : "kiln serve is not running, so no schedule starts");
    if (warning)
      text(frame, x, 0, fit(` · ${warning}`, Math.max(1, area.x + area.columns - x), "end"), { fg: color.peach }, area);

    const footer = form ? form.fields.length + 2 : 2;
    const page = Math.max(1, area.rows - 1 - footer);
    const all = lines(area.columns - 2, now);
    const active = all.findIndex((line) => line.row && line.row.key === selected);
    const top = Math.max(0, Math.min(active - Math.floor(page / 2), all.length - page));
    for (const [index, line] of all.slice(top, top + page).entries()) {
      const y = 1 + index;
      const isActive = active === top + index;
      const bg = isActive ? color.bg2 : color.bg;
      if (isActive) paint(frame, { ...area, y, rows: 1 }, { bg });
      let column = area.x;
      if (line.row) column = text(frame, column, y, isActive ? "› " : "  ", { fg: color.peach, bg }, area);
      for (const { text: value, fg, bold } of line.segments) {
        const room = area.x + area.columns - column;
        if (room > 0 && value) column = text(frame, column, y, fit(value, room, "end"), { fg, bg, bold }, area);
      }
    }

    let y = area.rows - footer;
    const write = (value: string, fg: Color) => text(frame, area.x, y++, value, { fg }, area);
    if (form) {
      write(fit(form.title, area.columns, "end"), color.fgBright);
      for (const [index, field] of form.fields.entries()) {
        const prefix = `${index === form.at ? "› " : "  "}${field.label}: `;
        const cursor = index === form.at ? "▏" : "";
        write(
          `${prefix}${fit(field.value + cursor, Math.max(1, area.columns - displayWidth(prefix)), "start")}`,
          index === form.at ? color.peach : color.fgDim,
        );
      }
      write(
        fit(refused || "enter next, then save · shift+tab back · esc cancel", area.columns, "end"),
        refused ? color.red : color.comment,
      );
      return;
    }
    write(fit(detail(rows[at]), area.columns, "end"), color.comment);
    const question = confirm?.question ?? notice;
    write(
      question ? fit(question, area.columns, "end") : hints(rows[at], area.columns),
      question ? color.peach : color.comment,
    );
  }

  refresh();
  return { view, keys, refresh };
}
