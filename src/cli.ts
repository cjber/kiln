import packageJson from "../package.json";
import { listSessions, summarise } from "./sessions";
import { loadSettings } from "./settings";
import { cachedStatus } from "./status-cache";

const usage = `usage: kiln            open the session list
       kiln sessions --json       print this device's sessions as JSON
       kiln start <agent|auto> --dir PATH [--prompt TEXT] [--account NAME] [--phone] --json
       kiln run [--plan] [--exclusive] [--memory MiB] [--disk MiB] [--cores N] [--max-wait SEC] -- PROGRAM [ARG...]
       kiln room [--json] [--last]   show local capacity and jobs or recent results
       kiln room --json --dir PATH --branch NAME
                                   print available memory and whether PATH is ready to start in
       kiln status     print session counts (used by the in-session status bar)
       kiln resume <name...|--all> [--prompt TEXT]
                                  resume sessions a restart stopped, one at a time; no names lists them
       kiln reconnect <name>      reconnect an unknown Codex Kiln pane using its existing thread id
       kiln attach <name>         open a session's terminal, as Enter does in the list; name as in kiln msg list
       kiln close [name...]       close, archive or forget sessions as x does in the list; no names lists them
       kiln serve [--port 7437] [--origin https://host | --local]
                                  start phone access; --local skips tunnel setup and the invitation
       kiln setup [--port 7437] [--origin https://host]
                                  keep phone access running as a user service and print a pairing QR
       kiln pair [https-origin]          print a five-minute phone invitation; the origin defaults to your Tailscale HTTPS name
       kiln devices               list paired phones
       kiln revoke <device-id>    revoke a phone
       kiln edits [name] [--json|--follow]
                                  what each prompt changed; --follow streams new edits as JSON lines
       kiln blame <file> [--json] which session and prompt wrote each line of a file
       kiln login <agent> <name> [provider]  sign in to a claude, codex, muse, opencode or pi account from [[accounts]]
       kiln accounts [--json]     every agent account: usage, whether a run can start on it, its pins
       kiln accounts capture-agy       record Antigravity status line quota from stdin
       kiln accounts reset-limit NAME  forget a recorded Claude refusal after a provider reset
       kiln accounts adopt [--dry-run]
                                  add each mclaude Claude account to [[accounts]], with no new login
       kiln skills list|share|sync    manage shared skills
       kiln msg list|send|inbox|whoami|spawn    let running agents message and start each other
       kiln project list|show|send|open|spawn|remember|brief
                                  run a stream of work through one coordinator session and its threads
       kiln schedule list|log|run|pause|resume
                                  work kiln serve starts at set times
       kiln mcp                   serve kiln messages and GitHub pull request and workflow run events to Claude Code
                                  over MCP (stdio); register with: claude mcp add -s user kiln -- kiln mcp
       kiln msg spawn <agent> [--dir PATH] [--title T] [--model M] [--account NAME] [--interactive] -- <prompt>
                                   start a headless agent in kiln's tmux, as a child of the calling session if any;
                                   --interactive (claude) starts its terminal UI so you can attach and watch
       agents: npx skills add cjber/kiln installs the kiln skill
       kiln --version`;

