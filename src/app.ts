import { type Color, type Frame, inset, type Key, paint, runApp, text } from "tui";
import { availableAgain, failOverLimited, failoverNotice } from "./account-failover";
import { type Account, accountDisabled } from "./accounts";
import { type PullRequest, pullRequests, type Stage, stageOf } from "./dashboard";
import { ledgers } from "./edits";
import { agentColor, createEditsView } from "./edits-view";
import { closeSession, createSession, type Outcome, openSession, sessionAction } from "./launcher";
import { post } from "./mailbox";
import { flushInBackground, reachable, route, terminal } from "./messages";
import { nativeNotifications } from "./notifications";
import { createOrchestrator, type OrchestratorController } from "./orchestrator";
import { createOrchestratorView } from "./orchestrator-view";
import { type QuotaAccount, quotaFooter, readQuota } from "./quota";
import type { AgentChoice } from "./routing";
import { type DetailPart, newestFirst, sessionDetail } from "./session-detail";
import {
  resolveSelection,
  type Selection,
  selectionAt,
  sessionRows,
  sessionStatus,
  sessionTitle,
  type Tone,
  viewport,
  visibleSessions,
} from "./session-list";
import { sessionSorts } from "./session-sort";
import {
  agentName,
  agents,
  discovery,
  keepLast,
  listSessions,
  type Session,
  sessionDirectory,
  sessionIdentity,
  treeParents,
} from "./sessions";
import { ensureSettingsFile, loadSettings, type Settings } from "./settings";
import { createSkillsView } from "./skills-view";
import { reapUnclaimed } from "./spawn";
import { attach } from "./tmux";
import { color, displayWidth, isTyped, openInEditor, padToWidth, shifted, tilde, typed, untilde } from "./tui";
import { changedFiles, checkout } from "./workdir";
import { rankedDirectories, suggestedDirectories } from "./zoxide";

type Mode = "normal" | "filter" | "agent" | "confirm";

const refreshMs = 2_000;

