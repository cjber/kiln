package com.cjber.kiln

import java.net.URI
import org.json.JSONObject

data class Host(val origin: String, val name: String, val token: String)

enum class Agent(val id: String) {
    AUTO("auto"),
    CLAUDE("claude"),
    CODEX("codex"),
    OPENCODE("opencode"),
    PI("pi"),
    MUSE("muse"),
    AGY("agy"),
    /** Nebula's own engine, or a harness kiln has no name for. */
    NEBULA("nebula"),
}

/** OTHER is a place kind this version does not know; it renders as a native terminal. */
enum class Place(val id: String) {
    CLOUD("cloud"),
    KILN("kiln"),
    BACKGROUND("background"),
    KITTY("kitty"),
    ELSEWHERE("elsewhere"),
    OTHER(""),
}

enum class Activity(val id: String) {
    WORKING("working"),
    WAITING("waiting"),
    IDLE("idle"),
    COMPLETED("completed"),
    STOPPED("stopped"),
    UNKNOWN("unknown"),
}

/** How far a session's branch has got, most urgent first, as the progress tab orders it. */
enum class Stage(val id: String, val label: String) {
    FAILING("failing", "PR failing"),
    CHECKS("checks", "Checks running"),
    GREEN("green", "PR green"),
    WORKING("working", "Working"),
    DONE("done", "Merged"),
}

/** One of a session's pull requests and its check counts. */
data class PullInfo(
    val number: Int,
    val url: String,
    val draft: Boolean,
    /** Labelled for the merge queue. */
    val queued: Boolean,
    val passed: Int,
    val failed: Int,
    val running: Int,
    /** OPEN, MERGED or CLOSED; older machines leave it out. */
    val state: String = "OPEN",
    /** The repository's name, from the link. */
    val repository: String = url.substringAfter("github.com/").split("/").getOrElse(1) { "" },
) {
    /** How far this pull request has got, as `Stage` names it for a session. */
    val stage: Stage
        get() =
            when {
                state == "MERGED" -> Stage.DONE
                state != "OPEN" -> Stage.WORKING
                failed > 0 -> Stage.FAILING
                running > 0 -> Stage.CHECKS
                else -> Stage.GREEN
            }
}

enum class ConnectionState {
    CONNECTING,
    CONNECTED,
    DISCONNECTED,
    INVALID,
    REVOKED,
}

/** A Nebula run's Channel or workspace, and its Nebula agent with that agent's current step. */
data class NebulaRun(val group: String, val doing: String)

data class Row(
    val id: String,
    val agent: Agent,
    val title: String,
    val cwd: String,
    val branch: String,
    val activity: Activity,
    val where: Place,
    val started: Long,
    val active: Long,
    val url: String?,
    val label: String,
    val exact: Boolean,
    val parent: String? = null,
    /** Kiln's tmux name for a session it runs, which a session this phone started is found by. */
    val terminal: String? = null,
    /** When the person last attached to or typed in its terminal on the machine, by its clock. */
    val seen: Long = 0,
    /** The repository a worktree belongs to, when the machine says; project groups gather by it. */
    val repository: String? = null,
    /** Null for cloud tasks and machines that do not report it. */
    val stage: Stage? = null,
    /** The most urgent of `prs`, which machines before multiple pull requests send alone. */
    val pr: PullInfo? = null,
    val prs: List<PullInfo> = emptyList(),
    /** A restart stopped it, and the machine can start its conversation again. */
    val resumable: Boolean = false,
    /** Which of its agent's accounts it runs on, when the machine has more than one. */
    val account: String? = null,
    /** The computer this session runs on; machines that predate the field send none. */
    val computer: String? = null,
    /** When an offline computer last answered; absent while it answers or on older machines. */
    val offlineSince: Long? = null,
    /** Set on a Nebula run. */
    val nebula: NebulaRun? = null,
) {
    /** Every pull request the session's branch has or it opened, most urgent first. */
    val pulls: List<PullInfo>
        get() = prs.ifEmpty { listOfNotNull(pr) }
}

data class Snapshot(
    val instance: String,
    val sequence: Long,
    val updated: Long,
    val problem: String,
    val rows: List<Row>,
    /** Whether the machine takes new sessions and prompts from this phone. */
    val write: Boolean = false,
    /** The order the machine's terminal list opens in. */
    val sort: SessionOrder? = null,
)

/**
 * Where the machine offers to start a session, most recent first, and the agents it has enabled.
 */
data class StartOptions(
    val directories: List<String>,
    val agents: List<Agent>,
    /** The accounts of agents that have more than one; machines before accounts send none. */
    val accounts: List<AccountOption> = emptyList(),
    /** The computers a session can start on, this computer first; older machines send none. */
    val computers: List<String> = emptyList(),
)

/**
 * One account a session can start on. [state] is the machine's word for it: `ok` when a run can
 * start there now, otherwise why not (`spent`, `login`, `disabled`).
 */
data class AccountOption(val agent: Agent, val name: String, val state: String) {
    val usable: Boolean
        get() = state == "ok"
}

