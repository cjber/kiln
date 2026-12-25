import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claim, pending, release } from "./mailbox";
import { Pairing, serverOrigin, startLimit } from "./pairing";
import { pullRequests } from "./pull-requests";
import type { PushAlert } from "./push";
import { offeredDirectories, phoneSession, promptLimit, sessionAbilities, startServer } from "./server";
import { localComputerName } from "./session-list";
import { keepLast, type Session, sessionParents } from "./sessions";
import { defaults, type Settings } from "./settings";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "kiln-server-test-"));
  directories.push(directory);
  return { directory, pairing: new Pairing(join(directory, "devices.sqlite")) };
}

test("invitations expire, exchange once, store only hashes and revoke across processes", () => {
  const { directory, pairing } = fixture();
  try {
    const expired = pairing.invite(1000);
    expect(pairing.exchange(expired, "phone", 301000)).toBeUndefined();
    const code = pairing.invite();
    const paired = pairing.exchange(code, "Pixel");
    expect(paired).toBeDefined();
    if (!paired) throw new Error("pairing failed");
    expect(pairing.exchange(code, "another")).toBeUndefined();
    expect(pairing.authenticate(paired.token)?.name).toBe("Pixel");
    const source = readFileSync(join(directory, "devices.sqlite")).toString();
    expect(source).not.toContain(paired.token);
    expect(source).not.toContain(code);
    const other = new Pairing(join(directory, "devices.sqlite"));
    try {
      expect(other.revoke(paired.device.id)).toBe(true);
      expect(pairing.authenticate(paired.token)).toBeNull();
    } finally {
      other.close();
    }
  } finally {
    pairing.close();
  }
});

test("only explicit HTTPS origins can be paired", () => {
  expect(serverOrigin("https://host.example:8443/")).toBe("https://host.example:8443");
  for (const url of [
    "http://localhost",
    "https://user@host.example",
    "https://host.example/path",
    "https://host.example?token=x",
  ])
    expect(() => serverOrigin(url)).toThrow();
});

test("HTTP and streams require credentials, refresh and reject revoked phones", async () => {
  const { pairing } = fixture();
  let fail = false;
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 20,
    discover: keepLast(async () => {
      if (fail) throw new Error("private provider response");
      return [
        {
          agent: "pi",
          id: "00000000-0000-0000-0000-000000000001",
          cwd: "/project",
          startedAt: 1,
          pid: 42,
          place: { kind: "kiln", name: "pi-1" },
        },
      ];
    }, "Session host"),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    expect((await fetch(`${origin}/v1/sessions`)).status).toBe(401);
    const page = await fetch(`${origin}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Open the kiln app on your phone");
    expect(
      (await fetch(`${origin}/v1/pair`, { method: "POST", headers: { Origin: "https://evil.example" } })).status,
    ).toBe(403);
    const invitation = pairing.invite();
    const response = await fetch(`${origin}/v1/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: invitation, name: "test" }),
    });
    const paired = (await response.json()) as { token: string; device: { id: string } };
    expect(response.status).toBe(200);
    const headers = { Authorization: `Bearer ${paired.token}` };
    const first = (await (await fetch(`${origin}/v1/sessions`, { headers })).json()) as {
      sequence: number;
      sessions: { handoff: { reason: string } }[];
    };
    expect(first.sessions).toHaveLength(1);
    expect(first.sessions[0]?.handoff).toEqual({ reason: "Open this Pi session in kiln on your computer" });
    const socket = new WebSocket(`${origin.replace("http:", "ws:")}/v1/events`, { headers });
    const received = new Promise<{ sequence: number }>((resolve, reject) => {
      socket.onmessage = (event) => resolve(JSON.parse(String(event.data)));
      socket.onerror = () => reject(new Error("stream failed"));
    });
    expect((await received).sequence).toBeGreaterThanOrEqual(first.sequence);
    fail = true;
    await Bun.sleep(40);
    const stale = (await (await fetch(`${origin}/v1/sessions`, { headers })).json()) as {
      problem: string;
      sessions: unknown[];
    };
    expect(stale.sessions).toHaveLength(1);
    expect(stale.problem).not.toContain("private provider response");
    const closed = new Promise<number>((resolve) => {
      socket.onclose = (event) => resolve(event.code);
    });
    pairing.revoke(paired.device.id);
    expect(await closed).toBe(4001);
    expect((await fetch(`${origin}/v1/sessions`, { headers })).status).toBe(401);
  } finally {
    server.stop();
    pairing.close();
  }
});

test("a phone registered for pushes keeps discovery checking between idle refreshes", async () => {
  const { pairing } = fixture();
  let calls = 0;
  const paired = pairing.exchange(pairing.invite(), "test");
  if (!paired) throw new Error("pairing failed");
  pairing.setPush(paired.device.id, { endpoint: "https://push.example/x", p256dh: "k", auth: "a", machine: "m" });
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 60_000,
    pushInterval: 60,
    quota: async () => [],
    discover: async () => {
      calls++;
      return { sessions: [], problem: "", stale: false };
    },
  });
  try {
    await Bun.sleep(300);
    // Nothing works and no phone watches, yet a short turn between idle refreshes would still be seen.
    expect(calls).toBeGreaterThan(2);
    expect(calls).toBeLessThan(10);
  } finally {
    server.stop();
    pairing.close();
  }
});

test("remote staleness does not freeze fresh native snapshot time", async () => {
  const { pairing } = fixture();
  const paired = pairing.exchange(pairing.invite(), "test");
  if (!paired) throw new Error("pairing failed");
  let calls = 0;
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 20,
    discover: async () => {
      calls++;
      return {
        sessions: [],
        problem: "remote unavailable",
        stale: true,
        native: { problem: "", stale: false },
      };
    },
  });
  try {
    const headers = { Authorization: `Bearer ${paired.token}` };
    const first = (await (await fetch(`http://127.0.0.1:${server.port}/v1/sessions`, { headers })).json()) as {
      updatedAt: number;
    };
    await Bun.sleep(80);
    const second = (await (await fetch(`http://127.0.0.1:${server.port}/v1/sessions`, { headers })).json()) as {
      updatedAt: number;
    };
    expect(calls).toBeGreaterThan(0);
    expect(second.updatedAt).toBeGreaterThan(first.updatedAt);
  } finally {
    server.stop();
    pairing.close();
  }
});

