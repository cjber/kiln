# Configure kiln

Settings live at `${XDG_CONFIG_HOME:-~/.config}/kiln/config.toml`. Read the existing
file first, preserve unrelated values and change only what the user requested.
Unknown keys are errors; do not add speculative settings.

Supported top-level settings:

- `sort`: `project` (default, groups by directory/task name with recent rows first),
  `directory` (full paths), `last_active`, `age` (oldest first), or `harness`.
- `detach_key`: tmux key syntax, default `C-q`.
- `status_bar`, `zoxide`, `remote_control`, `cloud`, `notifications`: booleans, default `true`.
- `notifications` uses `notify-send` for input requests and completed observed turns.
  It requires a desktop notification service; approval pauses are not completion.
- `claude_cloud`: boolean, default `false`; uses Claude's internal cloud API and
  existing login. Enable alongside `cloud` for Claude cloud rows.
- `nebula`: boolean, default `true`; with `cloud`, lists the signed-in person's Nebula runs, in the cloud
  and on any computer, through `nebula-ai runs list`. Lists none without that CLI or a sign-in.
- `pr_messages`: boolean, default `false`; `kiln serve` messages a session's agent when its pull
  request's checks fail, it conflicts, gets a review or merges. Needs `gh` and the `kiln setup` service.
- `[agents]`: `claude`, `codex`, `opencode`, `pi`, `muse` and `agy` are arrays of command arguments. An empty
  array hides that harness from new-session choices. Keep arguments separate;
  these are executed directly, not through a shell. Each launches its native TUI. Defaults are `claude`, `codex`, `opencode`, `pi`, `muse` and `agy`.

- `[[accounts]]`: more than one login of `claude`, `codex`, `muse`, `opencode` or `pi`. Each entry has `agent`,
  `name` and `home`, the config home that account runs in (`CLAUDE_CONFIG_DIR` for Claude, `CODEX_HOME`
  for Codex, `XDG_CONFIG_HOME` for Muse, `XDG_DATA_HOME` for OpenCode, `PI_CODING_AGENT_DIR` for Pi). The agent's own home stays an
  account called `default`. `kiln login <agent> <name>` signs in inside the account's home; Pi takes
  the provider too (`kiln login pi <name> <provider>`).
  A Claude home owns only its login (`.credentials.json`, `.claude.json`); everything else links to
  `~/.claude`, so every account shares transcripts, settings, skills and memory. With Claude accounts
  listed, `[agents] claude` starts `claude` itself, not a wrapper that picks an account of its own.
  A directory that is already a signed-in Claude config dir, such as an mclaude account under
  `~/.mclaude/accounts/<id>`, is adopted by naming it as `home`, with no new login;
  `kiln accounts adopt` writes those entries (`--dry-run` prints them).
  `disabled = true` keeps an account out of every choice and out of the footer. To turn off the
  agent's own home, add an entry named `default` with only `agent` and `disabled = true`.
- `[[pins]]`: `dir`, `agent` and `account`. Sessions of that agent started in `dir`, or anywhere under
  it, always use that account (`default` or an `[[accounts]]` name); the deepest pinned directory
  wins and `--account` overrides it. A pinned run is never moved to another account: when its
  account is spent, the start is refused with the reason.

- `[[projects]]`: `name`, `dir`, and optional `goal`, `instructions` (a file), `memory` (a file, default in
  kiln's state directory), `model`, `effort` (both the coordinator's) and `max_threads` (default 4).
- `[[schedules]]`: `name`, `at` (five-field cron, local time), optional `computer` (short hostname; without it every
  computer with this file runs it), `paused` and `check` (an argument array; exit status 3 skips the run), and one of:
  `prompt` with `dir` and optional `agent` (default `auto`), `title`, `model`, `effort`, `account`, `interactive`
  (Claude only); `project` with `prompt`; or `command` (an argument array) with optional `dir`. `kiln serve` runs them
  and reads the file again every 20 seconds. Check a change with `kiln schedule list`, and add one only when asked.

A new session or `kiln msg spawn` uses the account with the most headroom and skips one at its limit;
`--account NAME` pins one. A resumed Claude session keeps the account it last ran on while that account can start a run; when it cannot, kiln uses the account with the most headroom, or kiln's own. A pinned directory keeps its account. `--model M` and `--effort E` (Claude and Antigravity `--effort`, Codex `-c model_reasoning_effort`, Pi `--thinking`, Muse `--reasoning-effort`; refused for OpenCode) apply to that spawn only, not to a restart on another account. When a spawned run ends on the provider's usage-limit signal, kiln records
the account as spent until its reset (shown red in the footer) and starts the work again on another
account. Claude resumes the same conversation, since its accounts share one transcript store; Codex, Muse and
OpenCode start fresh with the brief and the last output, and the parent is told which happened.
When every account of the agent is at its limit, an unpinned new task starts on the provider with the most reported allowance: Claude, Codex, Antigravity, Muse or OpenCode, with Pi last since it reports no allowance. A phone start uses the same order.
`auto` is the default agent of the new-session picker, `kiln start`, `kiln msg spawn` and both phone clients. It ranks every visible installed provider by the spare allowance of its best account, skipping agents at their limit or signed out; Pi, with no numbers, comes last. `auto` takes no `--model`, `--effort`, `--account` or `--resume`: those name one agent's choices. Claude, Codex, Muse, OpenCode and Pi can have several `[[accounts]]`; Antigravity cannot, because it holds one Google login in the OS keyring. Provider-specific model and effort overrides end when the provider changes.
An interactive session kiln started that stops on its usage limit is restarted on another account or handed to the provider with the most allowance left, with a notice and a desktop notification. Claude restarts in its own pane with the same conversation; the other providers open their successor in its own pane with the source context. If no provider can take the task, the notice says why. When a spent account's
limit has passed, a notification says it has allowance again.

A Claude account whose token expired while idle is renewed by Claude Code: kiln runs
`claude auth status` in its home, at most every half hour, and never writes a token itself. An
account that cannot be renewed shows `login` in the footer and is never chosen until
`kiln login claude <name>` (or `claude auth login` for `default`) signs it in again.
`kiln accounts` prints each account's usage, state (`ok`, `spent`, `login`, `disabled`) and pins;
`--json` gives the same as JSON. With `claude_cloud` on, cloud sessions are listed from every
Claude account, each row naming its account.

Starting `kiln` validates the file and reports a fault before it takes the terminal screen.
In kiln, `s` edits and reloads settings. `o` cycles sorting for the current run;
change `sort` to persist it. Existing session launch arguments are not rewritten.

For Android, `kiln setup` installs a systemd user service for the phone server,
configures Tailscale Serve and prints a pairing QR. `kiln serve` does the same in the foreground.
Use `--origin HTTPS_ORIGIN` with another tunnel or `--local` for localhost only.
`kiln pair HTTPS_ORIGIN --qr` creates another invitation while serving. Credentials are separate from TOML.
Use `kiln devices` and `kiln revoke DEVICE_ID` to manage phone access. Never put
credentials into config files, URLs or issue comments.

The bundled `kiln` skill is maintained by kiln. `kiln skills sync` refreshes it from the
installed executable; TUI startup does the same. To customise these instructions,
copy them into a separately named user or project skill.

Claude, Codex, OpenCode, Pi, Muse and Antigravity use their native desktop TUIs. Kiln observes provider
status updates without starting a second agent. Phone sessions open verified
provider app links, with a browser fallback. OpenCode, Pi, Muse and Antigravity sessions open on the PC.
`remote_control` enables provider-native remote access for new sessions;
`detach_key` and `status_bar` apply to native tmux sessions and the cloud viewer.
