import { expect, test } from "bun:test";
import { remoteCommand, startComputers } from "./remotes";
import { defaults, parseSettings } from "./settings";

const config = `[[remotes]]
name = "work"
ssh = "me@work"
ssh_config = "/etc/kiln/ssh.conf"
balance = true
`;

test("an ssh remote runs kiln over the user's own ssh, with each argument kept whole", () => {
  const [remote] = parseSettings(config).remotes;
  if (!remote) throw new Error("expected a remote");
  const machine = remoteCommand(remote, ["msg", "send", "claude:a", "it's $HOME; ls"]);
  expect(machine.slice(0, 4)).toEqual(["ssh", "-F", "/etc/kiln/ssh.conf", "-T"]);
  expect(machine).toContain("ControlMaster=auto");
  expect(machine.at(-2)).toBe("me@work");
  const words = Bun.spawnSync(["sh", "-c", `kiln() { printf '%s\\n' "$@"; }; ${machine.at(-1)}`]);
  expect(words.stdout.toString()).toBe("msg\nsend\nclaude:a\nit's $HOME; ls\n");
  expect(remoteCommand(remote, ["attach", "claude:a"], true)).toEqual([
    "ssh",
    "-F",
    "/etc/kiln/ssh.conf",
    "-tt",
    "me@work",
    "kiln attach claude:a",
  ]);
});

test("startComputers lists this computer first then each remote, and nothing without remotes", () => {
  expect(startComputers(defaults, "here")).toEqual([]);
  const settings = parseSettings(`${config}
[[remotes]]
name = "lab"
ssh = "me@lab"
balance = true
`);
  expect(startComputers(settings, "here")).toEqual(["here", "work", "lab"]);
});

test("ssh stands in for device and transport", () => {
  expect(() => parseSettings(`${config}device = "other"`)).toThrow("remotes.ssh replaces device and transport");
  expect(() => parseSettings(`${config}transport = ["nebula-ai"]`)).toThrow("remotes.ssh replaces");
  expect(() => parseSettings(config.replace('"me@work"', '"-oProxyCommand=x"'))).toThrow("remotes.ssh must name");
  expect(() => parseSettings(config.replace('ssh = "me@work"', 'device = "work"'))).toThrow("ssh_config needs");
});