function age(time: number | undefined, now: number): string {
  if (!time) return "unknown";
  const seconds = Math.max(0, Math.floor((now - time) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

/** Fades the time since latest activity from green while fresh to the comment grey once stale. */
export function ageColor(time: number | undefined, now: number): Color {
  if (!time) return color.comment;
  const seconds = (now - time) / 1_000;
  if (seconds < 60) return color.green;
  if (seconds < 600) return color.teal;
  if (seconds < 3600) return color.fgDim;
  return color.comment;
}

const stageColor: Record<Stage, Color> = {
  working: color.comment,
  failing: color.red,
  checks: color.yellow,
  green: color.green,
  done: color.comment,
};

/** A pull request in the details line: its number, stage and check counts. */
function pullRequestLine(pr: PullRequest): string {
  const { passed, failed, running } = pr.checks;
  const checks = [passed && `${passed} passed`, failed && `${failed} failed`, running && `${running} running`]
    .filter(Boolean)
    .join(", ");
  const stage = { working: "closed", failing: "failing", checks: "checks running", green: "green", done: "merged" }[
    stageOf(pr)
  ];
  return `PR #${pr.number} ${pr.draft ? "draft · " : ""}${stage}${checks ? ` (${checks})` : ""}${pr.queued ? " · queued" : ""}`;
}

const toneColor: Record<Tone, Color> = {
  active: color.fgDim,
  attention: color.yellow,
  ready: color.ready,
  done: color.green,
  muted: color.comment,
};

/** The highlighted session's directory when it is on this machine, else where kiln was launched. */
function localDirectory(session: Session | undefined): string {
  return session && !session.remote && session.place.kind !== "cloud" ? session.cwd : process.cwd();
}

/** What `n` offers, `auto` first and so the default: the agents the settings leave visible follow it. */
function startChoices(settings: Settings): AgentChoice[] {
  const visible = agents.filter((agent) => settings.agents[agent].length);
  return visible.length ? ["auto", ...visible] : [];
}

function label(session: Session): string {
  return session.place.kind === "cloud" ? session.place.title : tilde(sessionDirectory(session));
}

const graphemes = new Intl.Segmenter();

/** Shorten with an ellipsis by terminal columns, keeping the end of a path or the start of a title. */
function fit(value: string, width: number, cut: "start" | "end"): string {
  if (displayWidth(value) <= width) return value;
  const parts = Array.from(graphemes.segment(value), (part) => part.segment);
  if (cut === "start") parts.reverse();
  const kept: string[] = [];
  let used = 1; // one column for the ellipsis
  for (const part of parts) {
    if (used + displayWidth(part) > width) break;
    used += displayWidth(part);
    kept.push(part);
  }
  return cut === "start" ? `…${kept.reverse().join("")}` : `${kept.join("")}…`;
}

/** Join hints in their written order, dropping the lowest priority ones (latest in `byPriority`) until they fit. */
function fitHints(hints: readonly string[], byPriority: readonly string[], width: number): string {
  const kept = new Set(hints);
  for (const hint of [...byPriority].reverse()) {
    if (displayWidth([...kept].join(" · ")) <= width || kept.size === 1) break;
    kept.delete(hint);
  }
  return fit([...kept].join(" · "), width, "end");
}

/** The first wording that fits, longest first; the last one is cut with an ellipsis when even it does not. */
function firstFit(options: readonly string[], width: number): string {
  const line = options.find((option) => displayWidth(option) <= width) ?? options.at(-1) ?? "";
  return fit(line, width, "end");
}

/** When a session was last active, or when it started if it never reported activity. */
function updated(session: Session, now: number): string {
  return session.lastActiveAt || !session.startedAt
    ? `updated ${age(session.lastActiveAt, now)}`
    : `started ${age(session.startedAt, now)}`;
}

/**
 * Hand the terminal to fzf over zoxide's ranked directories. `--print-query` makes
 * the typed text usable when it matches no ranked directory, so any directory opens.
 * The user's FZF_DEFAULT_OPTS still apply; only the height is forced so fzf
 * owns the whole screen kiln just gave up.
 */
function pickDirectory(recent: readonly string[]): string | undefined {
  const picked = Bun.spawnSync(["fzf", "--print-query", "--tiebreak=index", "--height=100%", "--prompt=dir> "], {
    stdin: new TextEncoder().encode(recent.map(tilde).join("\n")),
    stdout: "pipe",
    stderr: "inherit",
  });
  // 1 is "no match", which still carries the typed query; anything else (130 for Esc) is a cancel.
  if (picked.exitCode !== 0 && picked.exitCode !== 1) return undefined;
  const [query = "", selection] = picked.stdout.toString().split("\n");
  const choice = selection || query.trim();
  return choice ? untilde(choice) : undefined;
}

type AppProps = {
  initialNotice?: string;
  initialSettings: Settings;
  onQuit: () => void;
  withTerminal?: <T>(action: () => T | Promise<T>) => Promise<T>;
  /** Where the list comes from; scripts/screenshots.ts passes demo sessions. */
  loadSessions?: () => Promise<Session[]>;
  /** Pull requests for session branches; demo and test lists look none up unless given one. */
  prs?: ReturnType<typeof pullRequests>;
  /** Plan usage for the footer; tests and screenshots give fixed numbers instead of reading the machine's. */
  loadQuota?: (accounts: Account[], agyCommand: readonly string[]) => Promise<QuotaAccount[]>;
  /** Start directly in the single-orchestrator view (`kiln orchestrator`) instead of the session list. */
  initialView?: "list" | "orchestrator";
  /** Injected orchestrator controller; tests and screenshots supply a fake so no real agent starts. */
  orchestrator?: OrchestratorController;
};

export function createApp({
  initialSettings,
  onQuit,
  withTerminal: useTerminal = async (action) => action(),
  loadSessions,
  initialNotice = "",
  prs: givenPrs,
  loadQuota = (accounts, agyCommand) => readQuota(Date.now(), accounts, agyCommand),
  initialView = "list",
  orchestrator: givenOrchestrator,
}: AppProps) {
  let sessions: Session[] = [];
  let selection: Selection = { index: 0 };
  let mode: Mode = "normal";
  let filter = "";
  let agentIndex = 0;
  let order = initialSettings.sort;
  let expanded: ReadonlySet<string> = new Set();
  let now = Date.now();
  let quota: QuotaAccount[] = [];
  let pendingSession: Session | undefined;
  let notice = initialNotice;
  let problem = "";
  let settings = initialSettings;
  let skills: ReturnType<typeof createSkillsView> | undefined;
  let reviewing: { session: Session; view: ReturnType<typeof createEditsView> } | undefined;
  let orchestrating: ReturnType<typeof createOrchestratorView> | undefined;
  let orchestratorController: OrchestratorController | undefined = givenOrchestrator;
  let discovered = false;
  let orchestratorEnsured = false;
  let invalidate = () => {};
  let timer: ReturnType<typeof setInterval> | undefined;
  let clock: ReturnType<typeof setInterval> | undefined;
  let refreshRun: Promise<void> | undefined;
  let refreshAgain = false;
  let readingQuota = false;
  let reaping = false;
  let pulls: ReadonlyMap<string, PullRequest[]> = new Map();
  const changeCache = new Map<string, { count?: number; pending: boolean }>();
  const edits = ledgers();
  const prs = givenPrs ?? pullRequests(loadSessions ? { gh: false } : {});
  const notifyNative = nativeNotifications();
  const find = discovery();
  const discover = loadSessions ? keepLast(loadSessions, "Session discovery") : () => find(settings);
  const visible = () => visibleSessions(sessionRows(sessions, order, filter, expanded));

  function setNotice(message: string) {
    notice = message;
    invalidate();
  }

  /** Count uncommitted files per checkout off the render path, once per list refresh and never twice at once. */
  function countChanges(sessions: readonly Session[]) {
    const roots = new Set<string>();
    for (const session of sessions) {
      const root = session.remote ? undefined : checkout(sessionDirectory(session));
      if (root) roots.add(root);
    }
    for (const [root, entry] of changeCache) if (!roots.has(root) && !entry.pending) changeCache.delete(root);
    for (const root of roots) {
      const cached = changeCache.get(root);
      if (cached?.pending) continue;
      changeCache.set(root, { count: cached?.count, pending: true });
      const child = Bun.spawn([...changedFiles], {
        cwd: root,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      void (async () => {
        try {
          const output = await new Response(child.stdout).text();
          const code = await child.exited;
          const entry = changeCache.get(root);
          changeCache.set(root, {
            count: code === 0 ? output.split("\n").filter(Boolean).length : entry?.count,
            pending: false,
          });
        } catch {
          const entry = changeCache.get(root);
          changeCache.set(root, { count: entry?.count, pending: false });
        }
        invalidate();
      })();
    }
  }

  async function readList() {
    const routing = settings;
    // An account the settings turn off is not one a run can start on, so the footer leaves it out. A read that outlasts
    // a refresh is not started again beside itself; the next refresh after it ends reads afresh.
    if (!readingQuota) {
      readingQuota = true;
      void loadQuota(routing.accounts, routing.agents.agy)
        .then(
          (read) => {
            const usable = read.filter((account) => !accountDisabled(routing, account.agent, account.name));
            quota = usable;
            invalidate();
            // Fixture sessions in tests have no accounts whose limits are worth reporting.
            if (loadSessions) return;
            for (const account of availableAgain(usable)) {
              setNotice(`${account} has allowance again`);
            }
          },
          () => {},
        )
        .finally(() => {
          readingQuota = false;
        });
    }
    // A spawned run whose exit no reporter can claim keeps its dead pane until something closes it.
    if (!loadSessions && !reaping) {
      reaping = true;
      void reapUnclaimed()
        .catch(() => {})
        .finally(() => {
          reaping = false;
        });
    }
    const found = await discover();
    sessions = found.sessions;
    problem = found.problem;
    countChanges(found.sessions);
    // Only an expanded row or the open review reads a ledger, so every other session's is released. A stale list is
    // the last one shown, so it still holds every expanded row and the reviewed session.
    edits.sweep(
      found.sessions.filter(
        (session) =>
          expanded.has(sessionIdentity(session)) ||
          (reviewing && sessionIdentity(session) === sessionIdentity(reviewing.session)),
      ),
    );
    const foundPrs = new Map<string, PullRequest[]>();
    for (const session of found.sessions) {
      const list = session.remote ? [] : prs.of(session);
      if (list.length) foundPrs.set(sessionIdentity(session), list);
    }
    const nativeStale = found.native?.stale ?? found.stale;
    if (!nativeStale) prs.sweep();
    pulls = foundPrs;
    if (!nativeStale) {
      notifyNative(found.sessions, settings.notifications);
      // Fixture sessions in tests are not real recipients, nor panes to restart.
      if (!loadSessions) {
        flushInBackground(found.sessions);
        void failOverLimited(found.sessions, settings).then(
          (events) => {
            for (const event of events) {
              setNotice(failoverNotice(event));
            }
          },
          () => {},
        );
      }
    }
    // Re-anchor the cursor so it rests beside its session if that session later goes away.
    selection = resolveSelection(visible(), selection);
    discovered = true;
    if (orchestratorController) {
      orchestratorController.sync(found.sessions);
      if (orchestrating && !orchestratorEnsured && (!loadSessions || givenOrchestrator)) {
        orchestratorEnsured = true;
        runAction(orchestratorController.ensure(found.sessions));
      }
    }
    invalidate();
  }

  // A refresh asked for while one runs (after closing a session, say) reads again once that one ends, so it never shows
  // the list from before the change. The interval does not ask again: a tick that finds a refresh running skips.
  function refresh() {
    if (refreshRun) {
      refreshAgain = true;
      return refreshRun;
    }
    const run = (async () => {
      try {
        do {
          refreshAgain = false;
          await readList();
        } while (refreshAgain);
      } finally {
        refreshRun = undefined;
      }
    })();
    refreshRun = run;
    return run;
  }

  function openOrchestrator(standalone = false) {
    orchestratorController ??= createOrchestrator({
      settings: () => settings,
      onChange: () => invalidate(),
    });
    const controller = orchestratorController;
    orchestrating = createOrchestratorView({
      orchestrator: controller,
      getSessions: () => sessions,
      getPulls: () => pulls,
      getQuota: () => quota,
      getNow: () => Date.now(),
      getProblem: () => problem,
      getNotice: () => notice,
      clearNotice: () => {
        notice = "";
      },
      standalone,
      onBack: () => {
        if (standalone) onQuit();
        else orchestrating = undefined;
      },
      onQuit,
      onAttach: (session) => runAction(openSession(session, settings).then(follow)),
      loadBeforeClose:
        loadSessions ??
        ((session) =>
          listSessions(
            { ...settings, remotes: session.remote ? [session.remote.device] : [] },
            false,
            session.agent === "claude",
          )),
      onClose: close,
      onAttachPane: (pane) => runAction(handOver(pane)),
      onRefresh: () => runAction(refresh()),
      redraw: () => invalidate(),
    });
    if (discovered && !orchestratorEnsured && (!loadSessions || givenOrchestrator)) {
      orchestratorEnsured = true;
      runAction(controller.ensure(sessions));
    }
  }

  function start(redraw: () => void) {
    invalidate = redraw;
    if (initialView === "orchestrator") openOrchestrator(true);
    runAction(refresh());
    timer = setInterval(() => {
      if (reviewing) {
        try {
          reviewing.view.refresh();
        } catch (error) {
          setNotice(error instanceof Error ? error.message : String(error));
        }
      }
      if (!refreshRun) runAction(refresh());
    }, refreshMs);
    let halfSecond = false;
    clock = setInterval(() => {
      halfSecond = !halfSecond;
      if (!orchestrating && halfSecond) return;
      now = Date.now();
      invalidate();
    }, 500);
  }

  function stop() {
    clearInterval(timer);
    clearInterval(clock);
    refreshAgain = false;
    invalidate = () => {};
  }

  async function withTerminal<T>(action: () => T | Promise<T>): Promise<T> {
    try {
      return await useTerminal(action);
    } finally {
      await refresh();
    }
  }

  async function handOver(name: string) {
    try {
      await withTerminal(() => attach(name, settings));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "could not open this session");
    }
  }

  async function follow(outcome: Outcome) {
    switch (outcome.kind) {
      case "attach":
        await handOver(outcome.name);
        if (outcome.notice) setNotice(outcome.notice);
        return;
      case "notice":
        return setNotice(outcome.text);
      case "done":
        return;
    }
  }

  /** A new session starts where the user already is: the directory kiln runs in first, then the highlighted session's. */
  async function create(agent: AgentChoice, onTopOf?: Session) {
    if (!Bun.which("fzf")) return setNotice("choosing a directory needs fzf on PATH");
    const here = [process.cwd(), localDirectory(onTopOf)];
    const cwd = await withTerminal(() =>
      pickDirectory(suggestedDirectories(here, settings.zoxide ? rankedDirectories() : [])),
    );
    if (cwd) await follow(await createSession(agent, cwd, settings));
  }

  /** Settings are a file: open it in $EDITOR, then re-read it, keeping the old ones if the edit does not parse. */
  async function editSettings() {
    const path = ensureSettingsFile();
    await withTerminal(() => openInEditor(path));
    try {
      const loaded = loadSettings();
      settings = loaded;
      order = loaded.sort;
      await refresh();
      setNotice("settings reloaded");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  }

  async function close(session: Session) {
    const action = sessionAction(session);
    const closed = await closeSession(session);
    setNotice(
      closed === true && "verb" in action
        ? `${{ close: "closed", archive: "archived", delete: "deleted", forget: "forgot" }[action.verb]} ${agentName(session.agent)} in ${tilde(sessionDirectory(session))}`
        : closed === true
          ? "session closed"
          : closed,
    );
    await refresh();
  }

  function keys(key: Key): boolean {
    if (orchestrating) return orchestrating.keys(key);
    if (reviewing) return reviewing.view.keys(key);
    if (!isTyped(key)) return false;
    if (skills) return skills.keys(key);
    if (key.name === "paste") {
      if (mode !== "filter") return false;
      filter += key.text.replaceAll("\r", " ").replaceAll("\n", " ");
      selection = { index: 0 };
      return true;
    }
    const name = key.base;
    if (key.ctrl && name === "c") {
      onQuit();
      return true;
    }
    notice = "";
    const choices = startChoices(settings);
    const list = visible();
    const at = resolveSelection(list, selection).index;
    const current = list[at];
    const move = (delta: number) => {
      selection = selectionAt(list, at + delta);
    };

    const shortenFilter = (nextFilter: string) => {
      if (filter.trim() && !nextFilter.trim() && current) {
        selection = selectionAt(list, at);
        // Filtering reveals descendants even when their ancestors are collapsed.
        const parents = treeParents(sessions);
        const next = new Set(expanded);
        for (let parent = parents.get(current); parent; parent = parents.get(parent)) {
          next.add(sessionIdentity(parent));
        }
        expanded = next;
      }
      filter = nextFilter;
    };

    switch (mode) {
      case "filter": {
        if (name === "escape") {
          shortenFilter("");
          mode = "normal";
        } else if (name === "enter") mode = "normal";
        else if (name === "backspace") shortenFilter(filter.slice(0, -1));
        else {
          const input = typed(key);
          if (input) {
            filter += input;
            selection = { index: 0 };
          }
        }
        return true;
      }
      case "agent":
        if (name === "escape") mode = "normal";
        else if (name === "j" || name === "down" || name === "l") agentIndex = (agentIndex + 1) % choices.length;
        else if (name === "k" || name === "up" || name === "h")
          agentIndex = (agentIndex + choices.length - 1) % choices.length;
        else if (name === "enter") {
          mode = "normal";
          const agent = choices[agentIndex];
          if (agent) runAction(create(agent, current));
        }
        return true;
      case "confirm": {
        mode = "normal";
        const pending = pendingSession;
        pendingSession = undefined;
        if (name === "y" && key.alone && !key.ctrl && !key.alt && pending) runAction(close(pending));
        return true;
      }
    }

    if (key.ctrl || key.alt) {
      if (key.ctrl && name === "d") move(10);
      if (key.ctrl && name === "u") move(-10);
      return true;
    }
    switch (name) {
      case "escape":
        shortenFilter("");
        break;
      case "q":
        onQuit();
        break;
      case "j":
      case "down":
        move(1);
        break;
      case "k":
      case "up":
        move(-1);
        break;
      case "g":
        selection = selectionAt(list, shifted(key) ? list.length - 1 : 0);
        break;
      case "/":
        mode = "filter";
        break;
      case "o":
        if (shifted(key)) openOrchestrator(false);
        else order = sessionSorts[(sessionSorts.indexOf(order) + 1) % sessionSorts.length] ?? order;
        break;
      case "space":
      case "tab":
      case "right":
      case "left":
        if (current) {
          const identity = sessionIdentity(current);
          const next = new Set(expanded);
          if (name === "left" || next.has(identity)) next.delete(identity);
          else next.add(identity);
          expanded = next;
        }
        break;
      case "r":
        runAction(refresh());
        break;
      case "enter":
        if (current) runAction(openSession(current, settings).then(follow));
        break;
      case "x":
        if (current) {
          const action = sessionAction(current);
          if ("reason" in action) setNotice(action.reason);
          else {
            pendingSession = current;
            mode = "confirm";
          }
        }
        break;
      case "s":
        if (shifted(key)) {
          const cwd = localDirectory(current);
          const root = Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--show-toplevel"], { stderr: "ignore" });
          skills = createSkillsView({
            project: root.exitCode === 0 ? root.stdout.toString().trim() : cwd,
            onBack: () => {
              skills = undefined;
            },
            redraw: () => invalidate(),
            edit: async (path) => {
              const code = await withTerminal(() => openInEditor(path));
              if (code !== 0) throw new Error(`editor exited with status ${code}`);
            },
          });
        } else runAction(editSettings());
        break;
      case "e":
      case "f":
        if (current) {
          if (!current.id || current.remote || current.place.kind === "cloud")
            setNotice("kiln cannot read this session's edits");
          else review(current, name === "f");
        }
        break;
      case "n":
        if (!choices.length) setNotice("every agent is hidden in settings; press s to add one");
        else {
          agentIndex = 0;
          mode = "agent";
        }
        break;
    }
    return true;
  }

  function runAction(action: Promise<unknown>) {
    void action.catch((error: unknown) => setNotice(error instanceof Error ? error.message : String(error)));
  }

  function review(session: Session, follow: boolean) {
    const identity = sessionIdentity(session);
    reviewing = {
      session,
      view: createEditsView({
        getSession: () => sessions.find((live) => sessionIdentity(live) === identity) ?? session,
        getSessions: () => sessions,
        read: edits.of,
        follow,
        redraw: () => invalidate(),
        onBack: () => {
          reviewing = undefined;
        },
        ask: async (to, body) => {
          if (!reachable(to)) return `${sessionIdentity(to)} is not running; resume it to ask`;
          const way = route(to);
          if ("refused" in way) return `${sessionIdentity(to)} cannot receive messages: ${way.refused}`;
          try {
            post(terminal, sessionIdentity(to), body);
          } catch (error) {
            return error instanceof Error ? error.message : "could not send";
          }
          if (!loadSessions) flushInBackground(sessions);
          return `asked ${sessionIdentity(to)}; it arrives when the agent is free`;
        },
      }),
    };
  }

  function view(frame: Frame) {
    if (orchestrating) return orchestrating.view(frame);
    if (skills) return skills.view(frame);
    if (reviewing) return reviewing.view.view(frame);
    drawList(frame);
  }

  function drawList(frame: Frame) {
    const { columns: width, rows: height } = frame.rect;
    const rows = sessionRows(sessions, order, filter, expanded);
    const visible = visibleSessions(rows);
    const current = visible[resolveSelection(visible, selection).index];
    const footer = quotaFooter(quota, now);
    const bodyRows = height - footer.length - (mode === "agent" ? 5 : 4);
    const warningRow = Boolean(problem && bodyRows > 1);
    const pageSize = Math.max(1, bodyRows - Number(warningRow));
    const selectedRow = rows.findIndex((row) => row.kind === "session" && row.session === current);
    const shown = viewport(rows, Math.max(0, selectedRow), pageSize);
    // Drop the updated and status columns before the title on narrow terminals, so the columns never collide.
    const showUpdated = width >= 48;
    // The pull request column only appears once something has one, and only where the title keeps its room.
    const showPr = width >= 72 && pulls.size > 0;
    // The account column appears once a session runs on a named account, where the title keeps its room.
    const accountWidth = Math.max(
      9,
      Math.min(14, Math.max(0, ...sessions.map((session) => (session.account ?? "").length)) + 2),
    );
    const anyAccount = sessions.some((session) => session.account !== undefined);
    const showAccount = width >= 60 && anyAccount;
    const statusWidth = 14;
    const titleWithStatus =
      width - 26 - statusWidth + (showUpdated ? 0 : 8) - (showPr ? 8 : 0) - (showAccount ? accountWidth : 0);
    const showStatus = titleWithStatus + 2 > "task".length;
    const titleWidth = Math.max(1, titleWithStatus + (showStatus ? 0 : statusWidth));
    const currentPr = current && pulls.get(sessionIdentity(current));
    const needsInput = sessions.filter((session) => session.activity === "waiting").length;
    const header = headerLine(width - 2, sessions.length, order, needsInput, filter);
    const detailLine = (session: Session, key: string) => {
      const root = session.remote ? undefined : checkout(sessionDirectory(session));
      return sessionDetail(session, {
        prs: pulls.get(key),
        changes: root ? changeCache.get(root)?.count : undefined,
        // Only an expanded row reads its transcript, and only what was appended since the last read.
        edited:
          session.id && !session.remote && session.place.kind !== "cloud"
            ? new Set(edits.of(session).edits.map((edit) => edit.file)).size
            : 0,
      });
    };

    const area = inset(frame.rect, [0, 1]);
    paint(frame, frame.rect, { bg: color.bg });
    let y = 0;
    let x = area.x;
    const write = (value: string, fg: Color, bg: Color = color.bg, bold = false) => {
      x = text(frame, x, y, value, { fg, bg, bold }, area);
    };
    const nextLine = () => {
      x = area.x;
      y++;
    };
    write("kiln", color.fgBright, color.bg, true);
    if (problem && !warningRow) {
      write(header.query, color.peach);
      write(fit(` · ${problem}`, Math.max(0, area.x + area.columns - x), "end"), color.peach);
    } else {
      if (!problem || sessions.length) write(header.summary, color.comment);
      write(header.waiting, color.yellow);
      write(header.query, color.peach);
    }
    nextLine();
    if (warningRow) {
      write(fit(problem, width - 2, "end"), color.peach);
      nextLine();
    }

    if (visible.length) {
      const prefix = `  ${"harness".padEnd(9)}${showAccount ? "account".padEnd(accountWidth) : ""}`;
      const task = prefix.length + "task".length <= area.columns ? "task" : "";
      write(
        `${prefix}${task.padEnd(titleWidth + 2)}${showStatus ? "status".padEnd(statusWidth) : ""}${showPr ? "pr".padEnd(8) : ""}${showUpdated ? "updated".padStart(8) : ""}`,
        color.comment,
      );
      nextLine();
      const list = shown.pinned ? [shown.pinned, ...shown.rows] : shown.rows;
      for (const row of list) {
        if (row.kind === "header") {
          write(
            fit(row.directory ? tilde(row.directory) : row.name, Math.max(1, width - 2), "end"),
            color.orange,
            color.bg,
            true,
          );
          nextLine();
          continue;
        }

        const { session, depth, children } = row;
        const active = session === current;
        const bg = active ? color.bg2 : color.bg;
        if (active) paint(frame, { ...area, y, rows: row.open ? 2 : 1 }, { bg });
        const title = `${depth ? "↳ " : ""}${sessionTitle(session)}`;
        const open = children > 0 && (expanded.has(row.key) || filter !== "");
        const count = children ? ` ${children}` : "";
        const titleRoom = Math.max(1, titleWidth - displayWidth(count));
        const fitted = fit(title, titleRoom, "end");
        const padding = " ".repeat(Math.max(0, titleWidth - displayWidth(fitted) - displayWidth(count)));
        const status = sessionStatus(session);
        const emphasized = status.tone === "ready" || status.tone === "attention";
        const statusText = emphasized ? `● ${status.label}` : status.label;

        write(active ? (open ? "⌄ " : "› ") : "  ", active ? color.peach : color.comment, bg);
        write(agentName(session.agent).padEnd(9), agentColor[session.agent], bg);
        if (showAccount)
          write(fit(session.account ?? "", accountWidth - 1, "end").padEnd(accountWidth), color.fgDim, bg);
        write(fitted, toneColor[status.tone], bg, emphasized);
        write(count, color.comment, bg);
        write(`${padding}  `, toneColor[status.tone], bg);
        if (showStatus) write(padToWidth(statusText, statusWidth), toneColor[status.tone], bg, emphasized);
        if (showPr) {
          const list = pulls.get(row.key);
          const pr = list?.length ? newestFirst(list)[0] : undefined;
          if (pr) {
            const number = fit(`#${pr.number}`, 5, "end");
            write(`${number} `, color.fgDim, bg);
            write("●", stageColor[stageOf(pr)], bg);
            x += Math.max(0, 6 - displayWidth(number));
          } else x += 8;
        }
        if (showUpdated) write(age(session.lastActiveAt, now).padStart(8), ageColor(session.lastActiveAt, now), bg);
        nextLine();

        if (row.open) {
          const indent = "  ".repeat(depth + 2);
          write(indent, color.comment, bg);
          drawDetail(detailLine(session, row.key), Math.max(1, area.columns - displayWidth(indent)), (value, fg) => {
            write(value, fg, bg);
          });
          nextLine();
        }
      }
    } else if (!problem || sessions.length) {
      write(filter ? "no sessions match" : "no agents running · n to start one", color.comment);
    }

    y = height - footer.length - (current ? 2 : 1) - (mode === "agent" ? 1 : 0);
    x = area.x;
    if (mode === "agent") {
      const choices = startChoices(settings);
      const names = choices.map((agent) => (agent === "auto" ? "Auto" : agentName(agent)));
      const compact = names.reduce((total, name) => total + displayWidth(name) + 3, 4) > width - 2;
      if (!compact || 10 + displayWidth(names[agentIndex] ?? "") <= width - 2) write("new ", color.fgDim);
      if (compact) write("‹ ", color.comment);
      for (const [index, agent] of choices.entries()) {
        const selected = index === agentIndex;
        if (compact && !selected) continue;
        const name = names[index];
        write(
          selected ? `[${name}] ` : ` ${name}  `,
          selected ? (agent === "auto" ? color.tealBright : agentColor[agent]) : color.comment,
          color.bg,
          selected,
        );
      }
      if (compact) write("›", color.comment);
      nextLine();
    }
    for (const line of footer) {
      for (const segment of line) write(segment.text, segment.fg);
      nextLine();
    }
    if (current) {
      write(
        fit(
          `${agentName(current.agent)}${current.branch ? ` · ${current.branch}` : ""}${currentPr ? ` · ${currentPr.map(pullRequestLine).join(" · ")}` : ""} · ${label(current)} · ${sessionStatus(current).hint} · ${updated(current, now)}`,
          Math.max(1, width - 2),
          "end",
        ),
        color.comment,
      );
      nextLine();
    }
    write(
      mode === "confirm"
        ? hints(mode, pendingSession, width - 2, filter)
        : notice
          ? fit(notice, width - 2, "end")
          : hints(mode, current, width - 2, filter, current && expanded.has(sessionIdentity(current))),
      notice ? color.peach : color.comment,
    );
  }

  return { view, keys, start, stop };
}

/** Give subprocesses the original terminal, keeping the app state across renderer restarts. */
export function runKilnApp(props: Omit<AppProps, "withTerminal" | "onQuit">) {
  let terminal: ReturnType<typeof runApp> | undefined;
  let quitting = false;
  let finish: (code: number) => void = () => {};
  const done = new Promise<number>((resolve) => {
    finish = resolve;
  });
  function quit(code = 0) {
    quitting = true;
    app.stop();
    const running = terminal;
    terminal = undefined;
    running?.stop();
    finish(code);
  }
  const app = createApp({
    ...props,
    onQuit: quit,
    withTerminal: async (action) => {
      if (!terminal) throw new Error("terminal is already in use");
      const old = terminal;
      terminal = undefined;
      old.stop();
      try {
        return await action();
      } finally {
        if (!quitting) startTerminal();
      }
    },
  });
  function startTerminal() {
    // Explicit streams let tui remove their listeners when the renderer stops.
    const running = runApp({ ...app, input: process.stdin, output: process.stdout, colors: "truecolor", mouse: true });
    terminal = running;
    void running.done().then((code) => {
      if (terminal === running) quit(code);
    });
  }
  startTerminal();
  app.start(() => terminal?.redraw());
  return { quit, done };
}

/**
 * The title line by priority: the waiting count and the filter query stay, the sort label and then the task count go
 * first, and a long query keeps its end, where the typing happens.
 */
function headerLine(
  width: number,
  tasks: number,
  order: Settings["sort"],
  waiting: number,
  filter: string,
): { summary: string; waiting: string; query: string } {
  const sort = order === "project" ? "repository / task" : order.replaceAll("_", " ");
  // No count at zero: the list already shows whether anything waits.
  const waitingText = waiting
    ? firstFit(
        [` · ${waiting} need input`, ` ${waiting} waiting`, ` ${waiting}!`],
        Math.max(displayWidth(` ${waiting}!`), width - 4 - (filter ? 2 + displayWidth(filter) : 0)),
      )
    : "";
  // Drop optional counts before truncating the text being typed.
  const room = width - displayWidth(`kiln${waitingText}`);
  const query = filter && room > 2 ? ` /${fit(filter, room - 2, "start")}` : "";
  const summary =
    [` ${tasks} tasks · ${sort}`, ` ${tasks} tasks`].find((option) => displayWidth(option + query) <= room) ?? "";
  return { summary, waiting: waitingText, query };
}

function hints(mode: Mode, current: Session | undefined, width: number, filter: string, expanded = false): string {
  const action = current ? sessionAction(current) : undefined;
  switch (mode) {
    case "normal": {
      const close = action && "verb" in action ? `x ${action.verb}` : undefined;
      // The same test the `e` key makes: only a local session with a transcript has edits to read.
      const edits = current?.id && !current.remote && current.place.kind !== "cloud" ? "e edits" : undefined;
      const toggle = expanded ? "space collapse" : "space expand";
      const shown = [
        current && "j/k move",
        current && "enter open",
        current && toggle,
        edits,
        filter && "esc clear",
        "n new",
        "O orchestrator",
        close,
        "/ filter",
        "q quit",
      ].filter((hint): hint is string => Boolean(hint));
      return fitHints(
        shown,
        [
          "q quit",
          "enter open",
          ...(expanded ? [toggle, "e edits"] : ["e edits", toggle]),
          "esc clear",
          "n new",
          "O orchestrator",
          "/ filter",
          "j/k move",
          close ?? "",
        ],
        width,
      );
    }
    case "filter":
      return fitHints(
        ["type to filter", "enter keep", "esc clear"],
        ["esc clear", "enter keep", "type to filter"],
        width,
      );
    case "agent":
      return firstFit(
        [
          "h/l or j/k pick agent · enter to pick a directory in fzf · esc cancel",
          "h/l pick · enter pick directory · esc cancel",
          "h/l pick · enter dir · esc cancel",
          "h/l pick · enter dir · esc",
          "h/l · enter dir · esc",
          "h/l pick enter esc",
          "h/l enter esc",
        ],
        width,
      );
    case "confirm": {
      if (!current || !action) return "";
      if ("reason" in action) return fit(action.reason, width, "end");
      const question = `${action.verb} ${agentName(current.agent)}`;
      return firstFit(
        [
          `${question} in ${tilde(sessionDirectory(current))}? y to confirm, anything else cancels`,
          `${question}? y to confirm, anything else cancels`,
          `${question}? y confirms, else cancels`,
          `${question}? y confirms`,
          `${question}? y/n`,
        ],
        width,
      );
    }
  }
}

/** The dim detail line, with each pull request's dot in its stage colour. */
function drawDetail(parts: readonly DetailPart[], width: number, write: (value: string, fg: Color) => void) {
  let room = width;
  for (const [index, part] of parts.entries()) {
    if (room <= 0) break;
    const shown = fit(`${index ? " · " : ""}${part.text}`, room, "end");
    room -= displayWidth(shown);
    if (part.stage && shown.endsWith("●")) {
      write(shown.slice(0, -1), color.comment);
      write("●", stageColor[part.stage]);
    } else write(shown, color.comment);
  }
}
