// kiln loads this into the Pi sessions it starts (`pi -e`). It reports the session's identity,
// title and activity to a private file that kiln's session list reads, and passes on messages
// other agents leave for it through `kiln msg send`.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function status(pi) {
  const directory = process.env.KILN_PI_STATUS_DIR || join(process.env.XDG_RUNTIME_DIR || tmpdir(), "kiln-pi");
  const path = join(directory, `${process.pid}.json`);
  const inbox = join(directory, `${process.pid}.inbox`);
  let running = false;
  let prompts = 0;
  let watcher;

  // Each message is one file, removed before it is sent so it is never sent twice. A follow-up waits for
  // any turn in progress and starts one when Pi is idle.
  function deliver() {
    let names;
    try {
      names = readdirSync(inbox)
        .filter((name) => name.endsWith(".json"))
        .sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(inbox, name);
      let text;
      try {
        text = JSON.parse(readFileSync(path, "utf8")).text;
        rmSync(path);
      } catch {
        continue;
      }
      if (typeof text === "string" && text) pi.sendUserMessage(text, { deliverAs: "followUp" });
    }
  }

  function firstPrompt(manager) {
    for (const entry of manager.getBranch()) {
      if (entry.type !== "message" || entry.message?.role !== "user") continue;
      const content = entry.message.content;
      const text = typeof content === "string" ? content : content?.find((part) => part.type === "text")?.text;
      const line = text?.trim().split("\n")[0];
      if (line) return line.slice(0, 80);
    }
    return undefined;
  }

  // When this process started, in ms, computed as kiln's processStartedAt does: its start in clock ticks (USER_HZ, 100 a
  // second) after the boot time /proc/stat gives.
  function startedAt() {
    const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    const booted = Number(/^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
    return booted * 1_000 + ticks * 10;
  }

  function write(ctx) {
    const manager = ctx.sessionManager;
    const record = {
      pid: process.pid,
      // The process start time tells kiln this file is not a leftover from a reused pid.
      startedAt: startedAt(),
      sessionId: manager.getSessionId(),
      sessionFile: manager.getSessionFile(),
      parentFile: manager.getHeader()?.parentSession,
      title: manager.getSessionName() ?? firstPrompt(manager),
      activity: prompts ? "waiting" : running ? "working" : "idle",
      updatedAt: Date.now(),
    };
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, JSON.stringify(record), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }

  pi.on("session_start", (_event, ctx) => {
    write(ctx);
    // Started here rather than in the factory, which can run without a session.
    if (!watcher) {
      mkdirSync(inbox, { recursive: true, mode: 0o700 });
      watcher = watch(inbox, deliver);
      deliver();
    }
  });
  pi.on("session_info_changed", (_event, ctx) => write(ctx));
  pi.on("agent_start", (_event, ctx) => {
    running = true;
    write(ctx);
  });
  // Retries, compaction and queued work can follow `agent_end`; only a settled run is idle.
  pi.on("agent_settled", (_event, ctx) => {
    running = false;
    write(ctx);
  });
  pi.on("ui_prompt_start", (_event, ctx) => {
    prompts++;
    write(ctx);
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    prompts = Math.max(0, prompts - 1);
    write(ctx);
  });
  pi.on("session_shutdown", () => {
    watcher?.close();
    rmSync(path, { force: true });
    rmSync(inbox, { recursive: true, force: true });
  });
}
