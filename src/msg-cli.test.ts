import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as conversation from "./conversation";
import * as mailbox from "./mailbox";
import { isPeer, peekUnread, peerName } from "./mailbox";
import * as messages from "./messages";
import { runMsgCli } from "./msg-cli";
import { localComputerName } from "./session-list";
import * as sessions from "./sessions";
import * as settings from "./settings";
import * as tmux from "./tmux";

describe("peer identities", () => {
  test("a peer is an @name that cannot be read as a session", () => {
    expect(peerName("@nebula")).toBe("@nebula");
    expect(peerName("@nebula-ai:thread_1")).toBe("@nebula-ai:thread_1");
    expect(isPeer("@nebula")).toBe(true);
    expect(isPeer("opencode:ses_1")).toBe(false);
  });

  test("a name without the leading @ is refused, so an override cannot impersonate a session", () => {
    for (const raw of ["nebula", "@", "@a b", "@nebula\n"]) expect(() => peerName(raw)).toThrow();
  });
});

test("JSON inbox and peer sends work without session discovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-cli-"));
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../scripts/msg-cli-smoke.ts")], {
      env: { ...Bun.env, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await child.exited;
    expect(await new Response(child.stderr).text()).toBe("");
    expect(code).toBe(0);
    const output = await new Response(child.stdout).text();
    expect(output).toContain('"body": "reply"');
    expect(output).toContain('"to": "@receiver"');
    expect(output.match(/"body": "late"/g)).toHaveLength(2);
    expect(output).toContain("\n1\n");
    const view = Bun.spawn([process.execPath, join(import.meta.dir, "../scripts/msg-cli-smoke.ts")], {
      env: { ...Bun.env, XDG_STATE_HOME: root, CLAUDE_CONFIG_DIR: root, VIEW_ONLY: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await view.exited).toBe(0);
    expect(await new Response(view.stderr).text()).toBe("");
    const viewOutput = await new Response(view.stdout).text();
    expect(viewOutput).toContain("you: fixture prompt");
    expect(viewOutput).toContain("fixture answer");
    expect(viewOutput).toContain("Read notes.md");
    expect(viewOutput).toContain('"text": "ended answer"');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a waiting inbox rides out a busy database until its deadline (#368)", async () => {
  const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  const message = { id: "m1", from: "claude:a", to: "@waiter", body: "hi", createdAt: 1 };
  let reads = 0;
  const take = spyOn(mailbox, "takeUnread").mockImplementation(() => {
    if (++reads < 3) throw busy;
    return [message];
  });
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMsgCli(["inbox", "--as", "@waiter", "--json", "--wait", "5"]);
    expect(reads).toBe(3);
    expect(JSON.parse(String(printed.mock.calls[0]?.[0]))).toEqual([message]);
    // Without a wait there is no deadline to ride it out to.
    reads = 0;
    await expect(runMsgCli(["inbox", "--as", "@waiter", "--json"])).rejects.toThrow("database is locked");
  } finally {
    take.mockRestore();
    printed.mockRestore();
  }
});

test("a headless exec run that reads no messages is refused, never queued (#400)", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-refused-"));
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = root;
  const run = {
    agent: "codex",
    id: "0193-exec",
    pid: 41,
    startedAt: 1,
    activity: "working",
    codexExec: true,
    place: { kind: "job" },
  } as unknown as sessions.Session;
  const listening = { ...run, agent: "claude", id: "listening", codexExec: undefined, place: { kind: "elsewhere" } };
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const discovery = spyOn(sessions, "discovery").mockImplementation(
    () => async () => ({ sessions: [run, listening], missing: [] }) as never,
  );
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    await expect(runMsgCli(["send", "--as", "@tester", "codex:0193-exec", "status?"])).rejects.toThrow(
      "codex:0193-exec cannot receive messages: it is a headless codex exec run, which reads only its brief",
    );
    expect(peekUnread("codex:0193-exec")).toEqual([]);
    // A broadcast still reaches every session that can read it, and names the run it skipped.
    await runMsgCli(["send", "--as", "@tester", "--all", "status?"]);
    expect(peekUnread("codex:0193-exec")).toEqual([]);
    expect(peekUnread("claude:listening").map(({ body }) => body)).toEqual(["status?"]);
    expect(printed.mock.calls.map(([line]) => String(line))).toContain(
      "codex:0193-exec: not sent; it is a headless codex exec run, which reads only its brief",
    );
  } finally {
    hidden.mockRestore();
    discovery.mockRestore();
    printed.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a sandboxed child addresses its parent by full name without seeing the sessions (#264)", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-outbox-"));
  const outbox = Bun.env.KILN_OUTBOX;
  Bun.env.KILN_OUTBOX = root;
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue("kiln runs in a process namespace of its own");
  const discovery = spyOn(sessions, "discovery").mockImplementation(() => {
    throw new Error("a hidden caller must not discover sessions");
  });
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMsgCli(["send", "claude:parent-1", "done"]);
    const files = readdirSync(root).filter((file) => file.endsWith(".json"));
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(root, files[0] ?? ""), "utf8"))).toEqual({
      to: "claude:parent-1",
      body: "done",
    });
    expect(printed.mock.calls[0]?.[0]).toContain("claude:parent-1: queued");
    // A peer parent is a mailbox the sandbox cannot write either, so it goes through the outbox too (#333).
    await runMsgCli(["send", "@nebula", "peer done"]);
    const peerFiles = readdirSync(root).filter((file) => file.endsWith(".json") && !files.includes(file));
    expect(peerFiles.map((file) => JSON.parse(readFileSync(join(root, file), "utf8")))).toEqual([
      { to: "@nebula", body: "peer done" },
    ]);
    // Every other session is found only by discovery, so a broadcast still says why it cannot.
    await expect(runMsgCli(["send", "--all", "done"])).rejects.toThrow("name the recipient");
    // Without an outbox the message goes straight to the mailbox, where only a full name reaches anyone.
    delete Bun.env.KILN_OUTBOX;
    const state = Bun.env.XDG_STATE_HOME;
    Bun.env.XDG_STATE_HOME = root;
    try {
      await expect(runMsgCli(["send", "parent", "done"])).rejects.toThrow("name the recipient in full");
      await runMsgCli(["send", "claude:parent-1", "again"]);
      expect(peekUnread("claude:parent-1").map(({ body }) => body)).toEqual(["again"]);
    } finally {
      if (state === undefined) delete Bun.env.XDG_STATE_HOME;
      else Bun.env.XDG_STATE_HOME = state;
    }
  } finally {
    hidden.mockRestore();
    discovery.mockRestore();
    printed.mockRestore();
    if (outbox === undefined) delete Bun.env.KILN_OUTBOX;
    else Bun.env.KILN_OUTBOX = outbox;
    rmSync(root, { recursive: true, force: true });
  }
});

