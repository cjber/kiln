import { Database } from "bun:sqlite";
import { afterAll, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { availableAgain, failOverLimited, failoverNotice } from "./account-failover";
import { startFromPhone } from "./launcher";
import { handoffReceipt, pending } from "./mailbox";
import type { QuotaAccount } from "./quota";
import * as quota from "./quota";
import { ProviderStartFailed } from "./routing";
import * as savedSessions from "./saved-sessions";
import { agentName, type Session, sessionIdentity } from "./sessions";
import { defaults, type Settings } from "./settings";
import { moveClaude, moveToProvider, watchSpawnExit } from "./spawn";
import { spentUntil } from "./spent";
import * as tmux from "./tmux";
import { killServer } from "./tmux-server";

// A private tmux server, so these tests never touch the real sessions.
const server = `kiln-failover-${process.pid}`;
Bun.env.KILN_TMUX_SERVER = server;
const root = mkdtempSync(join(tmpdir(), "kiln-failover-"));
const saved = { state: Bun.env.XDG_STATE_HOME, config: Bun.env.CLAUDE_CONFIG_DIR };
Bun.env.XDG_STATE_HOME = join(root, "state");
Bun.env.CLAUDE_CONFIG_DIR = join(root, "one");
afterAll(() => {
  killServer(server);
  for (const [name, value] of [
    ["XDG_STATE_HOME", saved.state],
    ["CLAUDE_CONFIG_DIR", saved.config],
  ] as const)
    if (value === undefined) delete Bun.env[name];
    else Bun.env[name] = value;
  rmSync(root, { recursive: true, force: true });
});

const until = async (found: () => boolean) => {
  for (let tries = 0; tries < 100 && !found(); tries++) await Bun.sleep(50);
};

function pbVarint(value: number | bigint): Uint8Array {
  let n = BigInt(value);
  const out: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n) byte |= 0x80;
    out.push(byte);
  } while (n);
  return Uint8Array.from(out);
}

function pbConcat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function pbVarintField(field: number, value: number | bigint): Uint8Array {
  return pbConcat(pbVarint(field << 3), pbVarint(value));
}

function pbBytesField(field: number, bytes: Uint8Array): Uint8Array {
  return pbConcat(pbVarint((field << 3) | 2), pbVarint(bytes.length), bytes);
}

function pbTextField(field: number, text: string): Uint8Array {
  return pbBytesField(field, new TextEncoder().encode(text));
}

/** A CortexStep error message recording a 429 QUOTA_EXHAUSTED refusal and its reset timestamp. */
function agyQuotaErrorStep(createdAt: number, resetAt: number): Uint8Array {
  const seconds = Math.floor(createdAt / 1000);
  const nanos = (createdAt % 1000) * 1_000_000;
  const timestamp = pbConcat(pbVarintField(1, seconds), pbVarintField(2, nanos));
  const metadata = pbBytesField(1, timestamp);
  const info = JSON.stringify({
    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
    reason: "QUOTA_EXHAUSTED",
    domain: "cloudcode-pa.googleapis.com",
    metadata: {
      model: "gemini-4-neon-high",
      quotaResetDelay: "168h0m0s",
      quotaResetTimeStamp: new Date(resetAt).toISOString(),
      uiMessage: "true",
    },
  });
  const details = pbConcat(
    pbTextField(1, "Quota limit reached (Gemini Teams Standard)"),
    pbVarintField(7, 429),
    pbTextField(10, info),
  );
  const errorMessage = pbBytesField(3, details);
  return pbConcat(pbVarintField(1, 17), pbVarintField(4, 3), pbBytesField(5, metadata), pbBytesField(24, errorMessage));
}

