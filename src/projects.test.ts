import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scheduleSender } from "./messages";
import { overview, type Project, readMemory, remember, sendToProject, spawnThread } from "./projects";
import type { Session } from "./sessions";
import type { SpawnRequest } from "./spawn";

const root = mkdtempSync(join(tmpdir(), "kiln-projects-"));
let count = 0;
function project(extra: Partial<Project> = {}): Project {
  const name = `p${++count}`;
  return { name, dir: root, goal: "Keep it green", memory: join(root, `${name}.md`), maxThreads: 2, ...extra };
}
const session = (id: string, extra: Partial<Session> = {}): Session => ({
  id,
  agent: "claude",
  cwd: root,
  startedAt: 1,
  activity: "working",
  place: { kind: "kiln", name: id },
  ...extra,
});
const none = async () => [];

test("the first work starts a coordinator that knows the project, and later work is a message to it", async () => {
  const work = project();
  const started: SpawnRequest[] = [];
  const spawn = async (request: SpawnRequest) => {
    started.push(request);
    return "claude:lead";
  };
  remember(work, "Never\nforce-push");
  const first = await sendToProject(work, "Fix the build", undefined, { sessions: none, spawn });
  expect(first).toEqual({ coordinator: "claude:lead", started: true, delivered: true });
  expect(started[0]).toMatchObject({ agent: "claude", interactive: true, title: `project ${work.name}`, dir: root });
  for (const part of ["Keep it green", "Never force-push", "At most 2 threads", "Fix the build"])
    expect(started[0]?.prompt).toContain(part);

  const delivered: string[] = [];
  const second = await sendToProject(work, "And the docs", undefined, {
    sessions: async () => [session("lead")],
    spawn,
    deliver: async (_sessions, options) => {
      delivered.push(...(options?.recipients ?? []));
      return [];
    },
  });
  expect(second).toEqual({ coordinator: "claude:lead", started: false, delivered: true });
  expect(delivered).toEqual(["claude:lead"]);
  expect(started).toHaveLength(1);
});

test("two callers start one coordinator, and a failed start can be tried again", async () => {
  const work = project();
  let release = (_: string) => {};
  const slow = sendToProject(work, "one", undefined, {
    sessions: none,
    spawn: () => new Promise<string>((resolve) => (release = resolve)),
  });
  await Bun.sleep(1);
  const spawn = async () => "claude:second";
  await expect(sendToProject(work, "two", undefined, { sessions: none, spawn })).rejects.toThrow("is starting");
  release("claude:lead");
  expect((await slow).coordinator).toBe("claude:lead");

  const other = project();
  const broken = async () => {
    throw new Error("no account");
  };
  await expect(sendToProject(other, "x", undefined, { sessions: none, spawn: broken })).rejects.toThrow("no account");
  expect((await sendToProject(other, "x", undefined, { sessions: none, spawn })).started).toBe(true);
});

test("a coordinator that moved to another provider is still the coordinator", async () => {
  const work = project();
  await sendToProject(work, "one", undefined, { sessions: none, spawn: async () => "claude:lead" });
  const moved = session("next", { agent: "codex", title: `project ${work.name}` });
  const sessions = async () => [moved];
  const sent = await sendToProject(work, "two", scheduleSender, { sessions, deliver: async () => [] });
  expect(sent).toMatchObject({ coordinator: "codex:next", started: false });
  expect((await overview(work, { sessions })).coordinator).toEqual({ name: "codex:next", state: "working" });
});

test("threads start with the project's context under its coordinator, up to the limit", async () => {
  const rules = join(root, "RULES.md");
  writeFileSync(rules, "Branch from main.\n");
  const work = project({ instructions: rules });
  await sendToProject(work, "go", undefined, { sessions: none, spawn: async () => "claude:lead" });
  const listed = [session("lead")];
  const sessions = async () => listed;
  const calls: [SpawnRequest, string | undefined][] = [];
  const spawn = async (request: SpawnRequest, parent?: string) => {
    calls.push([request, parent]);
    return `codex:t${calls.length}`;
  };
  const request = { agent: "codex", dir: root, title: "a", prompt: "Do a" } as const;
  // Started together, before either is in any list.
  const results = await Promise.allSettled([1, 2, 3].map(() => spawnThread(work, request, { sessions, spawn })));
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
  expect(calls[0]?.[1]).toBe("claude:lead");
  for (const part of ["Branch from main.", "Do a", "msg send claude:lead"])
    expect(calls[0]?.[0].prompt).toContain(part);

  // Once one has finished its turn, there is room again.
  await Bun.sleep(2);
  listed.push(
    session("t1", { agent: "codex", activity: "idle" }),
    session("t2", { agent: "codex", activity: "waiting" }),
  );
  expect(await spawnThread(work, request, { sessions, spawn })).toBe("codex:t3");
  const found = await overview(work, { sessions });
  expect(found.threads.map((thread) => [thread.name, thread.state])).toEqual([
    ["codex:t2", "waiting"],
    ["codex:t1", "idle"],
    ["codex:t3", "ended"],
  ]);
});

test("a failed thread gives its place back", async () => {
  const work = project({ maxThreads: 1 });
  const request = { agent: "codex", dir: root, prompt: "x" } as const;
  const broken = async () => {
    throw new Error("spent");
  };
  await expect(spawnThread(work, request, { sessions: none, spawn: broken })).rejects.toThrow("spent");
  expect(await spawnThread(work, request, { sessions: none, spawn: async () => "codex:ok" })).toBe("codex:ok");
});

test("a long memory keeps its newest notes and says where the rest are", () => {
  const work = project();
  for (let index = 0; index < 400; index++) remember(work, `note ${index} ${"x".repeat(60)}`);
  const memory = readMemory(work);
  expect(memory).toContain("note 399");
  expect(memory).not.toContain("note 0 ");
  expect(memory.split("\n")[0]).toContain(work.memory);
  expect(memory.split("\n")[1]).toStartWith("- ");
});