test("msg send forwards the original text to the remote mailbox once", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-remote-"));
  const transport = join(root, "transport.ts");
  const record = join(root, "message.json");
  writeFileSync(
    transport,
    `
    const [record, ...args] = Bun.argv.slice(2);
    await Bun.write(record, JSON.stringify({ args, text: await Bun.stdin.text() }));
    console.log(JSON.stringify([{ to: "claude:shared", delivered: false, reason: "Claude is working" }]));
  `,
  );
  const run: sessions.Session = {
    agent: "claude",
    id: "shared",
    startedAt: 1,
    cwd: "/root/projects",
    place: { kind: "remote" },
    remote: {
      device: {
        name: "work",
        device: "device-one",
        paths: ["/work"],
        remoteRoot: "/root/projects",
        transport: [process.execPath, transport, record],
      },
      name: "claude:shared",
      repository: "/root/projects",
    },
  };
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = root;
  const caller = spyOn(messages, "callerIdentity").mockReturnValue("claude:local");
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const discovery = spyOn(sessions, "discovery").mockImplementation(() => async () => ({
    sessions: [run],
    problem: "",
    stale: false,
  }));
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    const text = "--flag 'quoted value'\nnext line";
    await runMsgCli(["send", "--json", "--", "work/claude:shared", text]);
    expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
      args: [
        "device-one",
        "--",
        "kiln",
        "msg",
        "send",
        "--json",
        "--as",
        messages.replyAddress("claude:local"),
        "--",
        "claude:shared",
        "-",
      ],
      text,
    });
    expect(JSON.parse(String(printed.mock.calls[0]?.[0]))).toEqual([
      { to: "work/claude:shared", delivered: false, reason: "on work: Claude is working" },
    ]);
    expect(mailbox.pending()).toEqual([]);

    // The person's own phone message arrives as theirs, and stays here while the device cannot type it.
    writeFileSync(
      transport,
      `
      const [record, ...args] = Bun.argv.slice(2);
      await Bun.write(record, JSON.stringify({ args }));
      console.log(JSON.stringify([{ to: "claude:shared", delivered: false, held: true, reason: "someone is typing" }]));
    `,
    );
    const { id } = mailbox.post(messages.phoneSender("Pixel 9a"), "work/claude:shared", "post it");
    const [outcome] = await messages.flush([run]);
    expect(JSON.parse(readFileSync(record, "utf8")).args.slice(2)).toEqual([
      "kiln",
      "msg",
      "send",
      "--json",
      "--phone",
      "Pixel 9a",
      "--",
      "claude:shared",
      "-",
    ]);
    expect(outcome).toMatchObject({ delivered: false, reason: "on work: someone is typing" });
    expect(mailbox.pending().map((message) => message.id)).toEqual([id]);
  } finally {
    caller.mockRestore();
    hidden.mockRestore();
    discovery.mockRestore();
    printed.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("a message passed on from a phone is posted as the person's, never for an agent", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-phone-"));
  const run: sessions.Session = {
    agent: "claude",
    id: "shared",
    startedAt: 1,
    cwd: "/srv",
    place: { kind: "elsewhere" },
    activity: "working",
  };
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = root;
  const caller = spyOn(messages, "callerIdentity").mockReturnValue(undefined);
  const ancestor = spyOn(messages, "agentAncestor").mockReturnValue(undefined);
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const discovery = spyOn(sessions, "discovery").mockImplementation(() => async () => ({
    sessions: [run],
    problem: "",
    stale: false,
  }));
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const send = ["send", "--json", "--phone", "Pixel 9a", "--", "claude:shared", "post it"];
  try {
    await runMsgCli(send);
    expect(mailbox.pending()).toMatchObject([{ from: "phone:Pixel 9a", body: "post it" }]);

    // A turn in progress leaves it with the kiln that passed it on.
    const held = spyOn(messages, "heldBecause").mockReturnValue("Claude is working");
    await runMsgCli(send);
    held.mockRestore();
    expect(JSON.parse(String(printed.mock.calls.at(-1)?.[0]))).toEqual([
      { to: "claude:shared", delivered: false, held: true, reason: "Claude is working" },
    ]);
    expect(mailbox.pending()).toHaveLength(1);

    ancestor.mockReturnValue({ agent: "claude", pid: 1 });
    await expect(runMsgCli(send)).rejects.toThrow("--phone is for another computer's kiln");
    ancestor.mockReturnValue(undefined);
    caller.mockReturnValue("claude:other");
    await expect(runMsgCli(send)).rejects.toThrow("--phone is for another computer's kiln");
    expect(mailbox.pending()).toHaveLength(1);
  } finally {
    for (const spy of [caller, ancestor, hidden, discovery, printed]) spy.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a remote session is listed, sent to, read and interrupted by the name the list shows", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-device-"));
  const transport = join(root, "transport.ts");
  const calls = join(root, "calls");
  const row = {
    name: "claude:shared",
    agent: "claude",
    id: "shared",
    title: "Tidy the notes",
    cwd: "/root/projects",
    repository: "/root/projects",
    startedAt: 1,
    activity: "working",
  };
  const remoteSendKey = `device-one -- kiln msg send --json --as ${messages.replyAddress("@tester")} -- claude:shared -`;
  writeFileSync(
    transport,
    `
    import { appendFileSync } from "node:fs";
    const args = Bun.argv.slice(2).join(" ");
    appendFileSync(${JSON.stringify(calls)}, args + "\\n");
    const answers = {
      "device-one -- kiln --version": "kiln",
      "device-one -- kiln sessions --json": ${JSON.stringify([{ ...row, activity: "idle" }])},
      "device-one -- kiln msg view --json --cursor=7 -- claude:shared": { items: [{ id: "1", kind: "agent", text: "All done" }] },
      "device-one -- kiln msg interrupt --json -- claude:shared": { name: "claude:shared", interrupted: true },
      ${JSON.stringify(remoteSendKey)}: [{ to: "claude:shared", delivered: true }],
    };
    if (!answers[args]) process.exit(2);
    console.log(JSON.stringify(answers[args]));
  `,
  );
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = root;
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const loaded = spyOn(settings, "loadSettings").mockReturnValue({
    ...settings.defaults,
    remotes: [
      {
        name: "work",
        device: "device-one",
        paths: ["/work"],
        remoteRoot: "/root/projects",
        transport: [process.execPath, transport],
      },
    ],
  });
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const output = () => String(printed.mock.calls.at(-1)?.[0]);
  try {
    await runMsgCli(["list", "--json"]);
    expect(JSON.parse(output())).toContainEqual(
      expect.objectContaining({
        name: "work/claude:shared",
        aliases: ["claude:shared"],
        title: "Tidy the notes",
        delivery: "now",
      }),
    );
    await runMsgCli(["send", "--as", "@tester", "work/claude:shared", "status?"]);
    expect(output()).toBe("work/claude:shared: delivered");
    await runMsgCli(["view", "--cursor", "7", "work/claude:shared"]);
    expect(output()).toBe("agent: All done");
    await runMsgCli(["interrupt", "work/claude:shared"]);
    expect(output()).toBe("work/claude:shared: interrupted");

    writeFileSync(transport, "process.exit(255);");
    await runMsgCli(["send", "--as", "@tester", "work/claude:shared", "still there?"]);
    expect(output()).toContain("work/claude:shared: queued");
    expect(mailbox.pending().map((message) => message.body)).toEqual(["still there?"]);
  } finally {
    printed.mockRestore();
    loaded.mockRestore();
    hidden.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("a session named in full is read without listing the sessions", async () => {
  const listed = spyOn(sessions, "discovery");
  const read = spyOn(conversation, "namedConversationReader").mockReturnValue(() => ({
    items: [{ id: "1", at: 1, kind: "agent", text: "All done" }],
    cursor: "1",
    reset: true,
  }));
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMsgCli(["view", "claude:shared"]);
    expect(printed.mock.calls.at(-1)?.[0]).toBe("agent: All done");
    expect(listed).not.toHaveBeenCalled();
  } finally {
    printed.mockRestore();
    read.mockRestore();
    listed.mockRestore();
  }
});

test("a local typo does not discover configured remotes", async () => {
  const run = {
    agent: "codex",
    id: "local",
    activity: "idle",
    place: { kind: "job" },
  } as unknown as sessions.Session;
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const configured = {
    name: "phone",
    device: "phone",
    paths: [],
    remoteRoot: "/",
    transport: [],
  } as never;
  const loaded = spyOn(settings, "loadSettings").mockReturnValue({
    ...settings.defaults,
    remotes: [configured],
  });
  const requested: unknown[] = [];
  const discovery = spyOn(sessions, "discovery").mockImplementation(() => async (options) => {
    requested.push(options);
    return { sessions: [run], missing: undefined } as never;
  });
  try {
    await expect(runMsgCli(["send", "missing", "status?"])).rejects.toThrow("no running session");
    expect(requested).toHaveLength(1);
    expect((requested[0] as { remotes: unknown[] }).remotes).toEqual([]);
    // A full name is also looked for on configured remotes, and still reports the original miss when found nowhere.
    await expect(runMsgCli(["send", "codex:missing", "status?"])).rejects.toThrow(
      "no running session is called codex:missing",
    );
    expect((requested[1] as { remotes: unknown[] }).remotes).toEqual([]);
    expect((requested[2] as { remotes: unknown[] }).remotes).toEqual([configured]);
  } finally {
    hidden.mockRestore();
    loaded.mockRestore();
    discovery.mockRestore();
  }
});

test("msg send tells the sender when a waiting Claude session shows its account transfer chooser", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-chooser-"));
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = root;
  const waiting = {
    agent: "claude",
    id: "c1",
    cwd: "/repo",
    startedAt: 0,
    activity: "waiting",
    place: { kind: "kiln", name: "claude-1" },
  } as unknown as sessions.Session;
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const shown = spyOn(tmux, "screen").mockReturnValue({
    text: "This session belongs to another account\nChoose how to continue",
    width: 80,
  });
  const loaded = spyOn(settings, "loadSettings").mockReturnValue({
    ...settings.defaults,
    accounts: [],
    remotes: [],
  });
  const discovery = spyOn(sessions, "discovery").mockImplementation(
    () => async () => ({ sessions: [waiting], missing: [] }) as never,
  );
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMsgCli(["send", "--as", "@tester", "claude:c1", "status?"]);
    const output = printed.mock.calls.map(([line]) => String(line)).join("\n");
    expect(output).toContain("claude:c1: queued");
    expect(output).toContain("This session belongs to another account");
    expect(output).toContain("open it in kiln and choose");
  } finally {
    printed.mockRestore();
    discovery.mockRestore();
    loaded.mockRestore();
    shown.mockRestore();
    hidden.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    rmSync(root, { recursive: true, force: true });
  }
});