fun parseStartOptions(source: String): StartOptions {
    val json = JSONObject(source)
    val directories = json.getJSONArray("directories")
    val agents = json.getJSONArray("agents")
    require(directories.length() <= 1_000)
    return StartOptions(
        (0 until directories.length()).map { directories.getString(it) },
        (0 until agents.length()).mapNotNull { index ->
            Agent.entries.find { it.id == agents.getString(index) }
        },
        json.optJSONArray("accounts").let { list ->
            (0 until minOf(list?.length() ?: 0, 100)).mapNotNull { index ->
                val item = list?.optJSONObject(index) ?: return@mapNotNull null
                val agent = Agent.entries.find { it.id == item.optString("agent") }
                val name = item.optString("name")
                if (agent == null || name.isEmpty()) null
                else AccountOption(agent, name, item.optString("state"))
            }
        },
        json.optJSONArray("computers").let { list ->
            (0 until minOf(list?.length() ?: 0, 100)).mapNotNull { index ->
                list?.optString(index)?.takeIf { it.isNotEmpty() }
            }
        },
    )
}

/** The tmux name of a session the machine just started. */
fun parseStarted(source: String): String {
    val terminal = JSONObject(source).getString("terminal")
    require(terminal.matches(Regex("[a-z]+-[A-Za-z0-9-]{1,64}")))
    return terminal
}

/** What the send box shows after a prompt: delivered, or why it waits, in kiln msg's own words. */
fun parseSent(source: String): String {
    val json = JSONObject(source)
    return if (json.getBoolean("delivered")) {
        if (json.has("note")) "Delivered. ${json.getString("note")}" else "Delivered"
    } else "Waiting: ${json.getString("reason").replaceFirstChar { it.uppercase() }}"
}

/**
 * A session on the computer opens in the app's own view on a machine that takes writes; a cloud
 * task opens its details.
 */
fun opensView(snapshot: Snapshot?, row: Row): Boolean =
    snapshot?.write == true && row.where != Place.CLOUD

/** Phones send prompts only to sessions that are running somewhere kiln can reach. */
fun canMessage(row: Row): Boolean =
    row.where != Place.CLOUD &&
        row.activity != Activity.COMPLETED &&
        row.activity != Activity.STOPPED

/**
 * When the phone last received a successful load. The machine leaves `updatedAt` unchanged after a
 * failed refresh, so a changed value marks a new load; the phone times it with its own clock
 * because the two clocks need not agree.
 */
fun receivedAt(previous: Snapshot?, next: Snapshot, received: Long, now: Long): Long =
    if (previous?.updated != next.updated) now else received

fun httpsOrigin(value: String): String {
    val uri = URI(value)
    require(
        uri.scheme == "https" &&
            !uri.host.isNullOrBlank() &&
            uri.rawUserInfo == null &&
            uri.rawQuery == null &&
            uri.rawFragment == null &&
            (uri.path.isNullOrEmpty() || uri.path == "/")
    ) {
        "Use an HTTPS server URL without a path"
    }
    return "https://${uri.rawAuthority}"
}

fun invitation(value: String): Pair<String, String> {
    val uri = URI(value.trim())
    require(uri.scheme == "kiln" && uri.host == "pair" && uri.rawFragment == null) {
        "Paste a kiln pairing invitation"
    }
    val parts =
        uri.rawQuery.orEmpty().split('&').associate { part ->
            val fields = part.split('=', limit = 2)
            require(fields.size == 2)
            java.net.URLDecoder.decode(fields[0], "UTF-8") to
                java.net.URLDecoder.decode(fields[1], "UTF-8")
        }
    val code = parts["code"].orEmpty()
    require(code.matches(Regex("[A-Za-z0-9_-]{43}"))) { "Invalid pairing code" }
    return httpsOrigin(parts["server"].orEmpty()) to code
}

/** The message the pairing invitation field shows for `value`, or "" when it can be used. */
fun invitationError(value: String): String =
    try {
        invitation(value)
        ""
    } catch (_: Exception) {
        "Paste a valid kiln invitation with an HTTPS server URL"
    }

/**
 * OpenCode sessions open through a one-use sign-in path on the paired kiln server, which signs the
 * browser in to OpenCode and redirects to the session. Resolving it against `origin` keeps it on
 * the paired machine.
 */
private fun opencodeLink(value: String, origin: String?): String? {
    if (origin == null || !value.matches(Regex("/opencode/[A-Za-z0-9_-]{32}"))) return null
    val base = runCatching { URI(origin) }.getOrNull() ?: return null
    if (
        base.scheme != "https" || base.rawUserInfo != null || base.rawPath.trimEnd('/').isNotEmpty()
    )
        return null
    return origin.trimEnd('/') + value
}

/** A Nebula run opens its thread in the Nebula app, whichever agent runs it. */
fun nebulaLink(value: String): String? {
    val uri = runCatching { URI(value) }.getOrNull() ?: return null
    return value.takeIf {
        uri.scheme == "https" && uri.rawAuthority == "app.nebula.gg" && uri.rawFragment == null
    }
}