/** Anything but the bare TUI is handled here; an unknown argument is an error. */
export async function runCli(args: string[]): Promise<number | undefined> {
  const [command] = args;
  if (command === undefined) return undefined;
  if (command === "_transcripts") {
    const { refreshTranscripts } = await import("./transcript");
    try {
      refreshTranscripts();
      return 0;
    } catch {
      // Another reader owns the queue, or a later snapshot will retry.
      return 1;
    }
  }
  if (command === "sessions" || command === "start") {
    try {
      if (command === "start") {
        const { runStartCli } = await import("./launcher");
        return await runStartCli(args.slice(1));
      }
      if (args.length !== 2 || args[1] !== "--json") throw new Error("usage: kiln sessions --json");
      loadSettings();
      const { localSessionRows } = await import("./remote-sessions");
      console.log(JSON.stringify(await localSessionRows()));
      return 0;
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : `${command} failed`}`);
      return 2;
    }
  }
  if (command === "run" || command === "room") {
    try {
      const { runJobsCli } = await import("./jobs-cli");
      return await runJobsCli(command, args.slice(1));
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "job failed"}`);
      return 2;
    }
  }
  if (command === "skills") {
    try {
      const { runSkillsCli } = await import("./skills-cli");
      runSkillsCli(args.slice(1));
      return 0;
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "skills command failed"}`);
      return 2;
    }
  }
  if (command === "edits" || command === "blame") {
    try {
      const { runEditsCli } = await import("./edits-cli");
      await runEditsCli(command, args.slice(1));
      return 0;
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : `${command} failed`}`);
      return 2;
    }
  }
  if (command === "login") {
    try {
      const { runLoginCli } = await import("./accounts");
      return await runLoginCli(args.slice(1), loadSettings());
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "login failed"}`);
      return 2;
    }
  }
  if (command === "accounts") {
    try {
      const { runAccountsCli } = await import("./accounts-cli");
      await runAccountsCli(args.slice(1), loadSettings());
      return 0;
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "accounts command failed"}`);
      return 2;
    }
  }
  if (command === "msg") {
    try {
      const { runMsgCli } = await import("./msg-cli");
      await runMsgCli(args.slice(1));
      return 0;
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "msg command failed"}`);
      return 2;
    }
  }
  if (command === "project" || command === "schedule") {
    try {
      if (command === "project") {
        const { runProjectCli } = await import("./project-cli");
        return await runProjectCli(args.slice(1));
      }
      const { runScheduleCli } = await import("./schedule-cli");
      return await runScheduleCli(args.slice(1));
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : `${command} command failed`}`);
      return 2;
    }
  }
  if (command === "reconnect") {
    try {
      const { reconnectCodex } = await import("./launcher");
      const sessions = await listSessions({ kitty: false });
      if (args.length !== 2) throw new Error("usage: kiln reconnect <name>");
      const session = sessions.find(
        (item) => item.agent === "codex" && (item.id === args[1] || `${item.agent}:${item.id}` === args[1]),
      );
      if (!session) throw new Error(`no Codex session "${args[1]}"`);
      const result = await reconnectCodex(session, loadSettings());
      if ("problem" in result) throw new Error(result.problem);
      console.log(`reconnected ${args[1]} in ${result.name}`);
      return 0;
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "reconnect failed"}`);
      return 2;
    }
  }
  if (["serve", "setup", "pair", "devices", "revoke"].includes(command)) {
    try {
      const { Pairing, serverOrigin } = await import("./pairing");
      if (command === "serve") {
        const { serveOptions, setupTailscale, tailscaleOrigin, printInvitation } = await import("./serve");
        const options = serveOptions(args.slice(1));
        loadSettings();
        const { startServer } = await import("./server");
        const { keepAwake } = await import("./awake");
        const pairing = new Pairing();
        let server: ReturnType<typeof startServer> | undefined;
        try {
          const origin = options.local ? undefined : (options.origin ?? (await tailscaleOrigin()));
          server = startServer({ port: options.port, pairing, origin, awake: keepAwake() });
          console.log(`kiln: listening on http://127.0.0.1:${server.port}`);
          // The tunnel is pointed at the port only once this server holds it.
          if (origin && !options.origin) await setupTailscale(server.port ?? options.port);
          if (origin) {
            console.log(`kiln: phone and browser access at ${origin}`);
            // A service's log is no place for a pairing code, even a short-lived one.
            if (process.stdout.isTTY) await printInvitation(pairing, origin);
            else console.log(`kiln: run kiln pair ${origin} to add a phone`);
          }
        } catch (error) {
          server?.stop();
          pairing.close();
          throw error;
        }
        const { startScheduler } = await import("./schedules");
        const scheduler = startScheduler();
        const stop = () => {
          scheduler.stop();
          server.stop();
          pairing.close();
          process.exit(0);
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        const { watchExecutable } = await import("./serve");
        watchExecutable(() => {
          // systemd names each run of a unit; under it the restart policy starts the new version.
          if (process.env.INVOCATION_ID) {
            console.log("kiln: kiln was upgraded; exiting so the service starts the new version");
            stop();
          } else console.log("kiln: kiln was upgraded; restart kiln serve to run the new version");
        });
        await new Promise(() => {});
      }
      if (command === "setup") {
        loadSettings();
        const { runSetup, spawn } = await import("./setup");
        const origin = await runSetup(args.slice(1));
        const { printInvitation } = await import("./serve");
        const pairing = new Pairing();
        try {
          await printInvitation(pairing, origin);
        } finally {
          pairing.close();
        }
        // A tunnel of your own has no Tailscale Serve to put OpenCode's web UI on.
        if (!args.includes("--origin")) {
          const { setupOpencodeWeb } = await import("./opencode-web");
          console.log(`kiln: ${(await setupOpencodeWeb(origin, { run: spawn })).note}`);
        }
        return 0;
      }
      if ((command === "devices" && args.length !== 1) || (command === "revoke" && args.length !== 2))
        throw new Error(usage);
      const pairing = new Pairing();
      try {
        switch (command) {
          case "pair": {
            const positional = args.slice(1).filter((arg) => arg !== "--qr");
            if (positional.length > 1) throw new Error(usage);
            const { printInvitation, tailscaleOrigin } = await import("./serve");
            const origin = positional[0] ? serverOrigin(positional[0] ?? "") : await tailscaleOrigin();
            await printInvitation(pairing, origin);
            return 0;
          }
          case "devices":
            for (const device of pairing.devices()) {
              console.log(`${device.id}  ${device.name}`);
              for (const start of pairing.starts(device.id))
                console.log(`  started ${start.agent} in ${start.directory} at ${new Date(start.at).toISOString()}`);
            }
            return 0;
          case "revoke":
            if (!pairing.revoke(args[1] ?? "")) throw new Error("paired device not found");
            console.log("Device revoked");
            return 0;
        }
      } finally {
        pairing.close();
      }
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "server command failed"}`);
      return 2;
    }
  }
  if (command === "mcp") {
    if (args.length !== 1) {
      console.error("usage: kiln mcp");
      return 2;
    }
    const { runMcp } = await import("./mcp");
    await runMcp();
    // stdout belongs to the protocol; the server ends when Claude closes stdin.
    return await new Promise<number>((done) => process.stdin.once("close", () => done(0)));
  }
  if (command === "--version" || command === "-V") {
    console.log(`kiln ${packageJson.version}`);
    return 0;
  }
  if (command === "resume") {
    try {
      const { runResumeCli } = await import("./resume-cli");
      return await runResumeCli(args.slice(1));
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "resume failed"}`);
      return 2;
    }
  }
  if (command === "attach") {
    try {
      const { runAttachCli } = await import("./attach-cli");
      return await runAttachCli(args.slice(1));
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "attach failed"}`);
      return 2;
    }
  }
  if (command === "close") {
    try {
      const { runCloseCli } = await import("./close-cli");
      return await runCloseCli(args.slice(1));
    } catch (error) {
      console.error(`kiln: ${error instanceof Error ? error.message : "close failed"}`);
      return 2;
    }
  }
  if (command === "status") {
    // The counts need no terminal ownership, and every tmux client asks every few seconds.
    const unknown = "kiln: unknown";
    const line = await cachedStatus(() =>
      listSessions({ kitty: false, transcripts: "snapshot" }).then(summarise, () => unknown),
    ).catch(() => unknown);
    console.log(line);
    return 0;
  }
  if (command === "--help" || command === "-h") {
    console.log(usage);
    return 0;
  }
  console.error(`kiln: unknown argument "${command}"\n${usage}`);
  return 2;
}