test("a session listed on another account, and an account with allowance again, are pushed", async () => {
  const { pairing } = fixture();
  const paired = pairing.exchange(pairing.invite(), "test");
  if (!paired) throw new Error("pairing failed");
  pairing.setPush(paired.device.id, { endpoint: "https://push.example/x", p256dh: "k", auth: "a", machine: "m" });
  let account = "work";
  let spentUntil: number | undefined = 4_000_000_000_000;
  let usageKnown = false;
  let reads = 0;
  const pushed: PushAlert[] = [];
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    pushInterval: 20,
    quotaInterval: 20,
    settings: () => ({ ...defaults, notifications: false }),
    push: async (_target, alert) => {
      pushed.push(alert);
      return "sent";
    },
    quota: async () => {
      reads++;
      return [
        {
          agent: "claude",
          name: "work",
          windows: usageKnown ? [{ label: "wk", percent: 20 }] : [],
          spentUntil,
          source: usageKnown ? "claude-usage" : "none",
        },
      ];
    },
    discover: async () => ({
      sessions: [
        {
          agent: "claude",
          id: "one",
          title: "Fix",
          cwd: "/p",
          account,
          startedAt: 1,
          place: { kind: "kiln", name: "c" },
        },
      ],
      problem: "",
      stale: false,
    }),
  });
  try {
    const until = async (met: () => boolean) => {
      for (let waited = 0; !met() && waited < 5_000; waited += 10) await Bun.sleep(10);
    };
    await until(() => reads > 0);
    await Bun.sleep(40);
    // The first listing and the first read are where things stand, not changes.
    expect(pushed.filter((alert) => alert.transition === "moved" || alert.transition === "available")).toEqual([]);
    account = "home";
    spentUntil = undefined;
    const before = reads;
    await until(() => reads > before + 1);
    expect(pushed.some((alert) => alert.transition === "available")).toBe(false);
    usageKnown = true;
    await until(() => ["moved", "available"].every((kind) => pushed.some((alert) => alert.transition === kind)));
    expect(pushed.filter((alert) => alert.transition === "moved")).toMatchObject([
      { session: "claude:one", title: "Fix", agent: "claude", account: "home" },
    ]);
    expect(pushed.filter((alert) => alert.transition === "available")).toMatchObject([
      { session: "account:claude:work", agent: "claude", account: "work" },
    ]);
  } finally {
    server.stop();
    pairing.close();
  }
});