test("a session stopped on its usage limit restarts once, in its pane, on the next account", async () => {
  const [two, cwd, log] = [join(root, "two"), join(root, "work"), join(root, "launches")];
  for (const dir of [two, cwd]) mkdirSync(dir, { recursive: true });
  // Stands in for Claude: it records the account and arguments it was started with, then stays open.
  const claude = join(root, "fake-claude");
  writeFileSync(claude, `#!/bin/sh\nprintf '%s|%s\\n' "$CLAUDE_CONFIG_DIR" "$*" >> ${log}\nexec sleep 600\n`);
  chmodSync(claude, 0o755);
  const settings: Settings = {
    ...defaults,
    agents: { ...defaults.agents, claude: [claude] },
    remoteControl: false,
    accounts: [{ agent: "claude", name: "two", home: two }],
  };
  const id = crypto.randomUUID();
  const name = `claude-${id.slice(0, 8)}`;
  expect(tmux.start(name, cwd, ["sleep", "600"], "limited")).toBe(true);
  const now = Date.now();
  const session: Session = {
    agent: "claude",
    id,
    title: "limited",
    cwd,
    startedAt: now - 2_000,
    account: "default",
    limited: { resetsAt: now + 3_600_000, at: now - 1_000 },
    place: { kind: "kiln", name },
  };
  const refused = () => session.limited?.at;
  const routes: string[][] = [];
  const route = async (_agent: string, _settings: unknown, options: { skip?: readonly string[] } = {}) => {
    routes.push([...(options.skip ?? [])]);
    return { name: "two", env: { CLAUDE_CONFIG_DIR: two } };
  };
  const dir = join(root, "claims");
  // The real restart, with a short wait for a command that quits at once.
  const move: typeof moveClaude = (pane, conversation, where, to, settingsGiven) =>
    moveClaude(pane, conversation, where, to, settingsGiven, 500);
  // A conversation resumed since its refusal, perhaps on another account, has not been refused itself.
  expect(await failOverLimited([{ ...session, startedAt: now }], settings, now, dir, route, move, refused)).toEqual([]);
  expect(spentUntil("claude", "default", now)).toBeUndefined();
  // A restart that fails is reported once and tried again.
  const broken = async () => false;
  expect(
    (await failOverLimited([session], settings, now, dir, route, broken, refused)).map((event) => event.kind),
  ).toEqual(["failed"]);
  expect(await failOverLimited([session], settings, now, dir, route, broken, refused)).toEqual([]);
  routes.length = 0;
  // A prompt typed since the listing was taken has put the conversation to work again, and it is left alone.
  expect(await failOverLimited([session], settings, now, dir, route, move, () => undefined)).toEqual([]);
  const first = await failOverLimited([session], settings, now, dir, route, move, refused);
  expect(first.map((event) => event.kind)).toEqual(["moved"]);
  expect(failoverNotice(first[0] as (typeof first)[number])).toBe(
    "limited reached its usage limit and moved to Claude account two",
  );
  // The list and the phone server both see the same refusal; the second to look does nothing.
  expect(await failOverLimited([session], settings, now, dir, route, move, refused)).toEqual([]);
  // The account it ran out on is never the one it moves to, and stays spent until the provider's reset.
  expect(routes[0]).toEqual(["default"]);
  expect(spentUntil("claude", "default", now)).toBe(now + 3_600_000);
  await until(() => existsSync(log));
  const launches = readFileSync(log, "utf8").trim().split("\n");
  expect(launches).toHaveLength(1);
  expect(launches[0]).toStartWith(`${two}|--resume ${id} -- `);
  // The new account's own config trusts the folder, or Claude would stop at its dialog.
  expect(readFileSync(join(two, ".claude.json"), "utf8")).toContain(cwd);
  // A watcher with an older listing leaves what was claimed of this refusal.
  const stale = { ...session, limited: { resetsAt: now + 3_600_000, at: now - 2_000 } };
  expect(await failOverLimited([stale], settings, now, dir, route, move, refused)).toEqual([]);
  expect(await failOverLimited([session], settings, now, dir, route, move, refused)).toEqual([]);
  // Once the provider's reset has passed the session's own account answers again, and it is left where it is.
  const later = { ...session, limited: { resetsAt: now - 1, at: now + 5 } };
  expect(await failOverLimited([later], settings, now, dir, route, move, refused)).toEqual([]);
  // A replaced command is given its environment again; tmux does not carry the first command's over.
  const seen = join(root, "outbox-seen");
  expect(
    tmux.respawn(name, cwd, ["sh", "-c", `echo "$KILN_OUTBOX" > ${seen}; exec sleep 600`], undefined, {
      KILN_OUTBOX: "/box",
    }),
  ).toBe(true);
  await until(() => existsSync(seen) && readFileSync(seen, "utf8").length > 0);
  expect(readFileSync(seen, "utf8").trim()).toBe("/box");
});

test("a session no account can take is reported once and left in its pane", async () => {
  const now = Date.now();
  const session: Session = {
    agent: "claude",
    id: crypto.randomUUID(),
    title: "stuck",
    cwd: root,
    startedAt: now,
    account: "two",
    limited: { resetsAt: now + 60_000, at: now },
    place: { kind: "kiln", name: "claude-none" },
  };
  const settings: Settings = {
    ...defaults,
    agents: { ...defaults.agents, codex: [process.execPath], agy: [], muse: [], opencode: [], pi: [] },
    accounts: [{ agent: "claude", name: "two", home: join(root, "two") }],
  };
  const full = async (agent: string): Promise<never> => {
    throw new Error(`every ${agent} account is at its limit`);
  };
  const moved: string[] = [];
  const move = async (name: string) => {
    moved.push(name);
    return true;
  };
  const dir = join(root, "stuck-claims");
  const events = await failOverLimited([session], settings, now, dir, full, move, () => now);
  expect(events.map(failoverNotice)).toEqual([
    "stuck reached its usage limit: every claude account is at its limit. codex fallback unavailable: every codex account is at its limit",
  ]);
  expect(await failOverLimited([session], settings, now, dir, full, move, () => now)).toEqual([]);
  // An account that opens later takes it on the next look.
  const open = async () => ({ name: "default", env: {} });
  expect(
    (await failOverLimited([session], settings, now, dir, open, move, () => now)).map((event) => event.kind),
  ).toEqual(["moved"]);
  expect(moved).toEqual(["claude-none"]);
});