test("msg list adds a computer field to --json and a computer column when remotes exist", async () => {
  const local: sessions.Session = {
    agent: "claude",
    id: "local-1",
    title: "Fix alpha",
    cwd: "/repo/a",
    startedAt: 1,
    activity: "idle",
    place: { kind: "elsewhere" },
  };
  const remote: sessions.Session = {
    agent: "codex",
    id: "remote-1",
    title: "Fix beta",
    cwd: "/srv/a",
    startedAt: 2,
    activity: "idle",
    place: { kind: "remote" },
    remote: {
      device: { name: "work", device: "device-one", paths: [], remoteRoot: "/srv", transport: [] },
      name: "codex:remote-1",
      repository: "/srv/a",
    },
  };
  const device = remote.remote?.device;
  if (!device) throw new Error("expected remote device");
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const loaded = spyOn(settings, "loadSettings").mockReturnValue({
    ...settings.defaults,
    remotes: [device],
  });
  const discovery = spyOn(sessions, "discovery").mockImplementation(
    () => async () => ({ sessions: [local, remote], missing: [] }) as never,
  );
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMsgCli(["list", "--json"]);
    const json = JSON.parse(String(printed.mock.calls.at(-1)?.[0]));
    expect(json.map((row: { computer: string }) => row.computer)).toEqual([localComputerName(), "work"]);
    expect(json[1]).toMatchObject({ name: "work/codex:remote-1", agent: "codex", title: "Fix beta" });

    await runMsgCli(["list"]);
    const lines = printed.mock.calls.slice(-2).map(([line]) => String(line));
    expect(lines[0]).toContain(`  ${localComputerName()}`);
    expect(lines[1]).toMatch(/\swork\s+idle\s/);

    loaded.mockReturnValue({ ...settings.defaults, remotes: [] });
    discovery.mockImplementation(() => async () => ({ sessions: [local], missing: [] }) as never);
    await runMsgCli(["list"]);
    expect(String(printed.mock.calls.at(-1)?.[0])).not.toContain(localComputerName());
    await runMsgCli(["list", "--json"]);
    expect(JSON.parse(String(printed.mock.calls.at(-1)?.[0]))[0].computer).toBe(localComputerName());
  } finally {
    hidden.mockRestore();
    loaded.mockRestore();
    discovery.mockRestore();
    printed.mockRestore();
  }
});