test("discovery runs every interval only while a phone is connected", async () => {
  const { pairing } = fixture();
  let calls = 0;
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 60_000,
    discover: async () => {
      calls++;
      return { sessions: [], problem: "", stale: false };
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    await Bun.sleep(200);
    expect(calls).toBe(1);
    const paired = pairing.exchange(pairing.invite(), "test");
    if (!paired) throw new Error("pairing failed");
    const { token } = paired;
    const socket = new WebSocket(`${origin.replace("http:", "ws:")}/v1/events`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise((resolve) => (socket.onopen = resolve));
    await Bun.sleep(200);
    expect(calls).toBeGreaterThan(4);
    socket.close();
  } finally {
    server.stop();
    pairing.close();
  }
});

test("phone sessions carry their pull request stage, looked up only while a phone watches", async () => {
  const { directory, pairing } = fixture();
  mkdirSync(join(directory, ".git"));
  writeFileSync(join(directory, ".git", "HEAD"), "ref: refs/heads/cb/x\n");
  const lookups: string[][] = [];
  const pr = {
    number: 7,
    url: "https://github.com/o/r/pull/7",
    state: "OPEN",
    isDraft: false,
    additions: 1,
    deletions: 0,
    labels: [{ name: "mergepatrol" }],
    statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
  };
  const session: Session = {
    id: "s",
    agent: "claude",
    cwd: directory,
    startedAt: 1,
    place: { kind: "kiln", name: "claude-s" },
  };
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 40,
    discover: async () => ({ sessions: [session], problem: "", stale: false }),
    prs: pullRequests({
      gh: true,
      exec: async (argv) => {
        lookups.push(argv);
        return JSON.stringify([pr]);
      },
    }),
  });
  try {
    await Bun.sleep(150);
    expect(lookups).toHaveLength(0);
    const paired = pairing.exchange(pairing.invite(), "test");
    if (!paired) throw new Error("pairing failed");
    const { token } = paired;
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/v1/events`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    let row: ReturnType<typeof phoneSession> | undefined;
    socket.onmessage = (event) => {
      row = JSON.parse(String(event.data)).sessions[0];
    };
    await Bun.sleep(200);
    socket.close();
    // One lookup for the branch, then one by URL for the details the branch lookup lacks.
    expect(lookups.filter((argv) => argv[1] === "pr")).toHaveLength(1);
    expect(lookups.filter((argv) => argv[2] === "graphql")).toHaveLength(1);
    expect(lookups[0]).toContain("cb/x");
    expect(row?.prs).toHaveLength(1);
    expect(row?.stage).toBe("failing");
    expect(row?.pr).toMatchObject({
      number: 7,
      url: pr.url,
      queued: true,
      checks: { passed: 0, failed: 1, running: 0 },
    });
  } finally {
    server.stop();
    pairing.close();
  }
});

test("with pr_messages on, pull requests are looked up and told to their agent with no phone connected", async () => {
  const directory = mkdtempSync(join(tmpdir(), "kiln-autopilot-"));
  mkdirSync(join(directory, ".git"));
  writeFileSync(join(directory, ".git", "HEAD"), "ref: refs/heads/cb/x\n");
  const pairing = new Pairing(join(directory, "devices.sqlite"));
  const told: number[] = [];
  const session: Session = {
    id: "s",
    agent: "claude",
    cwd: directory,
    startedAt: 1,
    place: { kind: "kiln", name: "k" },
  };
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 20,
    settings: () => ({ ...defaults, prMessages: true }),
    discover: async () => ({ sessions: [session], problem: "", stale: false }),
    prs: pullRequests({ gh: true, exec: async () => "[]" }),
    tell: (found) => {
      told.push(found.size);
      return 0;
    },
  });
  try {
    await Bun.sleep(150);
    expect(told.length).toBeGreaterThan(0);
  } finally {
    server.stop();
    pairing.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cloud tasks and default branches have no pull request stage", () => {
  const cloud: Session = {
    id: "c",
    agent: "claude",
    cwd: "/x",
    startedAt: 1,
    place: { kind: "cloud", url: "https://claude.ai/code/c" },
  } as Session;
  expect(phoneSession(cloud).stage).toBeUndefined();
  const local: Session = { id: "l", agent: "codex", cwd: "/x", startedAt: 1, place: { kind: "elsewhere" } };
  expect(phoneSession(local).stage).toBe("working");
  expect(phoneSession(local).pr).toBeUndefined();
});

test("phone rows name their computer for local and remote sessions and leave titles unprefixed", async () => {
  const { pairing } = fixture();
  const local: Session = {
    id: "l",
    agent: "codex",
    title: "Fix retry",
    cwd: "/x",
    startedAt: 1,
    place: { kind: "elsewhere" },
  };
  const remote: Session = {
    id: "r",
    agent: "claude",
    title: "Tidy notes",
    cwd: "/srv/work",
    startedAt: 1,
    place: { kind: "remote" },
    remote: {
      device: {
        name: "work-box",
        device: "device-one",
        paths: ["/srv"],
        remoteRoot: "/srv",
        transport: ["ssh"],
      },
      name: "claude:r",
      repository: "/srv/work",
    },
  };
  expect(phoneSession(local).computer).toBe(localComputerName());
  expect(phoneSession(local).title).toBe("Fix retry");
  expect(phoneSession(remote).computer).toBe("work-box");
  expect(phoneSession(remote).title).toBe("Tidy notes");

  const nebula = { computer: "cloud", group: "#ops", doing: "Nebula · Thinking" };
  const run: Session = {
    agent: "nebula",
    cwd: "",
    startedAt: 1,
    activity: "working",
    place: { kind: "cloud", id: "turn_1", title: "Weekly digest", url: "https://app.nebula.gg/x", nebula },
  };
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 20,
    discover: async () => ({ sessions: [local, remote, run], problem: "", stale: false }),
    prs: pullRequests({ gh: false, exec: async () => "[]" }),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const paired = pairing.exchange(pairing.invite(), "test");
    if (!paired) throw new Error("pairing failed");
    const headers = { Authorization: `Bearer ${paired.token}` };
    let rows: { computer?: string; title: string }[] = [];
    let runs: unknown[] = [];
    for (let tick = 0; tick < 50 && rows.length < 2; tick++) {
      const response = await fetch(`${origin}/v1/sessions`, { headers });
      expect(response.status).toBe(200);
      ({ sessions: rows, runs } = (await response.json()) as { sessions: typeof rows; runs: unknown[] });
      if (rows.length < 2) await Bun.sleep(10);
    }
    expect(rows.map((row) => [row.title, row.computer]).sort()).toEqual(
      [
        ["Fix retry", localComputerName()],
        ["Tidy notes", "work-box"],
      ].sort(),
    );
    // An app that does not know the agent `nebula` refuses a session list naming it, so runs go beside the sessions.
    expect(runs).toMatchObject([{ agent: "nebula", ...nebula, handoff: { label: "Open in Nebula" } }]);
  } finally {
    server.stop();
    pairing.close();
  }
});

test("phone rows carry when an offline computer last answered and are not resumable", async () => {
  const { pairing } = fixture();
  const offlineSince = 1_700_000_000_000;
  const session: Session = {
    id: "r",
    agent: "claude",
    title: "Tidy notes",
    cwd: "/srv/work",
    startedAt: 1,
    lifecycle: "stopped",
    place: { kind: "remote" },
    remote: {
      device: {
        name: "work-box",
        device: "device-one",
        paths: ["/srv"],
        remoteRoot: "/srv",
        transport: ["ssh"],
      },
      name: "claude:r",
      repository: "/srv/work",
      offlineSince,
    },
  };
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 20,
    discover: async () => ({ sessions: [session], problem: "", stale: false }),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const paired = pairing.exchange(pairing.invite(), "test");
    if (!paired) throw new Error("pairing failed");
    const headers = { Authorization: `Bearer ${paired.token}` };
    let rows: { id: string; offlineSince?: number; resumable: boolean; activity?: string }[] = [];
    for (let tick = 0; tick < 50 && !rows.length; tick++) {
      const response = await fetch(`${origin}/v1/sessions`, { headers });
      expect(response.status).toBe(200);
      rows = ((await response.json()) as { sessions: typeof rows }).sessions;
      if (!rows.length) await Bun.sleep(10);
    }
    expect(rows).toMatchObject([{ id: "work-box/claude:r", offlineSince, resumable: false }]);
    expect(rows[0]?.activity).toBeUndefined();
  } finally {
    server.stop();
    pairing.close();
  }
});

test("phone projection retains provider ancestry without terminal PIDs", () => {
  const parent: Session = {
    id: "parent",
    agent: "codex",
    cwd: "/project",
    startedAt: 1,
    place: { kind: "kiln", name: "parent" },
  };
  const child: Session = { ...parent, id: "child", parentSessionId: "parent" };
  expect(phoneSession(child, sessionParents([child, parent]).get(child)).parentId).toBe(phoneSession(parent).id);
});

test("phone parent IDs include the originating provider for cross-provider helpers", () => {
  const parent: Session = {
    agent: "codex",
    id: "parent",
    cwd: "/parent",
    startedAt: 1,
    place: { kind: "thread", id: "parent", attach: [] },
  };
  const child: Session = {
    agent: "claude",
    id: "child",
    parentSessionId: "parent",
    parentSessionAgent: "codex",
    cwd: "/child",
    startedAt: 2,
    place: { kind: "elsewhere" },
  };
  expect(phoneSession(child, sessionParents([parent, child]).get(child)).parentId).toBe("codex:parent");
});

test("phone writes pass the gate only when on, for an offered directory, an enabled agent and a short prompt", async () => {
  const { directory, pairing } = fixture();
  const previousState = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = directory;
  const project = mkdtempSync(join(directory, "project-"));
  let current: Settings = { ...defaults, zoxide: false };
  const started: [string, string, string, string?][] = [];
  const delivered: string[] = [];
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    settings: () => current,
    discover: keepLast(
      async () => [
        { agent: "claude", id: "running", cwd: project, startedAt: 1, place: { kind: "kiln", name: "claude-1" } },
      ],
      "Session host",
    ),
    start: async (agent, cwd, prompt, _settings, account) => {
      started.push([agent, cwd, prompt, account]);
      return { kind: "attach", name: "claude-new" };
    },
    quota: async () => [
      { agent: "claude", name: "default", windows: [], source: "none" },
      { agent: "claude", name: "work", windows: [], spentUntil: 4_000_000_000_000, source: "none" },
      { agent: "codex", windows: [], source: "none" },
    ],
    deliver: async (sessions) => {
      delivered.push(...sessions.map((session) => session.id ?? ""));
      return [];
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const paired = pairing.exchange(pairing.invite(), "Pixel");
  if (!paired) throw new Error("pairing failed");
  const call = (path: string, body?: unknown, token = paired.token) =>
    fetch(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  try {
    await Bun.sleep(40);
    const snapshot = (await (await call("/v1/sessions")).json()) as {
      write: boolean;
      sessions: { terminal: string }[];
    };
    expect(snapshot.write).toBe(false);
    expect(snapshot.sessions[0]?.terminal).toBe("claude-1");
    const request = { agent: "claude", directory: project, prompt: "fix the tests" };
    expect((await call("/v1/sessions", request)).status).toBe(403);
    expect((await call("/v1/directories")).status).toBe(403);
    expect((await call("/v1/sessions/claude%3Arunning/messages", { text: "hi" })).status).toBe(403);

    current = { ...current, phoneWrite: true };
    expect(await (await call("/v1/directories")).json()).toEqual({
      directories: [project],
      agents: ["auto", "claude", "codex", "opencode", "pi", "muse", "agy"],
      // An agent with one account offers no choice.
      accounts: [
        { agent: "claude", name: "default", state: "ok" },
        { agent: "claude", name: "work", state: "spent", until: 4_000_000_000_000 },
      ],
      // No remotes are configured, so there is no computer to choose.
      computers: [],
    });
    expect((await call("/v1/sessions", { ...request, account: 7 })).status).toBe(400);
    // An account at its limit, and one kiln does not have, are refused before the start is counted.
    expect((await call("/v1/sessions", { ...request, account: "work" })).status).toBe(400);
    expect((await call("/v1/sessions", { ...request, account: "nobody" })).status).toBe(400);
    expect((await call("/v1/sessions", { ...request, directory: "/etc" })).status).toBe(400);
    expect((await call("/v1/sessions", { ...request, directory: join(project, "..") })).status).toBe(400);
    expect((await call("/v1/sessions", { ...request, agent: "gemini" })).status).toBe(400);
    current = { ...current, agents: { ...current.agents, codex: [] } };
    expect((await call("/v1/sessions", { ...request, agent: "codex" })).status).toBe(400);
    expect((await call("/v1/sessions", { ...request, prompt: "x".repeat(promptLimit + 1) })).status).toBe(413);
    expect((await call("/v1/sessions", { ...request, prompt: " " })).status).toBe(400);
    const noComputer = await call("/v1/sessions", { ...request, computer: "work-box" });
    expect(noComputer.status).toBe(400);
    expect(await noComputer.json()).toEqual({ error: "Pick a computer from the list" });
    expect(started).toEqual([]);

    const ok = await call("/v1/sessions", { ...request, prompt: "x".repeat(promptLimit) });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ terminal: "claude-new" });
    expect(started.map(([agent, cwd, , account]) => [agent, cwd, account])).toEqual([["claude", project, undefined]]);
    expect(pairing.starts(paired.device.id)).toMatchObject([{ agent: "claude", directory: project }]);
    expect((await call("/v1/sessions", { ...request, account: "default" })).status).toBe(200);
    expect(started[1]?.[3]).toBe("default");

    expect((await call("/v1/sessions/claude%3Aother/messages", { text: "hi" })).status).toBe(404);
    expect((await call("/v1/sessions/claude%E0%A4%A/messages", { text: "hi" })).status).toBe(400);
    const sent = await call("/v1/sessions/claude%3Arunning/messages", { text: "carry on" });
    expect(await sent.json()).toEqual({ delivered: true });
    expect(delivered).toContain("running");

    pairing.revoke(paired.device.id);
    expect((await call("/v1/sessions", request)).status).toBe(401);
    expect((await call("/v1/sessions/claude%3Arunning/messages", { text: "hi" })).status).toBe(401);
    expect(pairing.starts(paired.device.id)).toEqual([]);
  } finally {
    server.stop();
    pairing.close();
    if (previousState === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = previousState;
  }
});

test("a phone picks which computer a session starts on and only checks local accounts when this computer starts", async () => {
  const { directory, pairing } = fixture();
  const previousState = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = directory;
  const project = mkdtempSync(join(directory, "project-"));
  const remote = {
    name: "work-box",
    device: "my-device",
    paths: [],
    remoteRoot: "",
    transport: ["nebula-ai", "devices", "ssh"],
    balance: true,
  };
  const current: Settings = { ...defaults, zoxide: false, phoneWrite: true, remotes: [remote] };
  const started: [string, string, string, string | undefined, string | undefined][] = [];
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    settings: () => current,
    discover: keepLast(
      async () => [
        { agent: "claude", id: "running", cwd: project, startedAt: 1, place: { kind: "kiln", name: "claude-1" } },
      ],
      "Session host",
    ),
    start: async (agent, cwd, prompt, _settings, account, computer) => {
      started.push([agent, cwd, prompt, account, computer]);
      return { kind: "attach", name: "claude-new" };
    },
    quota: async () => [
      { agent: "claude", name: "default", windows: [], source: "none" },
      { agent: "claude", name: "work", windows: [], spentUntil: 4_000_000_000_000, source: "none" },
    ],
  });
  const paired = pairing.exchange(pairing.invite(), "Pixel");
  if (!paired) throw new Error("pairing failed");
  const call = (path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  try {
    await Bun.sleep(40);
    const offer = (await (await call("/v1/directories")).json()) as { computers: string[] };
    expect(offer.computers).toEqual([localComputerName(), "work-box"]);
    const request = { agent: "claude", directory: project, prompt: "fix the tests" };
    const unknown = await call("/v1/sessions", { ...request, computer: "nowhere" });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({ error: "Pick a computer from the list" });
    expect((await call("/v1/sessions", { ...request, computer: 7 })).status).toBe(400);
    // This computer's accounts are checked only when it is chosen or kiln chooses.
    expect((await call("/v1/sessions", { ...request, computer: localComputerName(), account: "work" })).status).toBe(
      400,
    );
    expect(started).toEqual([]);
    expect((await call("/v1/sessions", { ...request, computer: "work-box", account: "work" })).status).toBe(200);
    expect((await call("/v1/sessions", { ...request, computer: localComputerName() })).status).toBe(200);
    expect(started.map(([, , , account, computer]) => [account, computer])).toEqual([
      ["work", "work-box"],
      [undefined, localComputerName()],
    ]);
  } finally {
    server.stop();
    pairing.close();
    if (previousState === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = previousState;
  }
});

test("phone start offers auto for any enabled provider, even without Claude or Codex", async () => {
  const { pairing } = fixture();
  const paired = pairing.exchange(pairing.invite(), "Pixel");
  if (!paired) throw new Error("pairing failed");
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    idleInterval: 60_000,
    settings: () => ({
      ...defaults,
      phoneWrite: true,
      agents: { ...defaults.agents, claude: [], codex: [] },
    }),
    quota: async () => [],
    discover: async () => ({ sessions: [], problem: "", stale: false }),
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/directories`, {
      headers: { Authorization: `Bearer ${paired.token}` },
    });
    const body = (await response.json()) as { agents: string[] };
    expect(body.agents).toEqual(["auto", "opencode", "pi", "muse", "agy"]);
  } finally {
    server.stop();
    pairing.close();
  }
});