test("a live session explicitly pinned at launch stays in its pane when its account is spent", async () => {
  const now = Date.now();
  const command = join(root, "pinned-claude");
  writeFileSync(command, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const usage = spyOn(quota, "readQuota").mockResolvedValue([{ agent: "claude", windows: [], source: "none" }]);
  let name: string;
  try {
    const launched = await startFromPhone(
      "claude",
      root,
      "continue the work",
      {
        ...defaults,
        zoxide: false,
        agents: { ...defaults.agents, claude: [command] },
      },
      "default",
    );
    if (launched.kind !== "attach") throw new Error("pinned Claude fixture failed to start");
    name = launched.name;
  } finally {
    usage.mockRestore();
  }
  const session: Session = {
    id: "pinned-session",
    agent: "claude",
    account: "default",
    title: "pinned",
    cwd: root,
    startedAt: now,
    limited: { at: now, resetsAt: now + 60_000 },
    place: { kind: "kiln", name },
  };
  const route = async () => {
    throw new Error("unexpected route after an explicit pin");
  };
  const events = await failOverLimited([session], defaults, now, join(root, "pin-claims"), route);
  expect(events.map(failoverNotice)).toEqual([
    "pinned reached its usage limit: this run is pinned to Claude account default",
  ]);
  expect(tmux.exists(name)).toBe(true);
});

test("a session told to wrap up moves only while its account's usage shows it out of allowance", async () => {
  const now = Date.now();
  const session: Session = {
    agent: "claude",
    id: crypto.randomUUID(),
    title: "wrapped",
    cwd: root,
    startedAt: now - 2_000,
    account: "grace",
    limited: { at: now - 1_000 },
    pid: 7,
    place: { kind: "kiln", name: "claude-grace" },
  };
  const settings: Settings = { ...defaults, accounts: [{ agent: "claude", name: "grace", home: join(root, "grace") }] };
  const route = async () => {
    if (!open) throw new Error("every other claude account is at its limit");
    return { name: "two", env: {} };
  };
  let open = false;
  let quiet = false;
  const moved: string[] = [];
  const move = async (name: string) => {
    moved.push(name);
    return true;
  };
  const refused = () => session.limited?.at;
  const run = async (until: number | undefined, at = now) =>
    (
      await failOverLimited(
        [session],
        settings,
        at,
        join(root, "grace-claims"),
        route,
        move,
        refused,
        async () => until,
        () => quiet,
      )
    ).map((event) => event.kind);
  expect(await run(undefined)).toEqual([]);
  expect(await run(now + 3_600_000)).toEqual(["stuck"]);
  expect(spentUntil("claude", "grace", now)).toBe(now + 3_600_000);
  open = true;
  // Background work a restart would end holds the session where it is.
  expect(await run(undefined)).toEqual([]);
  expect(moved).toEqual([]);
  // The window the note was for has reset: a later full one is not this note's.
  expect(await run(now + 9_000_000, now + 3_600_000)).toEqual([]);
  expect(moved).toEqual([]);
  quiet = true;
  expect(await run(undefined)).toEqual(["moved"]);
  expect(await run(undefined)).toEqual([]);
  expect(moved).toEqual(["claude-grace"]);
});

test("a session stopped on one model's weekly allowance leaves the account open for every other model", async () => {
  const now = Date.now();
  const session: Session = {
    agent: "claude",
    id: crypto.randomUUID(),
    title: "fable",
    cwd: root,
    startedAt: now - 2_000,
    account: "model",
    limited: { resetsAt: now + 3_600_000, at: now - 1_000, limit: { kind: "model", label: "Fable limit" } },
    place: { kind: "kiln", name: "claude-fable" },
  };
  const settings: Settings = { ...defaults, accounts: [{ agent: "claude", name: "model", home: join(root, "model") }] };
  const route = async () => ({ name: "two", env: {} });
  const move = async () => true;
  const events = await failOverLimited([session], settings, now, join(root, "model-claims"), route, move, () => {
    return session.limited?.at;
  });
  expect(events.map(failoverNotice)).toEqual(["fable reached its Fable limit and moved to Claude account two"]);
  // The account's other models still answer, so nothing about it is spent: it can take new runs.
  expect(spentUntil("claude", "model", now)).toBeUndefined();
});

test("an account seen at its limit is reported once when the limit has gone, and never before its time", () => {
  const limited = mkdtempSync(join(tmpdir(), "kiln-limited-"));
  const at = Date.parse("2026-11-19T23:15:00Z");
  const account = (percent: number, extra: Partial<QuotaAccount> = {}): QuotaAccount => ({
    agent: "claude",
    name: "work",
    windows: [{ label: "5h", percent, resetsAt: at + 3_600_000 }],
    source: "claude-usage",
    ...extra,
  });
  expect(availableAgain([account(20)], at, limited)).toEqual([]);
  expect(availableAgain([account(100)], at, limited)).toEqual([]);
  // The provider's numbers fell early; the time it gave has not passed.
  expect(availableAgain([account(20)], at + 60_000, limited)).toEqual([]);
  expect(availableAgain([account(100, { needsLogin: true })], at + 3_700_000, limited)).toEqual([]);
  expect(availableAgain([account(0)], at + 3_700_000, limited)).toEqual(["claude account work"]);
  expect(availableAgain([account(0)], at + 3_800_000, limited)).toEqual([]);
});

test("a full OpenCode Go window is never seen at its limit, a recorded limit is reported when it passes", () => {
  const limited = mkdtempSync(join(tmpdir(), "kiln-limited-opencode-"));
  const at = Date.parse("2026-11-19T23:15:00Z");
  const go = (extra: Partial<QuotaAccount> = {}): QuotaAccount => ({
    agent: "opencode",
    windows: [{ label: "mo", percent: 100, resetsAt: at + 3_600_000 }],
    source: "opencode-go",
    ...extra,
  });
  expect(availableAgain([go()], at, limited)).toEqual([]);
  expect(availableAgain([go({ spentUntil: at + 3_600_000 })], at, limited)).toEqual([]);
  expect(availableAgain([go()], at + 3_700_000, limited)).toEqual(["opencode"]);
  expect(availableAgain([go()], at + 3_800_000, limited)).toEqual([]);
});

test("a Claude login with no alternate accounts falls back to Codex once, unless the directory is pinned to Claude", async () => {
  const now = Date.now();
  const session: Session = {
    agent: "claude",
    id: "codex-fallback",
    account: "default",
    title: "task",
    cwd: root,
    startedAt: now,
    limited: { resetsAt: now + 60_000, at: now },
    place: { kind: "kiln", name: "claude-codex-fallback" },
  };
  const attempts: string[] = [];
  const route = async (agent: string) => {
    attempts.push(agent);
    return { env: {} };
  };
  const move = async () => {
    throw new Error("unexpected Claude restart");
  };
  const receipt = "@handoff:codex-00000000-0000-4000-8000-000000000001";
  const moveCodex = async () => ({ child: "codex:child", receipt });
  const dir = join(root, "codex-claims");
  const failover = async (settings: Settings, claims = dir) => {
    // Codex has the most room here whatever this machine's real accounts have left.
    const usage = spyOn(quota, "readQuota").mockResolvedValue([
      { agent: "codex", name: "default", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
    ]);
    try {
      return await failOverLimited(
        [session],
        settings,
        now,
        claims,
        route,
        move,
        () => now,
        undefined,
        undefined,
        moveCodex,
      );
    } finally {
      usage.mockRestore();
    }
  };
  expect(
    (await failover({ ...defaults, agents: { ...defaults.agents, codex: [process.execPath] } })).map(failoverNotice),
  ).toEqual([
    `task reached its usage limit. Codex handoff started on account default as codex:child. Continuation unconfirmed. Check the first acknowledgment for this handoff with kiln msg handoff ${receipt}`,
  ]);
  expect(await failover({ ...defaults, agents: { ...defaults.agents, codex: [process.execPath] } })).toEqual([]);
  expect(attempts.slice(0, 2)).toEqual(["claude", "codex"]);
  attempts.length = 0;
  expect(
    (
      await failover(
        { ...defaults, pins: [{ agent: "claude", dir: root, account: "default" }] },
        join(root, "pinned-claims"),
      )
    )[0]?.kind,
  ).toBe("stuck");
  expect(attempts).toEqual(["claude"]);
});

test("a fallback blocked by a Codex startup prompt reports the blocker", async () => {
  const now = Date.now();
  const session: Session = {
    agent: "claude",
    id: "blocked-fallback",
    account: "default",
    title: "blocked",
    cwd: root,
    startedAt: now,
    limited: { resetsAt: now + 60_000, at: now },
    place: { kind: "kiln", name: "claude-blocked-fallback" },
  };
  const settings: Settings = {
    ...defaults,
    agents: {
      ...defaults.agents,
      codex: [process.execPath],
      claude: [],
      opencode: [],
      pi: [],
      muse: [],
      agy: [],
    },
  };
  const read = spyOn(quota, "readQuota").mockResolvedValue([
    { agent: "codex", name: "default", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
  ]);
  const moveCodex = async () => {
    throw new ProviderStartFailed("Codex did not start: Codex is waiting at the hook review prompt");
  };
  try {
    const route = async (agent: string) => {
      if (agent === "codex") return { env: {} };
      throw new Error(`${agent} is full`);
    };
    const events = await failOverLimited(
      [session],
      settings,
      now,
      join(root, "blocked-claims"),
      route,
      undefined,
      () => now,
      undefined,
      undefined,
      moveCodex,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "failed", agent: "codex" });
    expect(failoverNotice(events[0] as (typeof events)[number])).toBe(
      "blocked reached its usage limit and could not be restarted on Codex account default: Codex did not start: Codex is waiting at the hook review prompt",
    );
  } finally {
    read.mockRestore();
  }
});

test("a non-Error failover rejection is still reported as a failed move", async () => {
  const now = Date.now();
  const session: Session = {
    agent: "claude",
    id: "object-rejection",
    account: "default",
    title: "object",
    cwd: root,
    startedAt: now,
    limited: { resetsAt: now + 60_000, at: now },
    place: { kind: "kiln", name: "claude-object-rejection" },
  };
  const settings: Settings = {
    ...defaults,
    agents: { ...defaults.agents, codex: [process.execPath], claude: [], opencode: [], pi: [], muse: [], agy: [] },
  };
  const read = spyOn(quota, "readQuota").mockResolvedValue([
    { agent: "codex", name: "default", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
  ]);
  try {
    const route = async (agent: string) => {
      if (agent === "codex") return { env: {} };
      throw new Error(`${agent} is full`);
    };
    const moveCodex = async (): Promise<{ child: string }> => {
      throw { child: "bogus" };
    };
    const events = await failOverLimited(
      [session],
      settings,
      now,
      join(root, "object-claims"),
      route,
      undefined,
      () => now,
      undefined,
      undefined,
      moveCodex,
    );
    expect(events.map((event) => event.kind)).toEqual(["failed"]);
  } finally {
    read.mockRestore();
  }
});

test("a Codex session stopped on its limit moves to another account in a new pane", async () => {
  const now = Date.now();
  const session: Session = {
    agent: "codex",
    id: crypto.randomUUID(),
    title: "codex task",
    cwd: root,
    startedAt: now - 2_000,
    account: "default",
    activity: "idle",
    limited: {
      at: now - 1_000,
      resetsAt: now + 3_600_000,
      limit: { kind: "account", label: "usage limit" },
    },
    place: { kind: "kiln", name: "codex-fallback" },
  };
  const attempts: string[] = [];
  const route = async (agent: string, _settings: unknown, options: { skip?: readonly string[] } = {}) => {
    attempts.push(`${agent}:${(options.skip ?? []).join(",")}`);
    if (agent === "codex") return { name: "backup", env: { CODEX_HOME: "/tmp/codex-backup" } };
    throw new Error("unexpected provider fallback");
  };
  const moved: unknown[][] = [];
  const moveProvider = async (...args: unknown[]) => {
    moved.push(args);
    return { child: "codex:successor" };
  };
  const events = await failOverLimited(
    [session],
    defaults,
    now,
    join(root, "codex-claims"),
    route,
    undefined,
    () => undefined,
    undefined,
    undefined,
    moveProvider,
  );
  expect(events).toEqual([
    { kind: "handoff-started", agent: "codex", session, to: "backup", child: "codex:successor" },
  ]);
  expect(attempts).toEqual(["codex:default"]);
  expect(moved[0]?.[0]).toBe("codex");
  expect(moved[0]?.[6]).toBe("codex");
  expect(moved[0]?.[7]).toBe("codex task");
  expect(spentUntil("codex", "default", now)).toBe(now + 3_600_000);
});

test.each([true, false])(
  "a live Codex continuation starts with the transcript when spawn registration succeeds: %s",
  async (registered) => {
    const id = `claude-transcript-${registered}`;
    const name = `claude-original-${registered}`;
    const project = join(Bun.env.CLAUDE_CONFIG_DIR as string, "projects", "fixture");
    mkdirSync(project, { recursive: true });
    const transcript = join(project, `${id}.jsonl`);
    writeFileSync(transcript, "");
    const locks = join(root, "thread-writer-locks");
    mkdirSync(locks, { recursive: true });
    const received = join(root, "codex-prompt");
    const command = join(root, "fake-codex");
    writeFileSync(
      command,
      [
        "#!/bin/sh",
        'lock="$1"',
        'out="$2"',
        "shift 2",
        'for arg do prompt="$arg"; done',
        'printf "%s" "$prompt" > "$out"',
        'exec 3>"$lock"',
        "exec sleep 30",
      ].join("\n"),
      { mode: 0o755 },
    );
    expect(tmux.start(name, root, ["sleep", "30"], "Claude")).toBe(true);
    const settings = {
      ...defaults,
      agents: { ...defaults.agents, codex: [command, join(locks, `${crypto.randomUUID()}.lock`), received] },
    };
    const store = registered ? undefined : spyOn(savedSessions, "recordSpawn").mockReturnValue(false);
    const spawn = spyOn(Bun, "spawn");
    let launch: Awaited<ReturnType<typeof moveToProvider>>;
    try {
      launch = await moveToProvider("codex", name, id, root, { env: {} }, settings);
      const watch = spawn.mock.calls.find(([command]) => Array.isArray(command) && command.includes("watch"))?.[0];
      expect(watch?.slice(-6)).toEqual([
        "msg",
        "watch",
        expect.stringMatching(/^codex-/),
        registered ? "" : launch?.child,
        "",
        "",
      ]);
    } finally {
      store?.mockRestore();
      spawn.mockRestore();
    }
    expect(launch?.child).toStartWith("codex:");
    const receipt = launch?.receipt;
    if (registered) expect(receipt).toStartWith("@handoff:codex-");
    else expect(receipt).toBeUndefined();
    const prompt = readFileSync(received, "utf8");
    expect(prompt).toContain(
      `Read the full Claude transcript in sections, including later user instructions and child reports: ${transcript}`,
    );
    expect(prompt).toContain("Restore the persistent goal if the harness supports it.");
    expect(prompt).toContain("Acknowledge the outstanding scope in your first progress update");
    expect(prompt).toContain(`kiln msg send ${receipt ?? "@handoff:codex-"}`);
    expect(prompt).toContain("first concrete next action");
    expect(tmux.exists(name)).toBe(true);
  },
);

test.each([
  ["muse", "full"],
  ["muse", "failed before start"],
  ["agy", "full"],
  ["muse", "exited during discovery"],
] as const)("a watched refusal starts one interactive %s handoff when Codex is %s", async (provider, codex) => {
  const id = crypto.randomUUID();
  const successor = crypto.randomUUID();
  const name = `claude-${id}`;
  const project = join(Bun.env.CLAUDE_CONFIG_DIR as string, "projects", "fixture");
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${id}.jsonl`);
  writeFileSync(transcript, "");
  const log =
    provider === "muse"
      ? join(root, "muse", "sessions", "2026", "12", "01", successor, "session.jsonl")
      : join(root, "antigravity-cli", "conversations", `${successor}.db`);
  mkdirSync(dirname(log), { recursive: true });
  const wrapper = join(root, "muse-wrapper");
  writeFileSync(wrapper, '#!/bin/sh\n"$@" &\nwait\n', { mode: 0o755 });
  const received = join(root, `${successor}-prompt`);
  const fake = join(root, `fake-${provider}`);
  writeFileSync(
    fake,
    ["#!/bin/sh", 'exec 3>"$1"', "shift", 'out="$1"; shift', 'printf "%s\\n" "$@" > "$out"', "exec sleep 30"].join(
      "\n",
    ),
    { mode: 0o755 },
  );
  const now = Date.now();
  const session: Session = {
    agent: "claude",
    id,
    title: "task",
    account: "default",
    cwd: root,
    startedAt: now,
    limited: { resetsAt: now + 60_000, at: now },
    place: { kind: "kiln", name },
  };
  const codexCommand = join(root, `codex-${id}`);
  const actions = join(root, `actions-${id}`);
  writeFileSync(codexCommand, '#!/bin/sh\nprintf "action\\n" >> "$1"\nexit 1\n', { mode: 0o755 });
  const settings = {
    ...defaults,
    agents: {
      ...defaults.agents,
      codex: [codexCommand, actions],
      muse: [],
      [provider]: [...(provider === "muse" ? [wrapper] : []), fake, log, received],
    },
  };
  const route = async (agent: string) => {
    if (agent === "codex" && codex === "failed before start") rmSync(codexCommand);
    if (agent !== provider && !(agent === "codex" && codex !== "full")) throw new Error(`${agent} is full`);
    return { env: {} };
  };
  expect(tmux.start(name, root, ["sleep", "30"], "Claude")).toBe(true);
  // Exercise Codex first regardless of the machine's current Muse and Codex quotas.
  const usage = spyOn(quota, "readQuota").mockResolvedValue([
    { agent: "codex", name: "default", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
  ]);
  try {
    const check = () =>
      failOverLimited([session], settings, now, join(root, "handoff-claims"), route, undefined, () => now);
    if (codex === "exited during discovery") {
      expect((await check()).map((event) => event.kind)).toEqual(["unconfirmed"]);
      expect(await check()).toEqual([]);
      expect(readFileSync(actions, "utf8")).toBe("action\n");
      expect(existsSync(received)).toBe(false);
      return;
    }
    expect((await check()).map(failoverNotice)).toEqual([
      `task reached its usage limit. ${agentName(provider)} handoff started on account default as ${provider}:${successor}. Continuation unconfirmed.`,
    ]);
    expect(await check()).toEqual([]);
    const prompt = readFileSync(received, "utf8");
    expect(prompt).toStartWith(provider === "muse" ? "--\n" : "--prompt-interactive=");
    expect(prompt).toContain(transcript);
    expect(prompt).not.toContain("@handoff:");
  } finally {
    usage.mockRestore();
  }
});

test("an active scheduled Claude coordinator emits a quota error and creates one Codex successor for lease takeover", async () => {
  const now = Date.now();
  const id = crypto.randomUUID();
  const thread = crypto.randomUUID();
  const name = `claude-${id.replaceAll("-", "").slice(0, 20)}`;
  const project = join(Bun.env.CLAUDE_CONFIG_DIR as string, "projects", "fixture");
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${id}.jsonl`);
  writeFileSync(transcript, "");
  const scheduledBrief = "Scheduled /sweep mods full. Run sweep.py await-start mods --owner owner --hours 10.";
  const lock = join(root, "thread-writer-locks", `${thread}.lock`);
  mkdirSync(dirname(lock), { recursive: true });
  const received = join(root, `scheduled-codex-prompt-${id}`);
  const envfile = join(root, `scheduled-codex-env-${id}`);
  const starts = join(root, `scheduled-codex-starts-${id}`);
  const fake = join(root, `scheduled-codex-${id}`);
  writeFileSync(
    fake,
    [
      "#!/bin/sh",
      'lock="$1"; out="$2"; envfile="$3"; starts="$4"; shift 4',
      'printf "run\\n" >> "$starts"',
      'printf "%s\\n%s\\n" "$KILN_CONTINUATION" "$KILN_OUTBOX" > "$envfile"',
      'for arg do prompt="$arg"; done',
      'printf "%s" "$prompt" > "$out"',
      'exec 3>"$lock"',
      "exec sleep 30",
    ].join("\n"),
    { mode: 0o755 },
  );
  const session: Session = {
    agent: "claude",
    id,
    title: "Scheduled sweep",
    account: "default",
    cwd: root,
    startedAt: now,
    limited: { resetsAt: now + 60_000, at: now },
    place: { kind: "kiln", name },
  };
  const settings: Settings = {
    ...defaults,
    agents: {
      ...defaults.agents,
      codex: [fake, lock, received, envfile, starts],
      claude: [],
      opencode: [],
      pi: [],
      muse: [],
      agy: [],
    },
  };
  const read = spyOn(quota, "readQuota").mockResolvedValue([
    { agent: "codex", name: "default", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
  ]);
  const route = async (agent: string) => {
    if (agent === "codex") return { env: {} };
    throw new Error(`every ${agent} account is at its limit`);
  };
  let successorPane: string | undefined;
  try {
    expect(tmux.start(name, root, ["sleep", "30"], "Scheduled Claude")).toBe(true);
    savedSessions.recordSpawn({
      agent: "claude",
      id,
      cwd: root,
      title: "Scheduled sweep",
      pane: name,
      startedAt: now,
      brief: scheduledBrief,
      interactive: true,
    });
    const claims = join(root, "scheduled-handoff-claims");
    const events = await failOverLimited([session], settings, now, claims, route, undefined, () => session.limited?.at);
    expect(events).toMatchObject([
      { kind: "handoff-started", agent: "codex", to: "default", child: `codex:${thread}` },
    ]);
    expect(events[0]?.kind === "handoff-started" ? events[0].receipt : undefined).toStartWith("@handoff:codex-");
    // A second watcher sees the same refusal and must not launch another successor.
    expect(
      await failOverLimited([session], settings, now, claims, route, undefined, () => session.limited?.at),
    ).toEqual([]);
    expect(readFileSync(starts, "utf8").trim().split("\n")).toEqual(["run"]);
    const [capability, outbox] = readFileSync(envfile, "utf8").split("\n");
    expect(capability).toMatch(/^[0-9a-f-]+$/);
    expect(outbox).toBeTruthy();
    successorPane = basename(outbox as string);
    const record = savedSessions.spawnRecord(successorPane);
    expect(record).toMatchObject({
      agent: "codex",
      id: thread,
      pane: successorPane,
      replacedSessions: `claude:${id}`,
      handoffReceipt: events[0]?.kind === "handoff-started" ? events[0].receipt : undefined,
    });
    expect(record?.brief).toContain(scheduledBrief);
    expect(record?.brief).toContain(transcript);
    expect(tmux.exists(successorPane)).toBe(true);
    expect(savedSessions.codexReplacedSessions(thread, capability as string)).toEqual([`claude:${id}`]);
    const prompt = readFileSync(received, "utf8");
    const command = prompt.match(/`(env [^`]+ kiln msg send [^`]+ -)`/)?.[1];
    expect(command).toBeDefined();
    const receipt = record?.handoffReceipt as string;
    expect(handoffReceipt(receipt)).toBeUndefined();
    // Execute the brief's command with no inherited Kiln variables, as in a scrubbed Codex shell.
    const body = "Resume the mods sweep. First check the lease.";
    writeFileSync(
      join(root, "kiln"),
      `#!/bin/sh\nexec ${tmux.shellCommand([process.execPath, join(import.meta.dir, "index.ts")])} "$@"\n`,
      { mode: 0o755 },
    );
    const sent = Bun.spawnSync(["sh", "-c", command as string], {
      env: { PATH: `${root}:/usr/bin:/bin`, HOME: root, XDG_CONFIG_HOME: root },
      stdin: Buffer.from(body),
    });
    expect(sent.stderr.toString()).toBe("");
    expect(sent.exitCode).toBe(0);
    const watcher = watchSpawnExit(successorPane, "", "", "", 20);
    try {
      await until(() => !!handoffReceipt(receipt));
      expect(handoffReceipt(receipt)).toMatchObject({ from: `codex:${thread}`, to: receipt, body });
    } finally {
      tmux.kill(successorPane);
      await watcher;
      successorPane = undefined;
    }
  } finally {
    read.mockRestore();
    if (successorPane) tmux.kill(successorPane);
    tmux.kill(name);
  }
});

test("an agy conversation ending on a quota refusal spends the account and starts one handoff", async () => {
  const now = Date.now();
  const id = crypto.randomUUID();
  const home = mkdtempSync(join(tmpdir(), "kiln-agy-limit-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const conversations = join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(conversations, { recursive: true });
    const resetAt = now + 3_600_000;
    const db = new Database(join(conversations, `${id}.db`));
    try {
      db.run(
        "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, status INTEGER NOT NULL DEFAULT 0, step_payload BLOB)",
      );
      db.run("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (0, 17, 3, ?)", [
        agyQuotaErrorStep(now - 1_000, resetAt),
      ]);
    } finally {
      db.close();
    }
    const settings: Settings = {
      ...defaults,
      agents: {
        ...defaults.agents,
        agy: [process.execPath],
        codex: [process.execPath],
        claude: [],
        opencode: [],
        pi: [],
        muse: [],
      },
    };
    const session: Session = {
      agent: "agy",
      id,
      title: "agy task",
      cwd: root,
      startedAt: now - 2_000,
      activity: "idle",
      place: { kind: "kiln", name: `agy-${id}` },
    };
    const attempts: string[] = [];
    const route = async (agent: string) => {
      attempts.push(agent);
      if (agent === "agy") throw new Error("agy account default is at its limit");
      return { env: {} };
    };
    const moved: unknown[][] = [];
    const moveProvider = async (...args: unknown[]) => {
      moved.push(args);
      return { child: "codex:successor" };
    };
    const read = spyOn(quota, "readQuota").mockResolvedValue([
      { agent: "codex", name: "default", windows: [{ label: "wk", percent: 10 }], source: "codex-daemon" },
    ]);
    try {
      const dir = join(root, `agy-claims-${id}`);
      const events = await failOverLimited(
        [session],
        settings,
        now,
        dir,
        route,
        undefined,
        () => undefined,
        undefined,
        undefined,
        moveProvider,
      );
      expect(events).toMatchObject([
        { kind: "handoff-started", agent: "codex", session, to: "default", child: "codex:successor" },
      ]);
      expect(attempts).toEqual(["agy", "codex"]);
      expect(spentUntil("agy", "default", now)).toBe(resetAt);
      // The second watcher sees the moved claim and starts no second successor.
      expect(
        await failOverLimited(
          [session],
          settings,
          now,
          dir,
          route,
          undefined,
          () => undefined,
          undefined,
          undefined,
          moveProvider,
        ),
      ).toEqual([]);
      expect(moved).toHaveLength(1);
    } finally {
      read.mockRestore();
    }
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("a Claude failover landing on the account transfer chooser is surfaced once to the list and its parent", async () => {
  const now = Date.now();
  const parentId = crypto.randomUUID();
  const parent: Session = {
    agent: "claude",
    id: parentId,
    title: "parent",
    cwd: root,
    startedAt: now,
    account: "default",
    pid: 555,
    place: { kind: "kiln", name: `claude-parent-${parentId}` },
  };
  const id = crypto.randomUUID();
  const session: Session = {
    agent: "claude",
    id,
    title: "child",
    cwd: root,
    startedAt: now - 2_000,
    account: "default",
    limited: { resetsAt: now + 3_600_000, at: now - 1_000 },
    spawnParent: sessionIdentity(parent),
    place: { kind: "kiln", name: `claude-${id}` },
  };
  const settings: Settings = {
    ...defaults,
    accounts: [{ agent: "claude", name: "two", home: join(root, "two") }],
  };
  const route = async () => ({ name: "two", env: {} });
  const move = async () => true;
  const dir = join(root, `transfer-claims-${id}`);
  const pane = spyOn(tmux, "paneOutput").mockReturnValue(
    "This session belongs to another account\nChoose how to continue",
  );
  try {
    const events = await failOverLimited([parent, session], settings, now, dir, route, move, () => session.limited?.at);
    expect(events.map((event) => event.kind)).toEqual(["account-transfer"]);
    const notice = failoverNotice(events[0] as (typeof events)[number]);
    expect(notice).toStartWith("child: ");
    expect(notice).toContain("open it in kiln and choose");
    expect(
      pending().some(
        (message) =>
          message.to === sessionIdentity(parent) &&
          message.body.includes(`claude:${id}`) &&
          message.body.includes("open it in kiln and choose"),
      ),
    ).toBe(true);
    const calls = pane.mock.calls.length;
    expect(
      await failOverLimited([parent, session], settings, now, dir, route, move, () => session.limited?.at),
    ).toEqual([]);
    expect(pane.mock.calls.length).toBe(calls);

    // Another watcher, as the list is beside the phone server, shows it too without a second message to the parent.
    const told = () => pending().filter((message) => message.to === sessionIdentity(parent)).length;
    const other = (await import(`./account-failover?watcher=${id}`)) as typeof import("./account-failover");
    const waiting = { ...session, activity: "waiting" as const };
    const shown = await other.failOverLimited([parent, waiting], settings, now, dir, route, move);
    expect(shown.map((event) => event.kind)).toEqual(["account-transfer"]);
    expect(told()).toBe(1);

    // A later move that stops at the chooser again tells the parent again.
    const later = { resetsAt: now + 7_200_000, at: now + 1_000 };
    const again = [parent, { ...session, limited: later }];
    await failOverLimited(again, settings, now + 2_000, dir, route, move, () => later.at);
    expect(told()).toBe(2);
  } finally {
    pane.mockRestore();
  }
});

test("a moved Claude session waiting at the chooser is surfaced once while an absent chooser stays a normal move", async () => {
  const now = Date.now();
  const id = crypto.randomUUID();
  const session: Session = {
    agent: "claude",
    id,
    title: "moved",
    cwd: root,
    startedAt: now - 2_000,
    account: "default",
    limited: { resetsAt: now + 3_600_000, at: now - 1_000 },
    place: { kind: "kiln", name: `claude-${id}` },
  };
  const settings: Settings = {
    ...defaults,
    accounts: [{ agent: "claude", name: "two", home: join(root, "two") }],
  };
  const route = async () => ({ name: "two", env: {} });
  const move = async () => true;
  const dir = join(root, `waiting-claims-${id}`);
  const pane = spyOn(tmux, "paneOutput").mockReturnValue("Claude is ready");
  try {
    const first = await failOverLimited([session], settings, now, dir, route, move, () => session.limited?.at);
    expect(first.map((event) => event.kind)).toEqual(["moved"]);
    const waiting = { ...session, activity: "waiting" as const };
    pane.mockReturnValue('Choose an account\n"This session belongs to another account"');
    const second = await failOverLimited([waiting], settings, now, dir, route, move, () => session.limited?.at);
    expect(second.map((event) => event.kind)).toEqual(["account-transfer"]);
    expect(failoverNotice(second[0] as (typeof second)[number])).toContain("open it in kiln and choose");
    const calls = pane.mock.calls.length;
    expect(await failOverLimited([waiting], settings, now, dir, route, move, () => session.limited?.at)).toEqual([]);
    expect(pane.mock.calls.length).toBe(calls);
  } finally {
    pane.mockRestore();
  }
});
