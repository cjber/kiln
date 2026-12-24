import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhShare } from "./gh-shared";
import { isNebulaRun, loadNebulaRuns, parseNebulaRuns, sharedNebulaRuns, withoutListedRuns } from "./nebula-runs";
import { sessionComputer, sessionRows } from "./session-list";
import type { Session } from "./sessions";

const run = {
  id: "rpc_1",
  device_run_id: "rpc_1",
  source: "device",
  status: "running",
  harness: "claude-code",
  agent: "Builder",
  device: "work-pc",
  workspace_id: "wsp_1",
  workspace: "Acme",
  channel: "ops",
  title: "Fix the build",
  step: "Running tests",
  url: "https://app.nebula.gg/workspace/wsp_1/channel/ops/thr_1",
  started_at: 1_000,
  updated_at: 2_000,
};
const parse = (...rows: object[]) => parseNebulaRuns(JSON.stringify(rows));
const print = (text: string, code = 0, stream = "stderr") => [
  process.execPath,
  "-e",
  `process.${stream}.write(${JSON.stringify(text)}); process.exitCode = ${code}`,
];

test("a run names its agent, computer, Channel and current step", () => {
  const [session] = parse(run);
  expect(session).toMatchObject({
    agent: "claude",
    activity: "working",
    startedAt: 1_000,
    lastActiveAt: 2_000,
    place: {
      kind: "cloud",
      id: "rpc_1",
      title: "Fix the build",
      url: run.url,
      nebula: { deviceRunId: "rpc_1", computer: "work-pc", group: "#ops", doing: "Builder · Running tests" },
    },
  });
});

test("a run on Nebula's own engine, or on a harness kiln has no name for, reads as Nebula", () => {
  const cloud = { ...run, id: "a", device_run_id: null, source: "cloud", device: null, harness: null, channel: null };
  const [own, other, asking] = parse(
    cloud,
    { ...run, id: "b", harness: "later-harness", device: null },
    { ...cloud, id: "c", status: "blocked", workspace: null, title: null },
  );
  if (!own || !other || !asking) throw new Error("expected three runs");
  expect([own.agent, other.agent]).toEqual(["nebula", "nebula"]);
  expect([own, other].map(sessionComputer)).toEqual(["cloud", "another pc"]);
  expect(own.place).toMatchObject({ nebula: { group: "Acme" } });
  expect(asking.activity).toBe("waiting");
  expect(asking.place).toMatchObject({ title: "Builder", nebula: { group: "Nebula" } });
});

test("runs in one Channel share a group, and the filter finds what a run is doing", () => {
  const rows = parse(run, { ...run, id: "rpc_2", device_run_id: "rpc_2", title: "Write the notes", step: "Reading" });
  const headers = sessionRows(rows, "project", "", new Set()).filter((row) => row.kind === "header");
  expect(headers.map((row) => row.name)).toEqual(["#ops"]);
  expect(sessionRows(rows, "project", "running tests", new Set()).filter((row) => row.kind === "session")).toHaveLength(
    1,
  );
});

test("Channels of the same name in two workspaces stay apart, and a step is one line", () => {
  const rows = parse(run, { ...run, id: "rpc_2", workspace_id: "wsp_2", workspace: "Other", step: "cat\n  notes" });
  expect(rows.map(({ place }) => place.kind === "cloud" && place.nebula?.group)).toEqual(["Acme #ops", "Other #ops"]);
  expect(rows[1]?.place).toMatchObject({ nebula: { doing: "Builder · cat notes" } });
});

test("only a plain https link is kept", () => {
  for (const url of ["javascript:alert(1)", "http://app.nebula.gg/x", "https://user@app.nebula.gg/x", null])
    expect(parse({ ...run, url })[0]?.place).toMatchObject({ url: undefined });
});

test("a run whose own session is listed is dropped, on this computer or a remote one", () => {
  const cloud = { ...run, id: "turn_1", device_run_id: null, source: "cloud" };
  const [listed, elsewhere, inCloud] = parse(run, { ...run, id: "rpc_2", device_run_id: "rpc_2" }, cloud);
  if (!listed || !elsewhere || !inCloud) throw new Error("expected three runs");
  const own: Session = {
    agent: "claude",
    id: "native",
    cwd: "/repo",
    startedAt: 1,
    nebulaRun: "rpc_1",
    place: { kind: "kiln", name: "a" },
  };
  expect(withoutListedRuns([own, listed, elsewhere, inCloud])).toEqual([own, elsewhere, inCloud]);
  const started: Session = { ...own, agent: "codex" };
  expect(withoutListedRuns([started, listed])).toEqual([started, listed]);
  expect([own, listed].map(isNebulaRun)).toEqual([false, true]);
});

test("a signed-out or older CLI has no runs, and any other failure says why", async () => {
  const error = (code: string, message: string) => JSON.stringify({ error: { code, message } });
  expect(await loadNebulaRuns(print(JSON.stringify([run]), 0, "stdout"))).toHaveLength(1);
  expect(await loadNebulaRuns(print(error("auth_required", "Sign in"), 3))).toBeUndefined();
  expect(await loadNebulaRuns(print(error("usage", "Unknown command"), 2))).toBeUndefined();
  expect(loadNebulaRuns(print(`warning\n${error("network", "Could not reach Nebula")}`, 1))).rejects.toThrow(
    "Nebula runs unavailable: Could not reach Nebula",
  );
  const started = Date.now();
  await expect(loadNebulaRuns(["sh", "-c", "sleep 20; true"], 300)).rejects.toThrow("too long");
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(() => parseNebulaRuns("{}")).toThrow("invalid run list");
  expect(() => parse({ id: "x" })).toThrow("invalid run");
});

test("kiln processes share one answer, asked for less often while nothing runs or nobody is signed in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-nebula-"));
  try {
    let clock = Date.now();
    let calls = 0;
    let answer: () => Promise<Session[] | undefined> = async () => parse(run);
    const read = () =>
      sharedNebulaRuns(
        () => {
          calls++;
          return answer();
        },
        new GhShare(dir),
        "cli",
        () => clock,
      );
    const callsAfter = async (ms: number) => {
      clock += ms;
      await read().catch(() => {});
      return calls;
    };

    // The second process finds the first one asking and does not ask as well.
    const [first, second] = await Promise.all([read(), read()]);
    expect([first.length, second.length, calls]).toEqual([1, 0, 1]);
    expect(await read()).toEqual(first);
    expect(await callsAfter(29_000)).toBe(1);

    answer = async () => [];
    expect(await callsAfter(2_000)).toBe(2);
    expect(await callsAfter(59_000)).toBe(2);
    answer = async () => undefined;
    expect(await callsAfter(2_000)).toBe(3);
    expect(await callsAfter(299_000)).toBe(3);

    answer = async () => {
      throw new Error("offline");
    };
    expect(await callsAfter(2_000)).toBe(4);
    expect(read()).rejects.toThrow("offline");
    expect(await callsAfter(59_000)).toBe(4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
