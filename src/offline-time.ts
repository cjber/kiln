/** The local time a computer last answered: `22:15` today, or `23 Dec 22:15` on another day. */
export function offlineTime(at: number, now = Date.now()): string {
  const then = new Date(at);
  const time = then.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (then.toDateString() === new Date(now).toDateString()) return time;
  return `${then.getDate()} ${then.toLocaleDateString("en-GB", { month: "short" })} ${time}`;
}