test("a bare full name reaches a session on one remote for send, view and interrupt, and names both matches", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-bare-remote-"));
  const transport = join(root, "transport.ts");
  writeFileSync(
    transport,
    `
    const args = Bun.argv.slice(2).join(" ");
    if (args.endsWith("kiln --version")) console.log(JSON.stringify("kiln"));
    else if (args.includes(" msg view ")) console.log(JSON.stringify({ items: [{ id: "1", kind: "agent", text: "remote answer" }], cursor: "1", reset: true }));
    else if (args.includes(" msg interrupt ")) console.log(JSON.stringify({ name: "claude:shared", interrupted: true }));
    else if (args.includes(" msg send ")) console.log(JSON.stringify([{ to: "claude:shared", delivered: true }]));
    else process.exit(2);
  `,
  );
  const deviceOne = {
    name: "work",
    device: "device-one",
    paths: [],
    remoteRoot: "/srv",
    transport: [process.execPath, transport],
  };
  const deviceTwo = { ...deviceOne, name: "home", device: "device-two" };
  const remoteSession = (device: typeof deviceOne): sessions.Session => ({
    agent: "claude",
    id: "shared",
    cwd: "/srv",
    startedAt: 1,
    activity: "idle",
    place: { kind: "remote" },
    remote: { device, name: "claude:shared", repository: "/srv" },
  });
  let remotes = [deviceOne];
  let listed = [remoteSession(deviceOne)];
  const state = Bun.env.XDG_STATE_HOME;
  const claudeHome = Bun.env.CLAUDE_CONFIG_DIR;
  Bun.env.XDG_STATE_HOME = root;
  Bun.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const loaded = spyOn(settings, "loadSettings").mockImplementation(() => ({ ...settings.defaults, remotes }));
  const discovery = spyOn(sessions, "discovery").mockImplementation(
    () => async (options) => ({ sessions: options?.remotes?.length ? listed : [], missing: undefined }) as never,
  );
  const printed = spyOn(console, "log").mockImplementation(() => {});
  const output = () => String(printed.mock.calls.at(-1)?.[0]);
  try {
    await runMsgCli(["send", "claude:shared", "ping"]);
    expect(output()).toBe("work/claude:shared: delivered");
    await runMsgCli(["view", "claude:shared"]);
    expect(output()).toBe("agent: remote answer");
    await runMsgCli(["interrupt", "claude:shared"]);
    expect(output()).toBe("work/claude:shared: interrupted");

    remotes = [deviceOne, deviceTwo];
    listed = [remoteSession(deviceOne), remoteSession(deviceTwo)];
    const error = await runMsgCli(["send", "claude:shared", "ping"]).catch((caught: Error) => caught);
    expect(String(error?.message)).toContain("work/claude:shared");
    expect(String(error?.message)).toContain("home/claude:shared");
  } finally {
    printed.mockRestore();
    discovery.mockRestore();
    loaded.mockRestore();
    hidden.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    if (claudeHome === undefined) delete Bun.env.CLAUDE_CONFIG_DIR;
    else Bun.env.CLAUDE_CONFIG_DIR = claudeHome;
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("send falls back to awaySender, survives a failing remote listing, and never forwards a forwarded message", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-away-"));
  const transport = join(root, "transport.ts");
  writeFileSync(
    transport,
    `
    const args = Bun.argv.slice(2).join(" ");
    if (args.endsWith("kiln --version")) console.log(JSON.stringify("kiln"));
    else if (args.includes(" msg send ")) console.log(JSON.stringify([{ to: "claude:shared", delivered: true }]));
    else process.exit(2);
  `,
  );
  const device = {
    name: "work",
    device: "device-one",
    paths: [],
    remoteRoot: "/",
    transport: [process.execPath, transport],
  };
  const onRemote: sessions.Session = {
    agent: "claude",
    id: "shared",
    cwd: "/srv",
    startedAt: 1,
    activity: "idle",
    place: { kind: "remote" },
    remote: { device, name: "claude:shared", repository: "/" },
  };
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = root;
  mailbox.post("@desk:claude:away", "claude:local", "earlier from away");
  const remoteDiscoveries: unknown[] = [];
  let failRemotes = false;
  const hidden = spyOn(tmux, "sessionsHidden").mockResolvedValue(undefined);
  const loaded = spyOn(settings, "loadSettings").mockReturnValue({ ...settings.defaults, remotes: [device] });
  const discovery = spyOn(sessions, "discovery").mockImplementation(() => async (options) => {
    const targets = options?.remotes ?? [];
    if (!targets.length) return { sessions: [], missing: undefined } as never;
    remoteDiscoveries.push(targets);
    if (failRemotes) throw new Error("remotes unavailable");
    return { sessions: [onRemote], missing: undefined } as never;
  });
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMsgCli(["send", "--json", "claude:away", "one"]);
    expect(JSON.parse(String(printed.mock.calls.at(-1)?.[0]))).toEqual([
      {
        to: "@desk:claude:away",
        delivered: false,
        reason: "queued; its computer collects it while kiln runs there",
      },
    ]);
    await runMsgCli(["send", "claude:away", "two"]);
    expect(printed.mock.calls.at(-1)?.[0]).toBe(
      "@desk:claude:away: queued; its computer collects it while kiln runs there",
    );
    await runMsgCli(["send", "@plain", "three"]);
    expect(String(printed.mock.calls.at(-1)?.[0])).toContain("read with kiln msg inbox --as @plain");
    // Reading a remote program's mailbox here would take the answer before its computer collects it.
    await runMsgCli(["send", "@desk:nebula", "hi"]);
    expect(printed.mock.calls.at(-1)?.[0]).toBe("@desk:nebula: queued; its computer collects it while kiln runs there");

    failRemotes = true;
    await runMsgCli(["send", "claude:away", "four"]);
    expect(mailbox.peekUnread("@desk:claude:away").map((message) => message.body)).toEqual(["one", "two", "four"]);
    failRemotes = false;

    // A phone message or one sent as another computer's peer is not forwarded on to a remote session.
    const caller = spyOn(messages, "callerIdentity").mockReturnValue(undefined);
    const ancestor = spyOn(messages, "agentAncestor").mockReturnValue(undefined);
    try {
      remoteDiscoveries.length = 0;
      await expect(runMsgCli(["send", "--phone", "Pixel", "claude:shared", "hi"])).rejects.toThrow(
        "no running session is called claude:shared",
      );
      await expect(runMsgCli(["send", "--as", "@desk:claude:other", "claude:shared", "hi"])).rejects.toThrow(
        "no running session is called claude:shared",
      );
      await expect(runMsgCli(["send", "--as", "@desk:claude:other", "claude:away", "hi"])).rejects.toThrow(
        "no running session is called claude:away",
      );
      expect(remoteDiscoveries).toEqual([]);
      await runMsgCli(["send", "claude:shared", "direct"]);
      expect(printed.mock.calls.at(-1)?.[0]).toBe("work/claude:shared: delivered");
    } finally {
      caller.mockRestore();
      ancestor.mockRestore();
    }
  } finally {
    printed.mockRestore();
    discovery.mockRestore();
    loaded.mockRestore();
    hidden.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("inbox collects from remotes only after a local read, in one pass without --wait and in background with it", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-msg-inbox-collect-"));
  const state = Bun.env.XDG_STATE_HOME;
  Bun.env.XDG_STATE_HOME = root;
  const device = { name: "work", device: "device-one", paths: [], remoteRoot: "/", transport: [] };
  mailbox.post("@me", "work/claude:you", "sent to remote");
  const loaded = spyOn(settings, "loadSettings").mockReturnValue({ ...settings.defaults, remotes: [device] });
  const collect = spyOn(messages, "collectReplies").mockImplementation(async () => {
    mailbox.post("work/claude:you", "@me", "collected", undefined, Date.now(), "away:work:c1");
  });
  const background = spyOn(messages, "collectInBackground").mockImplementation(() => {
    mailbox.post("work/claude:you", "@me", "background reply", undefined, Date.now(), "away:work:c2");
    return true;
  });
  const printed = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runMsgCli(["inbox", "--as", "@me", "--json"]);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(printed.mock.calls.at(-1)?.[0]))).toMatchObject([
      { body: "collected", from: "work/claude:you" },
    ]);

    mailbox.post("claude:local", "@me", "local first");
    collect.mockClear();
    await runMsgCli(["inbox", "--as", "@me", "--json"]);
    expect(collect).not.toHaveBeenCalled();
    expect(JSON.parse(String(printed.mock.calls.at(-1)?.[0]))).toMatchObject([{ body: "local first" }]);

    await runMsgCli(["inbox", "--as", "@me", "--peek", "--wait", "5", "--json"]);
    expect(background).toHaveBeenCalled();
    expect(JSON.parse(String(printed.mock.calls.at(-1)?.[0]))).toMatchObject([{ body: "background reply" }]);
  } finally {
    printed.mockRestore();
    background.mockRestore();
    collect.mockRestore();
    loaded.mockRestore();
    if (state === undefined) delete Bun.env.XDG_STATE_HOME;
    else Bun.env.XDG_STATE_HOME = state;
    rmSync(root, { recursive: true, force: true });
  }
});