/** `origin` is the paired kiln server, the only host an OpenCode link may point at. */
fun safeLink(agent: Agent, value: String, origin: String? = null): String? {
    if (agent == Agent.OPENCODE) return opencodeLink(value, origin)
    val uri =
        try {
            URI(value)
        } catch (_: Exception) {
            return null
        }
    if (
        uri.scheme != "https" ||
            uri.rawUserInfo != null ||
            uri.port != -1 ||
            uri.rawFragment != null
    )
        return null
    return when (agent) {
        Agent.CLAUDE ->
            value.takeIf {
                uri.host == "claude.ai" &&
                    uri.rawQuery == null &&
                    uri.rawPath.matches(Regex("/code/(session|cse)_[A-Za-z0-9_-]+"))
            }
        Agent.CODEX ->
            value.takeIf {
                uri.host == "chatgpt.com" &&
                    ((uri.rawQuery == null &&
                        (uri.rawPath == "/codex" ||
                            uri.rawPath.matches(Regex("/codex/tasks/[A-Za-z0-9_-]+")))) ||
                        (uri.rawPath.matches(
                            Regex(
                                "/codex/remote/thread/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}"
                            )
                        ) &&
                            uri.rawQuery?.matches(
                                Regex("hostId=slingshot%3Aenv_[A-Za-z0-9_-]+%3A8765")
                            ) == true))
            }
        Agent.AUTO,
        Agent.OPENCODE,
        Agent.PI,
        Agent.MUSE,
        Agent.AGY,
        Agent.NEBULA -> null
    }
}

/** A pull request the machine reported, kept only when its link is a GitHub pull request. */
private fun parsePull(json: JSONObject?): PullInfo? {
    if (json == null) return null
    val url = json.optString("url")
    if (!url.matches(Regex("https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+")))
        return null
    val checks = json.optJSONObject("checks")
    return PullInfo(
        json.getInt("number"),
        url,
        json.optBoolean("draft"),
        json.optBoolean("queued"),
        checks?.optInt("passed") ?: 0,
        checks?.optInt("failed") ?: 0,
        checks?.optInt("running") ?: 0,
        json.optString("state", "OPEN"),
    )
}

fun parseSnapshot(source: String, origin: String? = null): Snapshot {
    val json = JSONObject(source)
    require(json.getInt("version") == 1)
    val items =
        listOfNotNull(json.getJSONArray("sessions"), json.optJSONArray("runs")).flatMap { array ->
            require(array.length() <= 10_000)
            (0 until array.length()).map(array::getJSONObject)
        }
    val rows = items.mapNotNull { item ->
        // A newer machine can list an agent this version does not know; the rest still show.
        val agent =
            item.getString("agent").let { id ->
                Agent.entries.find { it.id == id && it != Agent.AUTO }
            } ?: return@mapNotNull null
        val nebula =
            item
                .optString("group")
                .takeIf { it.isNotEmpty() }
                ?.let { NebulaRun(it, item.optString("doing")) }
        val handoff = item.getJSONObject("handoff")
        val url =
            if (!handoff.has("url")) null
            else if (nebula != null) nebulaLink(handoff.getString("url"))
            else safeLink(agent, handoff.getString("url"), origin)
        Row(
            item.getString("id"),
            agent,
            item.getString("title"),
            item.getString("cwd"),
            item.optString("branch"),
            // A finished background job reports how it ended instead of an activity.
            (item.optString("lifecycle").takeIf { it == "completed" || it == "stopped" }
                    ?: item.optString("activity"))
                .let { id -> Activity.entries.find { it.id == id } ?: Activity.UNKNOWN },
            item.getString("where").let { id ->
                Place.entries.find { it.id == id } ?: Place.OTHER
            },
            item.getLong("startedAt"),
            item.optLong("lastActiveAt"),
            url,
            if (url != null) handoff.getString("label")
            else handoff.optString("reason", "No verified session link"),
            handoff.optBoolean("exact"),
            item.optString("parentId").takeIf { it.isNotEmpty() },
            item.optString("terminal").takeIf { it.isNotEmpty() },
            item.optLong("seenAt"),
            item.optString("repository").takeIf { it.isNotEmpty() },
            item.optString("stage").let { id -> Stage.entries.find { it.id == id } },
            runCatching { parsePull(item.optJSONObject("pr")) }.getOrNull(),
            item.optJSONArray("prs").let { list ->
                (0 until minOf(list?.length() ?: 0, 100)).mapNotNull { index ->
                    runCatching { parsePull(list?.optJSONObject(index)) }.getOrNull()
                }
            },
            item.optBoolean("resumable"),
            item.optString("account").takeIf { it.isNotEmpty() },
            item.optString("computer").takeIf { it.isNotEmpty() },
            item.optLong("offlineSince").takeIf { it > 0 },
            nebula,
        )
    }
    return Snapshot(
        json.getString("instance"),
        json.getLong("sequence"),
        json.getLong("updatedAt"),
        json.getString("problem"),
        rows,
        json.optBoolean("write"),
        SessionOrder.entries.find { it.config == json.optString("sort") },
    )
}