test("a phone resumes a stopped session only with writes on, and hears why one did not start", async () => {
  const { directory, pairing } = fixture();
  const project = mkdtempSync(join(directory, "project-"));
  let current: Settings = { ...defaults, zoxide: false };
  const resumed: string[] = [];
  let problem: string | undefined;
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    settings: () => current,
    discover: keepLast(
      async () => [
        { agent: "claude", id: "gone", cwd: project, startedAt: 1, lifecycle: "stopped", place: { kind: "saved" } },
        { agent: "claude", id: "running", cwd: project, startedAt: 1, place: { kind: "kiln", name: "claude-1" } },
      ],
      "Session host",
    ),
    resume: async (session, settings) => {
      expect(settings.remoteControl).toBe(true);
      resumed.push(session.id ?? "");
      return problem ? { problem } : { name: "claude-gone" };
    },
  });
  const paired = pairing.exchange(pairing.invite(), "Pixel");
  if (!paired) throw new Error("pairing failed");
  const call = (path: string, method = "POST") =>
    fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" },
      body: method === "POST" ? "{}" : undefined,
    });
  try {
    await Bun.sleep(40);
    const snapshot = (await (await call("/v1/sessions", "GET")).json()) as { sessions: { resumable: boolean }[] };
    expect(snapshot.sessions.map((session) => session.resumable)).toEqual([true, false]);
    expect((await call("/v1/sessions/claude%3Agone/resume")).status).toBe(403);
    current = { ...current, phoneWrite: true };
    expect((await call("/v1/sessions/claude%3Arunning/resume")).status).toBe(404);
    const ok = await call("/v1/sessions/claude%3Agone/resume");
    expect(await ok.json()).toEqual({ terminal: "claude-gone" });
    problem = "Claude exited with status 1: not logged in";
    const failed = await call("/v1/sessions/claude%3Agone/resume");
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: problem });
    expect(resumed).toEqual(["gone", "gone"]);
  } finally {
    server.stop();
    pairing.close();
  }
});

