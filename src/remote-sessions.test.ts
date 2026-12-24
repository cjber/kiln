import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineTime } from "./offline-time";
import type { Remote } from "./remotes";
import { sessionComputer, sessionRows, sessionTitle } from "./session-list";
import { answersTo, discovery, sessionIdentity, sessionParents } from "./sessions";

const stateHome = process.env.XDG_STATE_HOME;
const state = mkdtempSync(join(tmpdir(), "kiln-remote-state-"));
beforeAll(() => {
  process.env.XDG_STATE_HOME = state;
});
afterAll(() => {
  if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = stateHome;
  rmSync(state, { recursive: true, force: true });
});

test("a device slow to list its sessions keeps their last statuses and does not hold up the list", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "kiln-slow-remote-"));
  try {
    const transport = join(fixture, "transport.ts");
    const rows = join(fixture, "rows.json");
    const slow = join(fixture, "slow");
    writeFileSync(
      transport,
      `import { existsSync } from "node:fs";
while (existsSync(${JSON.stringify(slow)})) await Bun.sleep(20);
process.stdout.write(await Bun.file(${JSON.stringify(rows)}).text());
`,
    );
    const row = { name: "codex:one", agent: "codex", cwd: "/p", repository: "/p", startedAt: 1, activity: "working" };
    writeFileSync(rows, JSON.stringify([row]));
    writeFileSync(slow, "");
    const remote: Remote = {
      name: "work",
      device: "work",
      paths: [],
      remoteRoot: "",
      transport: [process.execPath, transport],
    };
    const discover = discovery(0, 50);
    const read = async () => {
      const found = await discover({ kitty: false, remotes: [remote] });
      return {
        ...found,
        activity: found.sessions.filter((session) => session.remote).map((session) => session.activity),
      };
    };
    const first = await read();
    expect(first.activity).toEqual([]);
    expect(first.problem).toContain("work is slow to answer");

    rmSync(slow);
    let answered = await read();
    for (let tries = 0; !answered.activity.length && tries < 100; tries++) answered = await read();
    expect(answered.activity).toEqual(["working"]);

    writeFileSync(slow, "");
    writeFileSync(rows, JSON.stringify([{ ...row, activity: "idle" }]));
    // The read already under way may have answered before the device slowed down, so read past it.
    await read();
    const kept = await read();
    expect(kept.activity).toEqual(["working"]);
    expect(kept.stale).toBe(false);

    // A kiln opened now has read nothing yet, and shows what the device last gave.
    const opened = await discovery(0, 50)({ kitty: false, remotes: [remote] });
    expect(opened.sessions.filter((session) => session.remote).map((session) => session.activity)).toEqual(["working"]);
    expect(opened.problem).toContain("work is slow to answer; showing its last list");
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}, 20_000);

