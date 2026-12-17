import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { serveOptions, setupTailscale, tailscaleOrigin } from "./serve";

const unitName = "kiln-serve.service";
const usage = "usage: kiln setup [--port 7437] [--origin https://host]";

/** systemd splits on whitespace and expands `%` and `$`, so every argument is quoted and escaped. */
function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

/**
 * The service listens on localhost only and is told its tunnel's origin, which the web client is served for: setup
 * owns the tunnel and the invitation, so a restart never writes a pairing code to the journal.
 */
export function serveUnit(command: readonly string[], port: number, path: string, origin: string): string {
  return `[Unit]
Description=kiln phone server
StartLimitIntervalSec=0

[Service]
Environment=${quote(`PATH=${path}`)}
ExecStart=${[...command, "serve", "--origin", origin, "--port", String(port)].map(quote).join(" ")}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

export function kilnCommand(): string[] {
  return process.execPath.endsWith("bun") ? [process.execPath, join(import.meta.dir, "index.ts")] : [process.execPath];
}

export async function spawn(argv: string[]): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, output: (stdout || stderr).trim() };
}

function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (open: boolean) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(1_000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** Install the user service and the tunnel, reporting each step; a repeated run changes nothing. */
export async function runSetup(
  args: readonly string[],
  {
    run = spawn,
    unitDirectory = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user"),
    command = kilnCommand(),
    path = process.env.PATH ?? "",
    isListening = listening,
    named = tailscaleOrigin,
    tunnel = setupTailscale,
    user = userInfo().username,
    report = (line: string) => console.log(`kiln: ${line}`),
  } = {},
): Promise<string> {
  const options = serveOptions(args, usage);
  if (options.local) throw new Error(usage);
  if (!Bun.which("systemctl"))
    throw new Error("kiln setup needs systemd user services; run kiln serve in a terminal instead");
  const systemctl = async (...rest: string[]) => {
    const result = await run(["systemctl", "--user", ...rest]);
    if (result.code) throw new Error(result.output || `systemctl --user ${rest.join(" ")} failed`);
  };

  // The unit needs the origin now, but the tunnel is pointed at the port only once the service holds it.
  const origin = options.origin ?? (await named());
  const unitPath = join(unitDirectory, unitName);
  const unit = serveUnit(command, options.port, path, origin);
  let existing: string | undefined;
  try {
    existing = readFileSync(unitPath, "utf8");
  } catch {
    // No unit yet, or a link whose target is missing.
  }
  // A linked unit belongs to whoever manages its target, such as a dotfiles repository: use it as it is.
  const linked = lstatSync(unitPath, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  if (linked && existing === undefined)
    throw new Error(`${unitPath} links to a missing file; fix or remove the link, then run kiln setup again`);
  const changed = !linked && existing !== unit;
  const active = (await run(["systemctl", "--user", "is-active", "--quiet", unitName])).code === 0;
  if (!active && (await isListening(options.port)))
    throw new Error(`port ${options.port} is already in use; stop the running kiln serve, then run kiln setup again`);
  if (changed) {
    mkdirSync(unitDirectory, { recursive: true });
    writeFileSync(unitPath, unit);
    await systemctl("daemon-reload");
    report(`${existing === undefined ? "installed" : "updated"} ${unitPath}`);
  } else report(linked ? `using ${unitPath}, which links to a unit kiln does not manage` : `${unitPath} is up to date`);
  await systemctl("enable", unitName);
  if (active && changed) {
    await systemctl("restart", unitName);
    report("restarted the phone server");
  } else if (active) report("the phone server is already running");
  else {
    await systemctl("start", unitName);
    report("started the phone server; it now starts at login");
  }
  if ((await run(["loginctl", "show-user", user, "--property=Linger", "--value"])).output !== "yes")
    report(`to start it at boot, before you log in, run: loginctl enable-linger ${user}`);

  if (!options.origin) await tunnel(options.port);
  report(`phone and browser access at ${origin}`);
  return origin;
}