test("a phone starts at most twenty sessions in ten minutes", () => {
  const { pairing } = fixture();
  try {
    for (let index = 0; index < startLimit.count; index++) pairing.recordStart("phone", "claude", "/project", 1000);
    expect(() => pairing.recordStart("phone", "claude", "/project", 2000)).toThrow("wait before starting more");
    expect(() => pairing.recordStart("phone", "claude", "/project", 1000 + startLimit.perMs)).not.toThrow();
  } finally {
    pairing.close();
  }
});

test("offered directories put listed sessions first, newest first, and drop missing paths", () => {
  const session = (cwd: string, lastActiveAt: number): Session => ({
    agent: "claude",
    cwd,
    startedAt: 1,
    lastActiveAt,
    place: { kind: "kiln", name: cwd },
  });
  expect(
    offeredDirectories(
      [session("/old", 1), session("/new", 5)],
      ["/ranked", "/new", "/gone"],
      (path) => path !== "/gone",
    ),
  ).toEqual(["/new", "/old", "/ranked"]);
});

test("a session view reads its transcript, posts a retried reply once and refuses what it cannot do", async () => {
  const { directory, pairing } = fixture();
  const before = {
    config: Bun.env.CLAUDE_CONFIG_DIR,
    state: Bun.env.XDG_STATE_HOME,
    cache: Bun.env.XDG_CACHE_HOME,
  };
  Bun.env.CLAUDE_CONFIG_DIR = join(directory, "claude");
  Bun.env.XDG_STATE_HOME = join(directory, "state");
  Bun.env.XDG_CACHE_HOME = join(directory, "cache");
  const id = "00000000-0000-0000-0000-0000000000c1";
  const projects = join(directory, "claude", "projects", "-project");
  mkdirSync(projects, { recursive: true });
  writeFileSync(
    join(projects, `${id}.jsonl`),
    `${JSON.stringify({ type: "user", uuid: "u1", origin: { kind: "human" }, message: { content: "hello" } })}\n`,
  );
  const sessions: Session[] = [
    {
      agent: "claude",
      id,
      cwd: "/project",
      startedAt: 1,
      pid: 42,
      activity: "working",
      place: { kind: "kiln", name: "claude-1" },
    },
    { agent: "claude", id: "elsewhere-1", cwd: "/project", startedAt: 1, pid: 43, place: { kind: "elsewhere" } },
    {
      agent: "claude",
      id: "kitty-1",
      cwd: "/project",
      startedAt: 1,
      pid: 45,
      activity: "idle",
      place: { kind: "kitty", socket: "@kitty", windowId: 1 },
    },
    {
      agent: "claude",
      cwd: "/project",
      startedAt: 1,
      pid: 44,
      activity: "idle",
      place: { kind: "kiln", name: "claude-2" },
    },
  ];
  let write = false;
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    settings: () => ({ ...defaults, zoxide: false, phoneWrite: write }),
    discover: async () => ({ sessions, problem: "", stale: false }),
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const invitation = pairing.invite();
    const paired = pairing.exchange(invitation, "test");
    if (!paired) throw new Error("pairing failed");
    const headers = { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" };
    const base = `${origin}/v1/sessions/${encodeURIComponent(`claude:${id}`)}`;
    await Bun.sleep(40);
    expect((await fetch(`${base}/view`)).status).toBe(401);
    // Reading a conversation and stopping a turn sit behind the same switch as sending to it.
    expect((await fetch(`${base}/view`, { headers })).status).toBe(403);
    expect((await fetch(`${base}/interrupt`, { method: "POST", headers })).status).toBe(403);
    write = true;
    const view = (await (await fetch(`${base}/view`, { headers })).json()) as {
      abilities: { read: boolean; reply?: string; inbox?: string; stop: boolean };
      items: { text: string }[];
      queued: { id: string; from: string; text: string; at: number }[];
      waiting: string | null;
      cursor: string;
    };
    expect(view.abilities).toEqual({ read: true, reply: undefined, stop: true });
    expect(view.items.map((item) => item.text)).toEqual(["hello"]);
    expect(view.queued).toEqual([]);
    expect(view.waiting).toBeNull();
    const again = (await (await fetch(`${base}/view?cursor=${view.cursor}`, { headers })).json()) as {
      items: unknown[];
      reset: boolean;
    };
    expect(again).toMatchObject({ items: [], reset: false });
    // Claude is working, so the reply waits; a retry under the same id is the same message.
    const send = () =>
      fetch(`${base}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ id: "message-0001", text: "next" }),
      });
    expect(await (await send()).json()).toMatchObject({ delivered: false });
    expect((await send()).status).toBe(200);
    expect(pending(join(directory, "state", "kiln", "mailbox.sqlite"))).toMatchObject([
      { id: `phone-${paired.device.id}-message-0001`, from: "phone:test", to: `claude:${id}`, body: "next" },
    ]);
    await fetch(`${base}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "message-0002", text: "and this" }),
    });
    const queued = (await (await fetch(`${base}/view?cursor=${view.cursor}`, { headers })).json()) as {
      queued: { id: string; from: string; text: string; at: number }[];
      waiting: string | null;
    };
    // The phone says why they wait, so it is clear they send by themselves.
    expect(queued.waiting).toBe("Claude is working");
    expect(queued.queued).toMatchObject([
      { id: `phone-${paired.device.id}-message-0001`, from: "phone:test", text: "next" },
      { id: `phone-${paired.device.id}-message-0002`, from: "phone:test", text: "and this" },
    ]);
    expect(typeof queued.queued[0]?.at).toBe("number");
    const bad = await fetch(`${base}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "x", text: "y" }),
    });
    expect(bad.status).toBe(400);
    // An answer names the menu it was meant for, so one for a menu no longer on screen is refused.
    const answer = await fetch(`${base}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ key: "gone", option: 1 }),
    });
    expect(answer.status).toBe(409);
    const upload = (name: string, body: string) =>
      fetch(`${base}/files?name=${encodeURIComponent(name)}`, { method: "POST", headers, body });
    const stored = (await (await upload("../photo 1.png", "png")).json()) as { path: string };
    expect(stored.path.startsWith(join(directory, "cache", "kiln", "uploads"))).toBe(true);
    expect(stored.path.endsWith("/photo-1.png")).toBe(true);
    expect(await Bun.file(stored.path).text()).toBe("png");
    expect((await upload("empty.txt", "")).status).toBe(400);
    const other = `${origin}/v1/sessions/${encodeURIComponent("claude:elsewhere-1")}`;
    expect((await fetch(`${other}/interrupt`, { method: "POST", headers })).status).toBe(409);
    const kitty = `${origin}/v1/sessions/${encodeURIComponent("claude:kitty-1")}`;
    const kittyView = (await (await fetch(`${kitty}/view`, { headers })).json()) as {
      abilities: unknown;
    };
    expect(kittyView.abilities).toEqual({
      read: true,
      inbox: "it has no Claude inbox, and kiln can only type into Claude sessions it started",
      stop: false,
    });
    expect((await fetch(`${origin}/v1/sessions/nope/view`, { headers })).status).toBe(404);
    // Without a provider id the mailbox could never deliver it, and an idle session has no turn to stop.
    const unnamed = `${origin}/v1/sessions/${encodeURIComponent("claude:44:1")}`;
    const abilities = ((await (await fetch(`${unnamed}/view`, { headers })).json()) as { abilities: unknown })
      .abilities;
    expect(abilities).toEqual({
      read: false,
      reply: "kiln can only write to a running session that reports its id",
      stop: false,
    });
    expect((await fetch(`${unnamed}/interrupt`, { method: "POST", headers })).status).toBe(409);
    // A phone still holding the name a session had before its id was known reaches the same session.
    const byProcess = `${origin}/v1/sessions/${encodeURIComponent("claude:42:1")}`;
    expect((await fetch(`${byProcess}/view`, { headers })).status).toBe(200);
    await fetch(`${byProcess}/messages`, { method: "POST", headers, body: JSON.stringify({ text: "by process" }) });
    expect(
      pending(join(directory, "state", "kiln", "mailbox.sqlite"))
        .filter((message) => message.body === "by process")
        .map((message) => message.to),
    ).toContain(`claude:${id}`);
  } finally {
    server.stop();
    pairing.close();
    for (const [key, value] of [
      ["CLAUDE_CONFIG_DIR", before.config],
      ["XDG_STATE_HOME", before.state],
      ["XDG_CACHE_HOME", before.cache],
    ] as const)
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
  }
});