test("device discovery scopes identities and retains only the failing device's last rows", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "kiln-remote-sessions-"));
  try {
    const transport = join(fixture, "transport.ts");
    writeFileSync(
      transport,
      `const [device, separator, command, subcommand, flag] = Bun.argv.slice(2);
if (separator !== "--" || command !== "kiln" || subcommand !== "sessions" || flag !== "--json") process.exit(2);
process.stdout.write(await Bun.file(new URL(device + ".json", import.meta.url)).text());
`,
    );
    const device = (name: string): Remote => ({
      name,
      device: name,
      paths: ["/local"],
      remoteRoot: "/device",
      transport: [process.execPath, transport],
    });
    const parent = {
      name: "codex:shared",
      id: "shared",
      agent: "codex",
      title: "Read logs",
      cwd: "/device/project",
      repository: "/device/project",
      startedAt: 1,
      activity: "idle",
      pid: 123,
      aliases: ["codex:123:1"],
    };
    const child = { ...parent, name: "codex:child", id: "child", parent: parent.name, activity: "working" };
    const first = join(fixture, "first.json");
    const second = join(fixture, "second.json");
    writeFileSync(first, JSON.stringify([parent, child]));
    writeFileSync(second, JSON.stringify([{ ...parent, activity: "unrecognized" }]));

    const discover = discovery(0);
    const options = { kitty: false, remotes: [device("first"), device("second")] };
    const remoteRows = (sessions: Awaited<ReturnType<typeof discover>>["sessions"]) =>
      sessions.filter((row) => row.remote);
    const initial = await discover(options);
    const rows = remoteRows(initial.sessions);
    expect(rows.map(sessionIdentity)).toEqual(["first/codex:shared", "first/codex:child", "second/codex:shared"]);
    const [parentRow, childRow] = rows;
    if (!parentRow || !childRow) throw new Error("expected a parent and child session");
    expect(sessionParents(rows).get(childRow)).toBe(parentRow);
    expect(answersTo(parentRow, "first/codex:123:1")).toBe(true);
    expect(answersTo(parentRow, "second/codex:123:1")).toBe(false);
    expect(rows.map((row) => [row.activity, row.pid])).toEqual([
      ["idle", undefined],
      ["working", undefined],
      [undefined, undefined],
    ]);
    expect(sessionTitle(parentRow)).toBe("Read logs");
    expect(sessionComputer(parentRow)).toBe("first");
    const groups = sessionRows(rows, "project", "", new Set()).filter((row) => row.kind === "header");
    expect(groups).toHaveLength(2);

    writeFileSync(first, "transport failure");
    writeFileSync(second, JSON.stringify([{ ...parent, activity: "waiting" }]));
    const refreshed = await discover(options);
    expect(refreshed.stale).toBe(true);
    expect(refreshed.problem).toContain("first unavailable");
    const activities = (found: typeof refreshed) =>
      remoteRows(found.sessions).map((row) => [sessionIdentity(row), row.activity]);
    expect(activities(refreshed)).toEqual([
      ["first/codex:shared", "idle"],
      ["first/codex:child", "working"],
      ["second/codex:shared", "waiting"],
    ]);

    setSystemTime(new Date(Date.now() + 10 * 60_000));
    expect(activities(await discover(options))).toEqual([
      ["first/codex:shared", undefined],
      ["first/codex:child", undefined],
      ["second/codex:shared", "waiting"],
    ]);
  } finally {
    setSystemTime();
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("a device that cannot be reached goes offline after five minutes with when it last answered, then recovers", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "kiln-offline-remote-"));
  const start = Date.parse("2026-12-23T10:00:00Z");
  try {
    setSystemTime(new Date(start));
    const transport = join(fixture, "transport.ts");
    const rows = join(fixture, "rows.json");
    const unreachable = join(fixture, "unreachable");
    writeFileSync(
      transport,
      `import { existsSync } from "node:fs";
if (existsSync(${JSON.stringify(unreachable)})) {
  console.error("ssh: connect to host offline-box port 22: Connection refused");
  process.exit(255);
}
process.stdout.write(await Bun.file(${JSON.stringify(rows)}).text());
`,
    );
    const row = {
      name: "codex:one",
      agent: "codex",
      cwd: "/p",
      repository: "/p",
      startedAt: 1,
      activity: "working",
      turnEnded: true,
    };
    writeFileSync(rows, JSON.stringify([row]));
    const remote: Remote = {
      name: "offline-box",
      device: "offline-box",
      paths: [],
      remoteRoot: "",
      transport: [process.execPath, transport],
    };
    const discover = discovery(0, 50);
    const read = async () => {
      const found = await discover({ kitty: false, remotes: [remote] });
      return { ...found, rows: found.sessions.filter((session) => session.remote) };
    };
    const first = await read();
    expect(first.problem).toBe("");
    expect(first.rows.map((session) => [session.activity, session.turnEnded])).toEqual([["working", true]]);
    expect(first.rows[0]?.remote?.offlineSince).toBeUndefined();

    writeFileSync(unreachable, "");
    const failing = await read();
    expect(failing.problem).toBe("offline-box unavailable; showing the last successful list");
    expect(failing.rows.map((session) => session.activity)).toEqual(["working"]);
    expect(failing.rows[0]?.remote?.offlineSince).toBeUndefined();

    const afterFiveMinutes = start + 5 * 60_000;
    setSystemTime(new Date(afterFiveMinutes));
    const offline = await read();
    expect(offline.problem).toBe(
      `offline-box offline since ${offlineTime(start, afterFiveMinutes)}; showing its last list`,
    );
    expect(
      offline.rows.map((session) => ({
        activity: session.activity,
        turnEnded: session.turnEnded,
        offlineSince: session.remote?.offlineSince,
      })),
    ).toEqual([{ activity: undefined, turnEnded: undefined, offlineSince: start }]);

    rmSync(unreachable);
    writeFileSync(rows, JSON.stringify([{ ...row, activity: "idle", turnEnded: false }]));
    setSystemTime(new Date(afterFiveMinutes + 1_000));
    const recovered = await read();
    expect(recovered.problem).toBe("");
    expect(recovered.rows.map((session) => session.activity)).toEqual(["idle"]);
    expect(recovered.rows[0]?.remote?.offlineSince).toBeUndefined();
  } finally {
    setSystemTime();
    rmSync(fixture, { recursive: true, force: true });
  }
}, 20_000);

test("a device that answers with a broken list keeps rows unknown instead of offline", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "kiln-broken-remote-"));
  const start = Date.parse("2026-12-23T10:00:00Z");
  try {
    setSystemTime(new Date(start));
    const transport = join(fixture, "transport.ts");
    const rows = join(fixture, "rows.json");
    writeFileSync(transport, `process.stdout.write(await Bun.file(${JSON.stringify(rows)}).text());\n`);
    const row = { name: "codex:one", agent: "codex", cwd: "/p", repository: "/p", startedAt: 1, activity: "working" };
    writeFileSync(rows, JSON.stringify([row]));
    const remote: Remote = {
      name: "broken-box",
      device: "broken-box",
      paths: [],
      remoteRoot: "",
      transport: [process.execPath, transport],
    };
    const discover = discovery(0, 50);
    const read = async () => {
      const found = await discover({ kitty: false, remotes: [remote] });
      return { ...found, rows: found.sessions.filter((session) => session.remote) };
    };
    const first = await read();
    expect(first.rows.map((session) => session.activity)).toEqual(["working"]);

    writeFileSync(rows, "not a session list");
    setSystemTime(new Date(start + 5 * 60_000));
    const broken = await read();
    expect(broken.problem).toBe("broken-box unavailable; showing the last successful list");
    expect(broken.problem).not.toContain("offline");
    expect(
      broken.rows.map((session) => ({ activity: session.activity, offlineSince: session.remote?.offlineSince })),
    ).toEqual([{ activity: undefined, offlineSince: undefined }]);
  } finally {
    setSystemTime();
    rmSync(fixture, { recursive: true, force: true });
  }
}, 20_000);
