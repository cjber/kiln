/** The minutes a five-field cron expression names, in this computer's local time. */
export type Cron = {
  minutes: number[];
  hours: number[];
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** cron's own rule: with both day fields restricted, a day matching either one is due. */
  eitherDay: boolean;
};

const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const weekdayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function field(text: string, name: string, min: number, max: number, names: readonly string[] = []): number[] {
  const bad = () => new Error(`"${text}" is not a cron ${name} (${min} to ${max})`);
  const number = (value: string): number => {
    const named = names.indexOf(value.toLowerCase());
    if (named >= 0) return named + min;
    if (!/^\d{1,2}$/.test(value)) throw bad();
    return Number(value);
  };
  const found = new Set<number>();
  for (const part of text.split(",")) {
    const [range = "", step, ...rest] = part.split("/");
    const every = step === undefined ? 1 : Number(step);
    if (rest.length || (step !== undefined && !/^\d{1,2}$/.test(step)) || every < 1) throw bad();
    const ends = range === "*" ? [min, max] : range.split("-").map(number);
    const [from, to = step === undefined ? from : max] = ends;
    if (from === undefined || to === undefined || ends.length > 2 || from < min || to > max || from > to) throw bad();
    for (let value = from; value <= to; value += every) found.add(value);
  }
  return [...found].sort((left, right) => left - right);
}

export function parseCron(expression: string): Cron {
  const fields = expression.trim().split(/\s+/);
  const [minute, hour, day, month, weekday] = fields;
  if (fields.length !== 5 || !minute || !hour || !day || !month || !weekday)
    throw new Error(`"${expression}" must have five fields: minute hour day month weekday`);
  const cron: Cron = {
    minutes: field(minute, "minute", 0, 59),
    hours: field(hour, "hour", 0, 23),
    days: new Set(field(day, "day", 1, 31)),
    months: new Set(field(month, "month", 1, 12, monthNames)),
    // 7 is Sunday too.
    weekdays: new Set(field(weekday, "weekday", 0, 7, weekdayNames).map((value) => value % 7)),
    eitherDay: !day.startsWith("*") && !weekday.startsWith("*"),
  };
  if (nextDue(cron, Date.now()) === undefined) throw new Error(`"${expression}" names a date that never comes`);
  return cron;
}

/** Eight years holds every date that exists, 29 February across a skipped leap year included. */
const longestDays = 8 * 366;

/**
 * Every due time of one local day, in order. A time the clocks skip in spring is due at the time it becomes, so a daily
 * run is never lost, and one they repeat in autumn is due once.
 */
function dueOn(cron: Cron, year: number, month: number, day: number): number[] {
  const date = new Date(year, month, day);
  if (!cron.months.has(date.getMonth() + 1)) return [];
  const byDay = cron.days.has(date.getDate());
  const byWeekday = cron.weekdays.has(date.getDay());
  if (cron.eitherDay ? !byDay && !byWeekday : !byDay || !byWeekday) return [];
  const times = cron.hours.flatMap((hour) =>
    cron.minutes.map((minute) => new Date(year, month, day, hour, minute).getTime()),
  );
  return [...new Set(times)].sort((left, right) => left - right);
}

/** The first due time after `now`. */
export function nextDue(cron: Cron, now: number): number | undefined {
  const start = new Date(now);
  for (let offset = 0; offset <= longestDays; offset++) {
    const due = dueOn(cron, start.getFullYear(), start.getMonth(), start.getDate() + offset).find((at) => at > now);
    if (due !== undefined) return due;
  }
}

/** The latest due time after `since` and no later than `now`: however many were missed, only one is made up. */
export function lastDue(cron: Cron, since: number, now: number): number | undefined {
  const start = new Date(now);
  for (let offset = 0; offset <= longestDays; offset++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() - offset + 1).getTime();
    if (day <= since) return undefined;
    const due = dueOn(cron, start.getFullYear(), start.getMonth(), start.getDate() - offset).findLast(
      (at) => at <= now,
    );
    if (due !== undefined) return due > since ? due : undefined;
  }
}