function remoteMessageFixture(deliver: NonNullable<Parameters<typeof startServer>[0]["deliver"]>, sendWait: number) {
  const { directory, pairing } = fixture();
  const previousState = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = join(directory, "state");
  const remote = {
    name: "work-box",
    device: "work-box",
    paths: ["/project"],
    remoteRoot: "/project",
    transport: "ssh" as const,
  };
  const session: Session = {
    agent: "claude",
    id: "remote-claude-1",
    cwd: "/project",
    startedAt: 1,
    activity: "working",
    place: { kind: "remote" },
    remote: { device: remote, name: "remote-claude-1", repository: "/project" },
  };
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    settings: () => ({ ...defaults, zoxide: false, phoneWrite: true }),
    // Stale skips the server's own background flush, so only the test's deliver touches the mailbox.
    discover: async () => ({ sessions: [session], problem: "", stale: true }),
    deliver,
    sendWait,
  });
  const paired = pairing.exchange(pairing.invite(), "Pixel");
  if (!paired) throw new Error("pairing failed");
  const headers = { Authorization: `Bearer ${paired.token}`, "Content-Type": "application/json" };
  const base = `http://127.0.0.1:${server.port}/v1/sessions/${encodeURIComponent("work-box/remote-claude-1")}`;
  return {
    send: (text: string, id: string) =>
      fetch(`${base}/messages`, { method: "POST", headers, body: JSON.stringify({ id, text }) }),
    view: async () =>
      (await (await fetch(`${base}/view`, { headers })).json()) as {
        queued: { id: string; from: string; text: string; at: number; failed?: boolean; tagged?: string }[];
        waiting: string | null;
      },
    ready: async () => {
      for (let i = 0; i < 100; i++) {
        if ((await fetch(`${base}/view`, { headers })).status === 200) return;
        await Bun.sleep(5);
      }
      throw new Error("remote session was not listed");
    },
    close: () => {
      server.stop();
      pairing.close();
      if (previousState === undefined) delete Bun.env.XDG_STATE_HOME;
      else Bun.env.XDG_STATE_HOME = previousState;
    },
  };
}

