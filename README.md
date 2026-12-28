<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/wordmark-dark.svg">
  <img src="assets/wordmark.svg" alt="kiln" width="360">
</picture>

</div>

**Run Claude Code, Codex, OpenCode, Pi, Muse and Antigravity sessions side by side in one vim-keyed terminal list, and let them work together.**

- **Agents from different vendors message, interrupt and spawn each other.** A Claude session can start a Codex reviewer; when the reviewer exits, kiln messages its report to the parent, which reads it as soon as it is idle. Interrupting a turn works for Claude sessions kiln started, Codex and OpenCode.
- **A session that hits its usage limit carries on.** An interactive session in a kiln pane restarts on another account, or moves to the provider with the most allowance left, when the current account is exhausted.
- **An Android client and a web client** show the same sessions, their progress and pull requests. With phone writes turned on they message running sessions; cloud tasks and stopped sessions are read-only.

[![CI](https://github.com/cjber/kiln/actions/workflows/ci.yml/badge.svg)](https://github.com/cjber/kiln/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/cjber/kiln)](https://github.com/cjber/kiln/releases/latest)
[![AUR](https://img.shields.io/aur/version/kiln-agents-bin)](https://aur.archlinux.org/packages/kiln-agents-bin)
[![Licence: MIT](https://img.shields.io/github/license/cjber/kiln)](LICENSE)

Each agent keeps its own native TUI for messages, prompts and approvals. Kiln discovers native sessions and reads provider status updates without starting a second agent. Terminal output never establishes activity. It can also list read-only Claude cloud sessions.

<img src="assets/list.png" alt="kiln sessions grouped by repository" />

## Install

```sh
paru -S kiln-agents-bin # standalone binary
# or: paru -S kiln-agents # Bun source package
```

From source, install [Bun](https://bun.sh), fzf and tmux, then:

```sh
bun install --frozen-lockfile
bun start
```

Install Claude Code, Codex CLI, OpenCode, Pi, Muse or Antigravity CLI (`agy`), and sign in through each provider's own CLI. Native commands and their arguments can be overridden in settings.

## Quickstart

```sh
kiln                                  # the list; n starts a session, Enter opens one, Ctrl+Q comes back
kiln msg spawn codex --dir ~/repo --title "review" -- "Review the diff on this branch and message me what is wrong"
kiln msg spawn auto --dir ~/repo -- "Fix the failing tests"   # provider with the most allowance
kiln msg list                         # the reviewer nests under the session that spawned it
```

Run `kiln msg spawn` from inside a session and the child's report comes back to that session as a message. See [Agents talking to each other](#agents-talking-to-each-other) and [Settings](#settings) for accounts.

Help: [CONTRIBUTING](https://github.com/cjber/.github/blob/main/CONTRIBUTING.md), [SECURITY](https://github.com/cjber/.github/blob/main/SECURITY.md) and the [issue tracker](https://github.com/cjber/kiln/issues).

## Set up with your agent

kiln ships one skill, `kiln`: it lets running agents message each other and start subagents, changes kiln's TOML settings and native agent commands, and inspects and repairs shared skills. kiln syncs it into the shared skill store each time it starts. To install it before running kiln, for any agent that reads [Agent Skills](https://agentskills.io):

```sh
npx skills add cjber/kiln
```

In Claude Code you can use the plugin instead: `/plugin marketplace add cjber/kiln`, then `/plugin install kiln@kiln`. The skills live in [`skills/`](skills).

## Agents talking to each other

Any running session kiln lists can message another one:

```sh
kiln msg list                       # names, status, directory and how a message would arrive
kiln msg send codex:019a "Run the API tests on cb/login and tell me what fails"
kiln msg send --all -               # every other session on this device, text from stdin
kiln msg inbox                      # messages kiln could not type into this session
kiln msg send @nebula "..." --as @nebula-cli   # a peer with its own mailbox, not a session
kiln msg inbox --as @nebula-cli     # ...or the ones addressed to a peer
kiln msg interrupt claude:5e8b      # stop its turn in progress, then send it new instructions
kiln msg whoami
kiln msg spawn opencode --dir ~/repo --title "fix the tests" -- "Run the API tests and fix what fails"
```

A name starting with `@` is a **peer**: an identity with a mailbox but no session, so kiln never
types into it. That is how a program outside kiln (the `nebula-ai` CLI, a Nebula agent) is
messaged and how it answers; `--as` refuses a name without the `@`, so an override can never
impersonate a session. `kiln msg send --json` prints one `{to, delivered, reason}` per recipient.

`kiln msg interrupt <name>` stops a session's turn in progress, the way pressing Escape in it would:
it presses Escape in a Claude session kiln started, and asks Codex's shared daemon or OpenCode's
service to stop the turn. A session that is not working is left alone. Pi sessions, Antigravity sessions, Muse sessions
(Muse never reports whether it is working, so kiln cannot tell a turn from an idle prompt), and Claude
sessions kiln did not start, cannot be interrupted. A message sent afterwards arrives as soon as the
session is idle, so `interrupt` followed by `send` redirects an agent mid-task.

`kiln msg spawn` starts an agent headless in kiln's tmux server, records the caller as its parent
and prints the child's kiln id. The child nests under its parent in the list and
`kiln msg list`, and a child messages its parent when it finishes. `--model M` passes the model
to the provider's headless command, `--effort E` its reasoning effort (each agent's own flag: Claude and Antigravity `--effort`, Codex `-c model_reasoning_effort`, Pi `--thinking`, Muse `--reasoning-effort`; not OpenCode, which takes a `--model provider/model#variant`), and `--account NAME` pins one of several logins (see `[[accounts]]`
in the config; `kiln login <agent> <name>` signs in to one, `kiln login <agent> default` signs in to the agent's own default login, and `kiln login pi <name> <provider>` signs in a Pi account). Without it kiln picks the account with the most headroom, and `kiln accounts` prints each account's usage and whether a run can start on it. An interactive session that stops on its usage limit is restarted on another account, or handed to the provider with the most allowance left, with its provider transcript when kiln can read one. When a child's process exits, kiln messages its parent with
the exit status and the last output, so a child that stops on a usage limit is not lost. With
tmux below 3.7, the report can miss the last lines of output, because tmux can close the pane
before it has read them; the exit status is still right.
A child usually runs in its agent's sandbox, which hides the other sessions from it. Its
`kiln msg send` then leaves the message in an outbox kiln grants it, and kiln delivers it from
outside the sandbox. Elsewhere, a sandboxed `send` that names its recipient in full (`claude:<id>`)
waits in the mailbox until kiln's list or phone server delivers it. A Codex child spawned with
`--dir` at a linked worktree may also write that worktree's git metadata, so it can fetch, merge
and commit there; spawned at the main checkout it may write each linked worktree's checkout and
git metadata instead. Like a Claude child in a worktree, it can then move any branch of the
repository. Git in the main checkout itself stays read-only for a Codex child: from there git
writes files a directory grant cannot name.
A Codex child runs as `codex exec`, which works through one turn and exits: it is listed as
`working` while its process runs and leaves the list when it exits. It is not on Codex's shared
daemon, so messages to it wait in its mailbox and it cannot be interrupted. It runs with
`--skip-git-repo-check`, so it starts in a folder outside a git repository, and a Codex child that
exits before it starts fails the spawn with its status and output.
A Muse child runs as `muse exec --trust-workspace` the same way, so it loads the folder's
AGENTS.md and project skills for that run without saving the trust. Muse publishes no session status, so an
interactive Muse session shows its activity as unknown; messages still reach it at once
through Muse's own session messaging. A Muse child's exit report carries its last output.
To show model-group quota in Kiln, add this to Antigravity's
[`~/.gemini/antigravity-cli/settings.json`](https://antigravity.google/docs/cli/statusline?app=antigravity).

```json
{
  "statusLine": {
    "type": "command",
    "command": "kiln accounts capture-agy",
    "stack_with_default": true
  }
}
```

If you already have a custom status line, have its command pass a copy of its input
to `kiln accounts capture-agy`. Kiln records only quota fields. Run `/quota` in
Antigravity to refresh its reading. Kiln counts agy as spent while the model group of the model it starts agy
with is used up: a spawn's `--model`, else the one in the configured agy command, else `model` in that settings.json.

An Antigravity child runs as `agy -p` and is listed as `working` until it exits. Antigravity reports its
status in its own summary database, so an interactive `agy` session shows working, waiting or idle once its first
prompt creates the conversation. Kiln keeps tracking the session while it holds its presence lock.
For both Muse and Antigravity, `kiln msg view` shows user messages and assistant replies.
Exiting removes the child's pane and keeps its provider conversation available to resume:
`kiln msg spawn claude --resume <name>` carries on an exited Claude child in the directory it began
in, with its title, and records the caller as its parent again.
`kiln msg view <name>` still reads a child that has exited, by the full name spawn printed, for as
long as its provider keeps the transcript; kiln stores no copy. A Codex child is named by its thread,
which spawn waits for, up to 30 seconds, after starting it.
Headless OpenCode conversations remain listed for six hours after their last update;
`kiln close <name>` interrupts and archives one explicitly.

A nested session waiting for input is shown under its parent even when the parent is collapsed.
When a nested OpenCode session stops to ask a question, kiln also sends the question to the parent
agent as a message from the child, once per question. The parent's reply answers the question: a question with a single text answer,
or one whose reply names one of its options, takes the reply as its answer; any other is cancelled
and the reply follows as a prompt.

Messages are kept in `$XDG_STATE_HOME/kiln/mailbox.sqlite` for seven days. Kiln puts a message in front of its recipient as a new prompt, starting with the sender's name and the command to reply:

| Recipient | Delivery |
| --- | --- |
| OpenCode on its background service | the answer to its open question, else queued in OpenCode right away |
| Pi started by kiln | queued as a follow-up right away |
| Codex on its shared daemon | input to its active turn while working, or a new turn when idle; approvals still wait |
| Claude started by kiln | pasted into its terminal once it is idle and its prompt box holds no draft |
| Muse | delivered through Muse's own session messaging right away |
| Antigravity started by kiln | pasted into its terminal once it is idle |

Anything else, and a message whose recipient never becomes idle, waits for `kiln msg inbox`. A send delivers pending messages for its recipients; unrelated recipients deliver concurrently on each refresh of the list or phone server while one runs. Kiln never types into a session that is working, asking a question, or open in a terminal, where it could join a prompt you are writing. A sender can send at most 20 messages to one recipient in ten minutes. The `kiln` skill teaches agents to use these commands.

### Projects

A project is a stream of work with one coordinator session. You give the coordinator work as it comes up, and it starts threads, follows them and tells you what needs you.

```toml
[[projects]]
name = "mods"
dir = "~/mods"
goal = "Keep every mod working on the current game version"
instructions = "~/mods/PROJECT.md"   # optional: rules every session starts with
max_threads = 4
```

```sh
kiln project send mods "Players report a crash on login; find it and fix it"
kiln project show mods          # the threads, those that need input first
kiln project open mods          # the coordinator's terminal
kiln project remember mods "Bake on the desktop, never the laptop"
```

`send` starts the coordinator, an interactive Claude session, when none runs. It carries on the last conversation, or starts a new one with `--fresh`. The coordinator starts threads with `kiln project spawn`, on any agent, and they nest under it in the list. Each thread starts with the goal, the instructions file and the project's memory. The memory is a plain file of dated notes in kiln's state directory. Set `memory` to a path to keep it elsewhere, such as in a repository your computers share. `max_threads` (default 4) limits how many threads are busy at once. `model` and `effort` apply to the coordinator. Threads run on the coordinator's computer.

Press `p` in the list to manage projects and schedules:

![Projects and schedules](assets/projects.png)

| Key | Action |
|---|---|
| `Enter` | Open the coordinator, the thread, or the session a schedule started last |
| `a` | Give the project work, or message a thread |
| `t` `m` | Start a thread; add a note to the project's memory |
| `n` `N` | Add a project; add a schedule, for the selected project when there is one |
| `r` `p` | Run a schedule now; pause or resume it |
| `Space` | Show ended threads, or a schedule's latest runs |
| `x` | Close the coordinator or thread after confirmation |
| `s` | Edit the settings file |

`n` and `N` add an entry to the end of `config.toml` and leave the rest of the file as it is.

### Schedules

`kiln serve` (the service `kiln setup` installs) starts work at set times:

```toml
[[schedules]]
name = "flaky-tests"
at = "30 2 * * 1-5"             # minute hour day month weekday, in local time
dir = "~/projects/app"
agent = "claude"                # default: auto
model = "sonnet"
prompt = "Find and fix the root cause of each flaky test in CI."
check = ["~/bin/any-flakes"]    # optional: exit status 3 means nothing to do

[[schedules]]
name = "mods-weekly"
at = "0 9 * * mon"
project = "mods"
prompt = "Check the stores for new reports and work through them."
```

A schedule holds one of three things: a `prompt` for a session of its own, a `project` and a `prompt` for its coordinator, or a `command` that kiln runs itself. A session's own schedule also takes `title`, `model`, `effort`, `account` and, for Claude, `interactive`.

- A run is skipped while the last one's session is working or waiting. This does not apply to a project's schedule, whose work goes to its coordinator either way.
- `check` runs first and skips the run only with exit status 3, so a check that breaks never silences its schedule.
- After sleep or a restart, one run makes up for every time that was missed. A new schedule, or one whose time you change, waits for its next time.
- When several computers share a settings file, set `computer` to the hostname of the one that runs it. `kiln schedule pause <name>` stops a schedule and `resume` restarts it, without changing the file; `paused = true` does the same in the file.
- A `command` is stopped if `kiln serve` restarts, so use it to launch work rather than to do hours of it. Sessions keep running.

`kiln schedule list` shows each schedule's next run and how the last one went, `kiln schedule log <name>` its history, and `kiln schedule run <name>` runs it now. A failed run sends a desktop notification and is not tried again until its next time.

### Pull request messages

With `pr_messages = true` in `config.toml`, `kiln serve` (the service `kiln setup` installs) watches each session's pull requests and sends its agent a kiln message when its checks fail, naming the failed checks; when it has merge conflicts; when it gets a new review; and when it merges. A pull request's messages go to the session that opened it, or else to the most recently active session on its branch. Each message is sent once, failures and conflicts once per commit, and follows the same delivery rules as other messages. A review message names the reviewer and verdict but never quotes them, since anyone can review a public pull request. Messages come from `kiln-autopilot`, which takes no replies. Pull requests are looked up once a minute with the GitHub CLI while this is on, whether or not a phone is open. OpenCode sessions keep their history in a database kiln does not scan, so only the pull request for their branch counts.

A session's pull requests are the one for its branch and every one it opened with `gh pr create`, read from a Claude, Codex or Pi session's transcript. A pull request labelled for the MergeLoop queue (the `label` in `.mergepatrol/mergepatrol.yml`, `mergepatrol` by default) is marked queued. A session on `main` or `master` has no branch pull request, only the ones it opened. Its stage is Working with no pull request or a closed one, PR failing when a check failed, PR checks running, PR green, and Done once it is merged. The terminal list shows the most urgent pull request's number and stage dot in a `pr` column when a session has one, and its checks in the details line; the phone has a progress tab.

### Events for Claude Code

`kiln mcp` is an MCP server on stdio that offers events a Claude Code session can subscribe to, so an agent waits for a message or a pull request instead of polling for it. Register it once for every session:

```sh
claude mcp add -s user kiln -- kiln mcp
```

Claude Code subscribes in an interactive session with `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1` set, Code Mode off and a permission mode that asks: ask it which events it can subscribe to, and approve the prompt. `/tasks` lists the subscriptions. On the Team and Enterprise plans MCP events are off until an administrator turns them on for the organization.

| Event | Arguments | Fires when |
| --- | --- | --- |
| `kiln.message` | `as` (optional peer name) | A kiln message arrives for this session, or for the peer. The mailbox is watched with inotify. |
| `github.pr` | `repo`, `number`, `on` (optional states) | The pull request turns red (its first failed check), conflicting, green (all checks passed and mergeable), blocked (a required check or review is missing), merged or closed. Each state fires once per head commit, and a state it is already in fires at once. `gh event listen` wakes it, so an idle wait reads nothing. |
| `github.run` | `repo`, and `run_id` or `workflow` (with optional `branch`) | A workflow run finishes: that one run, or each run of the workflow from now on. GitHub pushes no run events, so it reads once a minute. |

GitHub reads go through `ghp` when it is installed and share kiln's rate-limit hold-off.

## Sharing a computer

Wrap a build, test or browser run in `kiln run` so other sessions can see its reservation. Use the
same command array in a schedule. Only commands using this queue under the same user state directory
take turns. A benchmark still competes with unrelated programs, so check the load in `kiln room`.

```sh
kiln room
kiln run --plan --json -- bun test
kiln run --memory 3072 --cores 2 --disk 1024 -- bun test
kiln run --exclusive --max-wait 90 -- bun scripts/perf.ts
kiln room --last
```

Jobs start in arrival order as space opens. The defaults are 1536 MiB of memory, 512 MiB of disk
in the working directory and up to four CPU slots. Kiln subtracts running reservations from live
free space, keeping another 512 MiB of memory and 1024 MiB of disk spare. It waits below 20% on a
discharging Linux battery. CPU slots limit reservations, and the one-minute load is advisory.
These estimates do not constrain the child. Automatic session balancing discounts reserved memory
and treats a computer with an exclusive job pending or running as having no spare memory.

`--plan` checks without launching. `--exclusive` waits for all earlier jobs and runs alone.
Waiting expires after 600 seconds with exit 75. Use `--max-wait 0` to try once. Kiln passes arguments
directly, inherits the terminal, returns the program's exit code and writes timing, CPU and peak RSS
to stderr. Peak RSS is the operating system's report for the child, not a sum across workers.
`kiln room --json` lists jobs by PID and `kiln room --last --json` shows the latest 20 outcomes.
Kiln keeps recent results locally without arguments or command output.

## Cloud agents and peer programs

Nebula reaches kiln through its local device daemon. The daemon runs the same mailbox CLI as other programs on the computer; `nebula-ai kiln list`, `send` and `inbox` expose that bridge. Give each cloud task a distinct peer name, such as `@nebula:fix-tests`, so replies reach its own inbox.

```sh
kiln msg list --json
kiln msg send codex:session-id "Check the failing tests" --as @nebula:fix-tests --json
kiln msg spawn codex --dir ~/repo --as @nebula:fix-tests --json -- "Fix the failing tests and message @nebula:fix-tests what you changed"
kiln msg inbox --as @nebula:fix-tests --peek --wait 60 --json
# Forward the returned messages, deduplicating by id, then acknowledge each id:
kiln msg ack message-id --as @nebula:fix-tests
kiln msg view codex:session-id --json
```

`--wait` accepts up to 300 seconds and returns when mail arrives or the timeout expires. `--peek` leaves messages unread until `ack`; ordinary `inbox` marks them read immediately. Transcript pages return a cursor for the next read. `kiln msg spawn --as @peer` makes the peer the child's parent: the child's exit report, and anything the child sends to that name, arrive in `kiln msg inbox --as @peer`. With `--json` it prints the child's `name`, `directory` and `parent`. Without `--as`, a spawn from the daemon's shell starts a child with no parent.

Peer access trusts the local operating-system user: any program running as that user can use any peer name. The daemon owns cloud authentication, connectivity and agent wakeups. When it stops or the computer sleeps, delivery waits; mailbox messages expire after seven days. Kiln's phone pairing API remains separate from this bridge.

## Terminal

| Key | Action |
| --- | --- |
| `j` `k`, arrows | Select a session |
| `Enter` | Open a session or cloud task |
| `n` | Choose an agent, then a directory through fzf; Tab chooses the computer when remotes are configured |
| `/` | Filter titles, computers, directories, agent names and status |
| `Space` `Tab` `←` `→` | Expand or collapse children |
| `e` | Review what the session edited |
| `f` | Follow the session's edits as it makes them |
| `o` | Cycle list order |
| `x` | Close a kiln-owned session after confirmation |
| `s` | Edit settings |
| `S` | Open shared skills |
| `p` | Open projects and schedules |
| `r` | Refresh |
| `q` | Quit the list |

`kiln attach <name>` does what `Enter` does on a row: it attaches this terminal to the session, or resumes a stopped one. `<name>` is the whole name `kiln msg list` prints (`agent:id`, or its process alias). It exits 1 and says why when no session has that name or it cannot be opened.

`kiln close` lists the sessions `x` can close, and `kiln close <name...>` closes them without the list: a kiln session's terminal closes, an OpenCode or Codex daemon conversation is archived, a Claude background job is stopped and removed and a stopped row is forgotten. A name is the whole `agent:id` or a unique prefix of it or of the id. It exits 1 and says why when one could not be closed.

Directory headings are orange. Sessions needing permission are yellow, ready sessions have a bright green dot, and working sessions use subdued text. The header counts input requests even when children are collapsed. Open a yellow session to answer in the provider TUI.

When `[[remotes]]` is configured or a remote session is listed, a `pc` column names each session's computer: this computer's short hostname for local rows and the configured device name for remote rows. It sizes to the longest computer name and drops on narrow terminals like the other optional columns.

Expand a session with `Space` to see its repository name, branch, pull requests and number of changed files. The marker changes from `›` to `⌄` and the children appear below it.

New sessions run inside kiln's private tmux server. `Ctrl+Q` returns to the list and leaves the session running. Existing Kitty sessions can be focused; loaded Codex daemon threads and Claude background sessions can be attached through their native commands. Sessions in other terminals show their location.

Sessions running in a terminal survive a restart of the computer. They stay in the list as `stopped`: `Enter` resumes the conversation in a new kiln session in the same directory, and `x` forgets the row and leaves the conversation with its provider. `kiln resume` lists them, and `kiln resume --all` or `kiln resume <name...>` resumes them without the list, one at a time, with `--prompt TEXT` as each one's first prompt. A session counts as resumed once its agent has run for five seconds; one that quits sooner is started once more, then reported with what it printed. A resumed Claude session keeps the account it last ran on while that account can start a run; when it is at its limit, signed out, disabled or gone, kiln resumes it on the account with the most headroom, and otherwise on kiln's own. With `write = true` under `[phone]`, a stopped session's sheet on the phone has a Resume button too. A session closed before the restart is not kept, and neither is one without a provider session id, such as a Pi started outside kiln, nor a subagent or headless run such as `opencode run`: the agent that started it decides whether to run it again.

If a Codex client is still in a Kiln pane but its shared daemon is disconnected, its activity is shown as `unknown`. Reconnect it explicitly with `kiln reconnect <name>`. Kiln only accepts an authoritative Codex thread UUID, refuses sessions with a known status, reuses the existing pane, and reports startup failures. Unknown status is not evidence that a turn is idle, so inspect the pane before reconnecting.

Finished Claude background jobs stay in the list, marked `completed` in green or `stopped` in grey. `Enter` attaches with `claude attach`. `x` deletes a background job, running or finished, with `claude rm`, which also removes its worktree and refuses while that worktree has unpushed commits.

Kiln observes each provider's own status and never guesses from terminal output, so unknown activity stays unknown. Kiln starts Pi with a small extension that reports the session's title and whether it is working, waiting on a prompt or ready. A Pi started outside kiln is listed with `unknown` status. A session in a terminal kiln cannot open, such as a plain terminal or another tmux server, is not listed.

OpenCode status comes from its background service. Kiln starts each OpenCode session with its own `--session` id, which ties the terminal to its conversation. An OpenCode started outside kiln, in a kitty window, is listed with `unknown` status unless it was given `--session`, and a conversation still running with no known terminal is listed so `Enter` can attach to it. A session you switch to inside OpenCode, such as with `/new`, appears as its own row while it runs. Closing a session in kiln interrupts and archives it in OpenCode, and kiln never starts the service to read status.

Desktop notifications fire only when a top-level session goes from working to needs input (yellow) or ready or completed (green), and name that session. Enable `notify-send` and a desktop notification service to receive them.

Claude cloud sessions retain their provider status and verified HTTPS links, and open in a browser. They cannot be closed or prompted from kiln.

Kiln also lists your [Nebula](https://nebula.gg) agent runs in every workspace while they work or wait for you, whether a run is in the cloud or on one of your computers. The computer column says which, runs are grouped by Channel, and the footer names the Nebula agent and its current step. `Enter` opens the run's thread in a browser. A run whose own session kiln already lists, here or on a remote device, appears once, as that session. This needs the `nebula-ai` CLI on `PATH`, signed in, in a version that has `nebula-ai runs list`; without it kiln lists no runs and shows no error.

<img src="assets/nebula.png" alt="Two Nebula runs in one Channel, one in the cloud and one on another computer" />

## Edits

<img src="assets/edits.png" alt="Edits by prompt" /> <img src="assets/edits-file.png" alt="A file with the lines each agent wrote marked" />

Kiln reads every file edit from the agents' own transcripts: Claude, Codex, OpenCode and Pi. Press `e` on a session to list its prompts, newest first, each with the files it changed and the lines added and removed. Open a file to read it with the lines each agent wrote marked in the gutter in that agent's colour, and the lines of the chosen prompt shaded.

In a file, `j` `k`, `Ctrl+D` `Ctrl+U` and `g` `G` move, `]` and `[` jump to the next and previous run of lines one edit wrote, and `n` `N` step through the prompt's files. The footer names the session and prompt that wrote the line under the cursor. `v` selects lines and `a` asks a question about them: kiln sends the lines and your question to the session that wrote them, through the same mailbox as `kiln msg`. `f` follows the session: the view opens each file as the agent edits it and shades the new lines. Moving by hand pauses following.

Lines are credited the way `git blame` credits commits: kiln walks back from the file on disk, undoing each recorded edit where its text still is. A line something else changed since, such as a formatter or a person, belongs to nobody, and nothing older than that change is credited, so a credit is never a guess.

```sh
kiln edits [name]      # what each prompt changed; your own session, or the sessions in this checkout
kiln edits --json
kiln edits --follow    # every new edit by any session, one JSON object per line
kiln blame <file>      # which session and prompt wrote each line
kiln blame <file> --json
```

When one session edits a file that another live session changed in its latest prompt, kiln messages both, once per file and pair of prompts, so neither overwrites the other unaware. `kiln serve` sends these while it runs; set `edit_messages = false` to turn them off. The phone's session view has an Edits tab with the same per-prompt summary, which carries paths and counts and never file contents.

While any session is working, `kiln serve` holds a systemd sleep lock (`systemd-inhibit --what=sleep`), so an idle timer's suspend is refused until the work finishes. Only suspend is held off: screens still blank and lock on their usual timers. Set `keep_awake = false` to turn it off.

## Settings

Press `s` to edit `~/.config/kiln/config.toml` (`$XDG_CONFIG_HOME` when set). Unknown keys are errors, apart from the retired `dashboard_window` key, which is ignored so an older config still starts. Each agent command launches that agent's native TUI.

```toml
sort = "project"
detach_key = "C-q"
status_bar = true
zoxide = true
cloud = true
notifications = true
claude_cloud = false
nebula = true
remote_control = true
edit_messages = true
keep_awake = true

[agents]
claude = ["claude"]
codex = ["codex"]
opencode = ["opencode"]
pi = ["pi"]

[phone]
write = false
```

Set an agent command to `[]` to hide it from the new-session picker. `detach_key` and `status_bar` apply to native sessions. The status bar's session counts are shared by every attached session and refreshed at most every 15 seconds. `remote_control` enables Claude Remote Control per new session and starts Codex Remote Control on its shared daemon.

`sort` accepts `project`, `directory`, `last_active`, `age` and `harness`. `project` groups sessions by git repository, with linked worktrees under the repository that owns them; a directory outside git is its own group. Within a group, sessions are ordered by their most recent provider update, and the time since that update fades from green to grey as it ages. Branches are reread from the session directory on refresh.

Claude cloud listing is opt-in because it uses Claude's internal API. It reads an existing OAuth login and never accepts arbitrary API origins. Cloud reads are cached and refreshed asynchronously, Claude at most once per minute, and Nebula every 30 seconds while a run is listed or every minute otherwise, once for every kiln on the computer; provider failures retain the last successful list and show an error. `nebula = false` leaves Nebula runs out, and `cloud = false` leaves out both.

## Remote devices

Install kiln, tmux and your agent CLIs on the other computer, and sign in to the agents there. Put
your projects on it before starting sessions. Kiln reaches it over SSH, or as a Nebula device
through a version of `nebula-ai` with `devices ssh`. Add a route to your computer's kiln settings:

```toml
[[remotes]]
name = "work"
ssh = "work-pc" # a host from your SSH config, or user@host
# ssh_config = "~/.config/kiln/ssh.conf" # read this file in place of ~/.ssh/config
paths = ["~/projects"]
remote_root = "/home/me/projects"
```

SSH must sign in with a key, without asking anything, and `ssh work-pc kiln --version` must find
kiln. For a Nebula device, name it with `device` instead:

```toml
[[remotes]]
name = "work"
device = "my-nebula-device"
paths = ["~/projects"]
remote_root = "/root/projects"
# Optional command prefix. Kiln appends [--tty] DEVICE -- kiln ARG...
# Attach requests --tty. Machine commands keep plain stdin and stdout.
# transport = ["nebula-ai", "devices", "ssh"]
# balance = false
```

With this route, a session started from `~/projects/app` runs in `/root/projects/app` on the device.
Matching uses complete directory components and picks the longest matching prefix. Each prefix
maps to the root, and kiln appends the path below it. A local directory outside the configured
prefixes starts locally.

Set `balance = true` on a `[[remotes]]` entry to let a new session in a clean git checkout start on
the balancing device with the most available memory when that is more than available here. `paths`
and `remote_root` may be left out when `balance = true`, or both given as above. The device must have
the same absolute path, clean and on the same branch. The chosen device fast-forwards its checkout to
your commit as the session starts, and uses its own accounts. A device that does not answer within 5
seconds is skipped, and when the chosen one refuses, such as for a commit you have not pushed or an
agent it does not have, the session starts here. These always start here: a directory that is not a
git checkout, has uncommitted changes or has a pin for the agent, a start with an account chosen on
the phone, a resumed conversation and a `kiln msg spawn`. Claude asks whether to trust a folder the first
time it runs there on each computer.

Set `balance = "prefer"` on one `[[remotes]]` entry to start new sessions on that computer by default,
whatever its memory, as if you had picked it by hand. That includes directories that are not a git
checkout, and ones with uncommitted changes here, which the other computer will not have. When that
computer does not answer within 30 seconds or does not have the directory, the session starts here, or on
another entry with `balance = true` by the rules above. A mapped path, a pinned directory and an account
chosen on the phone still decide first, and resumed conversations and `kiln msg spawn` are not affected.
The picker's first choice then reads `NAME first`.

To choose the computer yourself, press Tab after `n`: the picker cycles any computer, this computer and
each remote. The web and Android forms have the same choice. Any computer follows the rules above. This
computer starts the session here. A remote starts it there or not at all, in its mapped directory or, with
`balance` set to `true` or `"prefer"`, at the same path. It uses its own accounts and ignores pins made here, and when its
checkout cannot be brought to your commit the session starts from the checkout as it is.

The terminal picker, `kiln msg spawn --dir` and paired phone starts use these routes. Remote
rows use names such as `work/claude:abc123` for `kiln attach`,
`kiln close`, `kiln resume`, and `kiln msg send`, `view` and `interrupt`. `kiln msg list` includes them, with the computer in its own text column when remotes are configured or listed and in `computer` in `--json`.

A session can message one on the other computer with `kiln msg send work/<agent:id>`, and that one can
answer even when it has no route back: the answer waits on its computer until yours collects it, which
happens while your list or `kiln serve` runs, or when you read `kiln msg inbox`. Answers arrive within
about 15 seconds, or five minutes once your session has not written there for an hour. To list the
other computer's sessions, or to message one first, a computer needs its own `[[remotes]]` entry.

On clients that show a computer column, a local session names this computer's short hostname and a remote one its configured device name, separate from the title. The terminal list and `kiln msg list` show it when `[[remotes]]` is configured or a remote row is listed; the phone app and web client show it on each row when the sessions listed run on more than one computer, and phone session rows carry `computer` in the API. Session details name the computer where the session runs.
The device supplies activity and account information. Kiln keeps the last rows if a device is unreachable. After five minutes without an answer, its sessions show `offline` with when it last answered, and a stopped session there cannot be resumed until the device answers again. Disconnecting leaves the device's sessions running.

A spawn that crosses machines starts a top-level session on the device. Its parent links
and exit reports stay on the machine that owns the run. Attach to read the device's native
session. The local client does not mirror transcripts, edit history, phone file uploads or
provider handoff links for remote rows; `kiln msg view` reads a transcript from the device. Keep a kiln list or `kiln serve` running on the device if
you rely on automatic account failover or want kiln to deliver queued messages between
connections.

## Web client

<img src="assets/web-list.png" width="820" alt="kiln web client with the session list and a live conversation" />

`kiln serve` also serves a web client at its HTTPS origin, for using kiln from a browser on another computer. It covers the phone's screens: the session list with search and agent and status filters, updated live; a session's conversation, refreshed every two seconds while it is open; a reply box; Stop; a numbered menu's answers as buttons; New session; and Resume for a stopped session. As on the phone, reading conversations, replying, stopping, starting and resuming need `write = true` under `[phone]`; without it a paired browser sees the list only. A session can accept messages even when its history is unavailable.

To pair a browser, run `kiln pair` (or `kiln setup`) and open the browser link it prints, `https://<origin>/#pair=<code>`, or open the origin and paste the code. The code travels in the address's fragment, which the browser never sends to the server or the tunnel, and the page clears it from the address bar. Pairing sets a `__Host-kiln` cookie that is `HttpOnly`, `Secure` and `SameSite=Strict`: page script never holds the token. The browser is listed by `kiln devices` under the name it gave, and `kiln revoke <device-id>` or the page's Unpair button ends it; a revoked browser's live connection closes within two seconds.

The server accepts browser requests only from its own configured origin: any other `Origin`, including `null`, is refused, which also covers a page on another name that DNS rebinding points at this computer. Every write and the live event stream must carry that `Origin` as well as the cookie, so a form on another site cannot post to it. The page loads only its own script and styles and cannot be framed. `kiln serve --local` has no origin and serves no web client. Put the origin behind an access layer of its own, such as Tailscale or Cloudflare Access, as a second factor.

## Android

<img src="assets/android-list.png" width="270" alt="Android session list" /> <img src="assets/android-progress.png" width="270" alt="Android progress tab grouping sessions by pull request stage" /> <img src="assets/android-pairing.png" width="270" alt="Android pairing screen" /> <img src="assets/android-handoff.png" width="270" alt="Android provider handoff" /> <img src="assets/android-start.png" width="270" alt="Android new session sheet with auto and the agent choices" />

Install the APK from the repository's releases. To get updates on the phone, add `https://github.com/cjber/kiln` to [Obtainium](https://obtainium.imranr.dev); each release carries the same signing key. The phone lists native sessions and cloud tasks. On a computer with phone writes on, a session with readable history opens in the app as a live conversation you can reply to, and Stop ends the turn of a Claude, Codex or Pi session kiln started, a Codex thread on its shared daemon, or an OpenCode session, the same way `kiln msg interrupt` does. A reply to a working Codex daemon session joins its active turn. Claude terminal replies wait in kiln's mailbox until the turn ends. The session view keeps undelivered mailbox messages after the conversation as your messages marked `queued`, then removes them when they appear in the conversation. A message whose delivery could not be confirmed is marked `not confirmed` instead. When messages can be sent but must wait in the mailbox, the app keeps the reply field and shows the mailbox reason above it; only sessions that cannot accept messages lose the field. When a session in kiln's tmux stops at a numbered menu, such as Claude's plan approval, a permission prompt, a question from Claude, or a Codex approval, the app shows the question and its answers as buttons; an answer that takes text, such as "Tell Claude what to change", sends what is in the reply box. The + button attaches files of up to 20 MB: kiln stores them under `$XDG_CACHE_HOME/kiln/uploads` for seven days, up to 500 MB in all, and the message lists their paths for the agent to open. Images the agent names show under its message or tool call, and tap open full screen: files Claude sends with `SendUserFile`, absolute image paths in its text, tool calls and output, and Markdown images. A sent file that is not an image has a Save button. Images on the computer and GitHub file links (`github.com/<owner>/<repo>/blob/...`, `raw.githubusercontent.com`) come through the phone server, which reads GitHub with the computer's own `gh` login, so private repositories work and no token reaches the phone; other image links load on the phone directly. Opening any other linked session uses the provider's installed app or browser through verified HTTPS links. Claude Remote Control and connected Codex Remote Control provide direct session links. OpenCode sessions open in OpenCode's own web UI on your computer, reached over Tailscale. Sessions without mobile access explain how to open them on the computer.

The phone session API's `GET /v1/sessions/<id>/view` response contains `abilities.reply` only when the session cannot accept a message, and `abilities.inbox` when a message can be sent but waits in the mailbox. Its `queued` array is oldest first and contains undelivered messages as `{id, from, text, at}`, where `at` is milliseconds since the Unix epoch. An item whose delivery could not be confirmed, and will not be retried, also has `failed: true` and `tagged`, its text for a client that labels it `not confirmed`; its `text` says so itself for clients that ignore both fields. Queued messages are not included in the transcript `items` until delivery. An item may carry `files`, each `{ref, name, image, via, version?}`, where a file on the computer carries a `version` that changes when the file does: `via: "host"` files come from `GET /v1/sessions/<id>/file?ref=<ref>`, which answers an image as WebP at most 2048 pixels on its long side (from an image of up to 25 MB) and any other sent file as an attachment of up to 100 MB, and refuses every `ref` the session's own conversation does not name.

```sh
kiln setup # installs a user service that survives reboots, configures Tailscale Serve and prints a pairing QR
# In the foreground instead, until the terminal closes:
kiln serve
# With your own HTTPS tunnel instead:
kiln serve --origin https://your-machine.example
# Localhost only, without tunnel setup or a printed invitation:
kiln serve --local
# Generate another invitation while the server is running (the origin defaults to your Tailscale HTTPS name):
kiln pair
kiln pair https://your-machine.example
kiln devices
kiln revoke <device-id>
```

Sign in to Tailscale before running `kiln serve`. An existing HTTPS root serving another application is preserved; use `--origin` with a separate tunnel in that case. Keep the server running while using the phone.

`kiln setup` writes `~/.config/systemd/user/kiln-serve.service`, enables it and reports each change; running it again changes nothing. A unit that is a symlink, for example into a dotfiles repository, is left alone and reported. The service listens on localhost only, is told the tunnel's origin so it can serve the web client there, and never prints a pairing code to the journal. It records the current `PATH` so the agents' CLIs are found; run `kiln setup` again after moving them. To start before login, run `loginctl enable-linger`. `--port` and `--origin` work as they do for `kiln serve`.

For OpenCode, `kiln setup` also pins OpenCode's background service to port 4096 and serves its web UI at `https://<your Tailscale name>:4096`, reachable only on your tailnet. "Open in OpenCode" then goes through kiln's own address, which signs the phone's browser in to OpenCode and opens the session; there is nothing to pair. Each link works once, for 15 minutes. Changing the port restarts OpenCode's service, so setup skips that step while a turn is running and asks you to run it again. Sessions in a terminal started with `--standalone` or `--server` belong to their own server and still open on the PC.

The progress tab groups the sessions on your computer by how far their branch has got: PR failing, checks running, PR green, working, and merged, the stage that needs you first at the top. Each row shows its project, its most urgent pull request's number and how many more it has, check counts and whether it is queued for merging; hold a row for its details, every pull request it has and a link to each open one. Pull requests are looked up with the GitHub CLI (`gh`) on the computer, only while the app is open, at most once a minute per branch or pull request.

On the phone, finished Claude background jobs show as Completed or Stopped and leave the list after a day. The phone's list opens in the order `sort` sets and orders sessions as the terminal list does.

A paired phone only watches by default. To let it start sessions and send prompts, set `write = true` under `[phone]` in `config.toml`; a phone that can do this can run code on your computer. The app then shows a New session button: choose `auto` or an agent, a directory from the ones kiln already knows (the directories of listed sessions, then zoxide's list) and a first prompt of up to 16 KB. With remotes configured, it also offers `Any computer`, this computer and each remote; choosing another computer uses its own accounts and hides this computer's. The session starts in kiln's tmux with the provider's remote control on, and it opens in the app as a live conversation. A running session's details also have a Send box, which delivers a prompt the way `kiln msg send` does and shows "Delivered" or why it waits. When the agent has more than one account, the sheet also offers them, each marked when it is at its limit, signed out or turned off; "Any account" lets kiln choose as it does for a session started on the computer. A session's details name its account. A phone can start 20 sessions in ten minutes, and `kiln devices` lists each phone's latest starts.

Pairing invitations expire after five minutes and work once. The phone stores its bearer token privately. The server binds to localhost, refuses browser requests from any page but its own web client and checks pairing for each request and streamed update. Keep the tunnel origin HTTPS. Revocation disconnects the phone without affecting agent sessions.

The list supports search, ordering, activity/agent filters, collapsed children and hiding sessions on that phone. Hidden rows can be restored. Saved machine connections survive upgrades.

### Notifications with the app closed

The app closes its live connection when you leave it or lock the phone. To get notifications with the app closed:

1. Install [ntfy](https://ntfy.sh) on the phone. Any [UnifiedPush](https://unifiedpush.org) distributor works.
2. In kiln, open Machines and turn on "Notify when the app is closed". Pick ntfy if Android asks.

Each paired machine then posts an encrypted message (Web Push, RFC 8291) through ntfy when a turn ends. It also posts when a session moves to another account after a usage limit, and when an account has allowance again. ntfy relays ciphertext only; the session title is readable only on the phone. Revoking the phone, or turning the switch off, removes its registration from the machine.

ntfy uses the public ntfy.sh server unless you set another one in ntfy's settings. A self-hosted ntfy server on your tailnet keeps the messages off third-party servers, but then ntfy holds its own connection to that server instead of using Google's push service: it costs a little battery and shows a permanent notification.

The machine checks sessions every minute while nothing works, so a turn that starts and ends within a minute may not be noticed.

## Shared skills

Press `S` in a selected project to manage shared skills. `n` creates a skill and opens `SKILL.md` in `$EDITOR`; `Enter` edits it. Conflicting content is backed up before repair. Kiln does not overwrite unowned same-name skills.

```sh
kiln skills list
kiln skills share <name>
kiln skills sync
```

The `kiln` skill in [`skills/kiln`](skills/kiln) is synced into the shared store before the terminal starts.

## Verification

```sh
bunx biome ci .
bunx tsc --noEmit -p .
bun test
bun scripts/changelog.ts --check
bun scripts/list-tui-e2e.ts
bun scripts/perf.ts
bun scripts/native-tui-e2e.ts
```

The PTY tests use [Tuistory](https://github.com/remorses/tuistory) against tui, with isolated fixtures and screenshot evidence. Native handoff tests exercise direct terminal input, detach, reattach and resizing.

After visible changes, regenerate and inspect terminal and dedicated-emulator screenshots:

```sh
bun scripts/screenshots.ts 2>/dev/null
ANDROID_HOME=/opt/android-sdk JAVA_HOME=/usr/lib/jvm/java-21-openjdk python3 scripts/android-screenshots.py
ANDROID_HOME=/opt/android-sdk JAVA_HOME=/usr/lib/jvm/java-21-openjdk android/gradlew -p android checkKotlinFormat testDebugUnitTest lintDebug assembleDebug
```