test("a send whose delivery outlasts the wait answers that it is on its way and delivers once in the background", async () => {
  let finishDelivery!: () => void;
  const gate = new Promise<void>((resolve) => {
    finishDelivery = resolve;
  });
  let delivered!: () => void;
  const backgroundDone = new Promise<void>((resolve) => {
    delivered = resolve;
  });
  let calls = 0;
  const deliveredIds: string[] = [];
  const ctx = remoteMessageFixture(async () => {
    calls += 1;
    // As flush does, claim before the slow part, which takes the message out of pending().
    const messages = pending();
    for (const message of messages) claim(message.id);
    await gate;
    const outcomes = messages.map((message) => {
      deliveredIds.push(message.id);
      return { message, delivered: true as const };
    });
    delivered();
    return outcomes;
  }, 50);
  try {
    await ctx.ready();
    const response = await ctx.send("hello over ssh", "slow-message-0001");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { delivered: boolean; reason?: string };
    expect(body.delivered).toBe(false);
    expect(body.reason).toContain("on its way");
    expect(body.reason).toContain("work-box");
    // Answered while delivery is still running, not after it finished.
    expect(calls).toBe(1);
    expect(deliveredIds).toEqual([]);
    const sending = await ctx.view();
    expect(sending.queued.map((item) => item.text)).toEqual(["hello over ssh"]);
    expect(sending.waiting).toBe("It is on its way to work-box");
    // A retry of the same message neither sends it again nor claims it arrived.
    expect(await (await ctx.send("hello over ssh", "slow-message-0001")).json()).toEqual(body);

    finishDelivery();
    await backgroundDone;
    await Bun.sleep(10);
    expect(deliveredIds).toHaveLength(1);
    expect(calls).toBe(1);
    expect(pending()).toEqual([]);
    const view = await ctx.view();
    expect(view.queued).toEqual([]);
    expect(view.waiting).toBeNull();
  } finally {
    ctx.close();
  }
});

test("a delivery that fails before the answer shows in the view until the next send", async () => {
  let calls = 0;
  const reason = "ssh: connection to work-box lost";
  const ctx = remoteMessageFixture(async () => {
    calls += 1;
    if (calls === 1)
      return pending().map((message) => {
        release(message.id, true);
        return { message, delivered: false as const, reason };
      });
    return pending().map((message) => {
      claim(message.id);
      return { message, delivered: true as const };
    });
  }, 5000);
  try {
    await ctx.ready();
    const first = await ctx.send("first", "fast-fail-message-0001");
    expect(first.status).toBe(200);
    const firstBody = { delivered: false, reason };
    expect(await first.json()).toEqual(firstBody);
    expect(calls).toBe(1);
    expect(pending()).toEqual([]);
    const failedView = await ctx.view();
    expect(failedView.queued).toEqual([
      {
        id: expect.any(String),
        from: "phone:Pixel",
        text: `first\n\n(Not confirmed: ${reason})`,
        failed: true,
        tagged: `first\n\n(${reason})`,
        at: expect.any(Number),
      },
    ]);
    expect(failedView.waiting).toBeNull();

    // A retry of the same message answers the same without delivering it again.
    expect(await (await ctx.send("first", "fast-fail-message-0001")).json()).toEqual(firstBody);
    expect(calls).toBe(1);

    const second = await ctx.send("second", "fast-fail-message-0002");
    expect(await second.json()).toEqual({ delivered: true });
    const nextView = await ctx.view();
    expect(nextView.queued).toEqual([]);
    expect(nextView.waiting).toBeNull();
  } finally {
    ctx.close();
  }
});

test("a delivery that fails after the answer shows in the view until the next send", async () => {
  let failFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    failFirst = resolve;
  });
  let failed!: () => void;
  const firstFailed = new Promise<void>((resolve) => {
    failed = resolve;
  });
  let calls = 0;
  const ctx = remoteMessageFixture(async () => {
    calls += 1;
    if (calls === 1) {
      await gate;
      const outcomes = pending().map((message) => {
        release(message.id, true);
        return { message, delivered: false as const, reason: "ssh: connection to work-box lost" };
      });
      failed();
      return outcomes;
    }
    return pending().map((message) => {
      claim(message.id);
      return { message, delivered: true as const };
    });
  }, 50);
  try {
    await ctx.ready();
    const first = await ctx.send("first", "late-message-0001");
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ delivered: false });

    failFirst();
    await firstFailed;
    await Bun.sleep(10);
    // The failed message left pending(), so nothing in the mailbox can show it now.
    expect(pending()).toEqual([]);
    const failedView = await ctx.view();
    expect(failedView.queued).toEqual([
      {
        id: expect.any(String),
        from: "phone:Pixel",
        text: "first\n\n(Not confirmed: ssh: connection to work-box lost)",
        failed: true,
        tagged: "first\n\n(ssh: connection to work-box lost)",
        at: expect.any(Number),
      },
    ]);
    expect(failedView.waiting).toBeNull();

    const second = await ctx.send("second", "late-message-0002");
    expect(await second.json()).toEqual({ delivered: true });
    const nextView = await ctx.view();
    expect(nextView.queued).toEqual([]);
    expect(nextView.waiting).toBeNull();
  } finally {
    ctx.close();
  }
});

test("a message held past the answer leaves the view once it is delivered", async () => {
  const gate = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const ctx = remoteMessageFixture(async () => {
    await gate.promise;
    held.resolve();
    return pending().map((message) => ({ message, delivered: false as const, reason: "waiting for a prompt" }));
  }, 50);
  try {
    await ctx.ready();
    await ctx.send("held", "held-message-0001");
    gate.resolve();
    await held.promise;
    await Bun.sleep(10);
    expect((await ctx.view()).queued).toHaveLength(1);
    for (const message of pending()) claim(message.id);
    expect((await ctx.view()).queued).toEqual([]);
  } finally {
    ctx.close();
  }
});

test("the phone is told a headless exec run takes no reply, rather than offered a mailbox nobody reads (#400)", () => {
  const run: Session = {
    id: "0193-exec",
    agent: "codex",
    cwd: "/x",
    startedAt: 1,
    activity: "working",
    codexExec: true,
    place: { kind: "elsewhere" },
  };
  expect(sessionAbilities(run)).toMatchObject({
    reply: "it is a headless codex exec run, which reads only its brief",
    inbox: undefined,
  });
  expect(sessionAbilities({ ...run, codexExec: undefined, activity: undefined }).reply).toBeUndefined();
});

test("a session serves only the files its own conversation names, downscaled when they are images", async () => {
  const { directory, pairing } = fixture();
  const config = Bun.env.CLAUDE_CONFIG_DIR;
  Bun.env.CLAUDE_CONFIG_DIR = join(directory, "claude");
  const id = "00000000-0000-0000-0000-0000000000f1";
  const projects = join(directory, "claude", "projects", "-project");
  mkdirSync(projects, { recursive: true });
  const shot = join(directory, "shot.png");
  writeFileSync(
    shot,
    await new Bun.Image(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    )
      .resize(4000, 100)
      .png()
      .bytes(),
  );
  const report = join(directory, "report.md");
  writeFileSync(report, "# report");
  const secret = join(directory, "secret.png");
  writeFileSync(secret, readFileSync(shot));
  const transcript = join(projects, `${id}.jsonl`);
  writeFileSync(
    transcript,
    [
      {
        type: "assistant",
        uuid: "a1",
        message: {
          content: [
            { type: "text", text: `Saved ${shot} and ${join(directory, "missing.png")}` },
            { type: "tool_use", id: "t1", name: "SendUserFile", input: { files: [report], caption: "the report" } },
          ],
        },
      },
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join(""),
  );
  const sessions: Session[] = [
    {
      agent: "claude",
      id,
      cwd: "/project",
      startedAt: 1,
      pid: 42,
      activity: "idle",
      place: { kind: "kiln", name: "c" },
    },
  ];
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    settings: () => ({ ...defaults, zoxide: false, phoneWrite: true }),
    discover: async () => ({ sessions, problem: "", stale: false }),
  });
  try {
    const paired = pairing.exchange(pairing.invite(), "test");
    if (!paired) throw new Error("pairing failed");
    const headers = { Authorization: `Bearer ${paired.token}` };
    const base = `http://127.0.0.1:${server.port}/v1/sessions/${encodeURIComponent(`claude:${id}`)}`;
    await Bun.sleep(40);
    const view = (await (await fetch(`${base}/view`, { headers })).json()) as {
      items: { files?: { ref: string }[] }[];
    };
    // A path that is not on this computer is not offered.
    expect(view.items.map((item) => item.files?.map((file) => file.ref))).toEqual([[shot], [report]]);
    const file = (ref: string, auth = headers) =>
      fetch(`${base}/file?ref=${encodeURIComponent(ref)}`, { headers: auth });
    expect((await file(shot, {} as typeof headers)).status).toBe(401);
    const image = await file(shot);
    expect(image.headers.get("Content-Type")).toBe("image/webp");
    expect(await new Bun.Image(await image.bytes()).metadata()).toMatchObject({ width: 2048, format: "webp" });
    const download = await file(report);
    expect(download.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''report.md");
    expect(await download.text()).toBe("# report");
    // Whatever the phone asks for, only what the conversation named is sent.
    for (const ref of [secret, transcript, `${directory}/./shot.png`, "/etc/passwd"])
      expect((await file(ref)).status).toBe(404);
    expect((await fetch(`${base}/file`, { headers })).status).toBe(400);
    // A file named later is served once the conversation has it.
    appendFileSync(
      transcript,
      `${JSON.stringify({ type: "assistant", uuid: "a2", message: { content: [{ type: "text", text: `![s](${secret})` }] } })}\n`,
    );
    expect((await file(secret)).status).toBe(200);
  } finally {
    server.stop();
    pairing.close();
    if (config === undefined) delete Bun.env.CLAUDE_CONFIG_DIR;
    else Bun.env.CLAUDE_CONFIG_DIR = config;
  }
});

test("a session on another computer opens on the phone", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-remote-view-"));
  const transport = join(root, "transport.ts");
  const page = {
    items: [
      {
        id: "1",
        at: 1,
        kind: "agent",
        text: "All done",
        files: [{ ref: "/root/out.png", name: "out.png", image: true, via: "host" }],
      },
    ],
    cursor: "9:7",
    reset: true,
  };
  const answer = (args: string) =>
    writeFileSync(
      transport,
      `if (Bun.argv.slice(2).join(" ") !== ${JSON.stringify(args)}) process.exit(2);
       console.log(${JSON.stringify(JSON.stringify(page))});`,
    );
  const pairing = new Pairing(join(root, "pairing.db"));
  const session: Session = {
    agent: "claude",
    id: "shared",
    cwd: "/root/projects",
    startedAt: 1,
    activity: "idle",
    place: { kind: "remote" },
    remote: {
      device: {
        name: "work",
        device: "device-one",
        paths: [],
        remoteRoot: "/root",
        transport: [process.execPath, transport],
      },
      name: "claude:shared",
      repository: "/root/projects",
    },
  };
  const server = startServer({
    port: 0,
    pairing,
    seen: async () => new Map(),
    interval: 20,
    settings: () => ({ ...defaults, zoxide: false, phoneWrite: true }),
    discover: async () => ({ sessions: [session], problem: "", stale: false }),
  });
  try {
    const paired = pairing.exchange(pairing.invite(), "test");
    if (!paired) throw new Error("pairing failed");
    const headers = { Authorization: `Bearer ${paired.token}` };
    const view = `http://127.0.0.1:${server.port}/v1/sessions/${encodeURIComponent("work/claude:shared")}/view`;
    await Bun.sleep(40);
    answer("device-one -- kiln msg view --json -- claude:shared");
    expect(await (await fetch(view, { headers })).json()).toMatchObject({
      abilities: { read: true },
      // Its files are on the other computer, so the phone is not offered them.
      items: [{ id: "1", at: 1, kind: "agent", text: "All done" }],
      cursor: "9:7",
      reset: true,
    });
    answer("device-one -- kiln msg view --json --cursor=9:7 -- claude:shared");
    expect((await fetch(`${view}?cursor=9:7`, { headers })).status).toBe(200);
    writeFileSync(transport, "process.exit(255);");
    const failed = await fetch(view, { headers });
    expect(failed.status).toBe(504);
    expect(await failed.json()).toEqual({ error: "work could not send this conversation; trying again" });
  } finally {
    server.stop();
    pairing.close();
    rmSync(root, { recursive: true, force: true });
  }
});
