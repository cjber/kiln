package com.cjber.kiln

/** `config` is the name `sort` takes in the machine's config.toml. */
enum class SessionOrder(val label: String, val config: String) {
    PROJECT("Project", "project"),
    RECENT("Last active", "last_active"),
    AGE("Oldest first", "age"),
    HARNESS("Agent", "harness"),
    DIRECTORY("Directory", "directory"),
}

enum class SessionScope(val label: String) {
    LIVE("Live"),
    PROGRESS("Progress"),
    HIDDEN("Hidden"),
}

fun isCurrentSession(row: Row, now: Long): Boolean =
    when (row.activity) {
        Activity.WORKING,
        Activity.WAITING -> true
        Activity.IDLE,
        Activity.UNKNOWN -> row.where != Place.CLOUD || isRecent(row, now)
        Activity.COMPLETED,
        Activity.STOPPED -> isRecent(row, now)
    }

private fun isRecent(row: Row, now: Long): Boolean =
    (row.active.takeIf { it > 0 } ?: row.started).let { it > 0 && now - it < 86_400_000 }

sealed interface SessionItem {
    val key: String

    data class Header(override val key: String, val name: String, val directory: String?) :
        SessionItem

    data class Entry(val row: Row, val depth: Int, val children: Int) : SessionItem {
        override val key = row.id
    }

    data class StageHeader(val stage: Stage, val count: Int) : SessionItem {
        override val key = "stage:${stage.id}"
    }
}

/**
 * The progress tab: current sessions on the computer grouped by how far their branch has got, the
 * stage that needs you first at the top and the most recently active session first within each.
 * Helpers share their parent's branch, so only top-level sessions are listed.
 */
fun progressItems(
    rows: List<Row>,
    filter: String = "",
    now: Long = System.currentTimeMillis(),
    hiddenIds: Set<String> = emptySet(),
): List<SessionItem> {
    val hidden = hiddenSessionIds(rows, hiddenIds)
    val needle = filter.trim().lowercase()
    val shown = rows.filter { row ->
        row.stage != null &&
            row.parent == null &&
            row.id !in hidden &&
            isCurrentSession(row, now) &&
            (needle.isEmpty() ||
                listOf(
                        row.title,
                        row.cwd,
                        row.branch,
                        row.repository.orEmpty(),
                        agentName(row.agent),
                        row.computer.orEmpty(),
                    )
                    .any { it.lowercase().contains(needle) } ||
                row.pr?.number?.toString() == needle.removePrefix("#"))
    }
    return Stage.entries.flatMap { stage ->
        val group =
            shown
                .filter { it.stage == stage }
                .sortedByDescending { it.active.takeIf { time -> time > 0 } ?: it.started }
        if (group.isEmpty()) emptyList()
        else
            listOf(SessionItem.StageHeader(stage, group.size)) +
                group.map { SessionItem.Entry(it, 0, 0) }
    }
}

fun sessionItems(
    rows: List<Row>,
    order: SessionOrder,
    filter: String,
    expanded: Set<String>,
    scope: SessionScope? = null,
    now: Long = System.currentTimeMillis(),
    agent: Agent? = null,
    activity: Activity? = null,
    hiddenIds: Set<String> = emptySet(),
): List<SessionItem> {
    val byId = rows.associateBy { it.id }
    fun canShow(row: Row, seen: Set<String> = emptySet()): Boolean {
        if (row.where != Place.ELSEWHERE || row.url != null) return true
        if (row.id in seen) return false
        return byId[row.parent]?.let { canShow(it, seen + row.id) } ?: false
    }
    val hidden = hiddenSessionIds(rows, hiddenIds)
    val eligible = rows.filter {
        canShow(it) && ((it.id in hidden) == (scope == SessionScope.HIDDEN))
    }
    val parents = eligible.associate { it.id to eligible.find { parent -> parent.id == it.parent } }
    val matching =
        eligible
            .filter { row ->
                (when (scope) {
                    null,
                    SessionScope.HIDDEN -> true
                    SessionScope.LIVE,
                    SessionScope.PROGRESS -> isCurrentSession(row, now)
                }) &&
                    (agent == null || row.agent == agent) &&
                    (activity == null || row.activity == activity)
            }
            .filter { row ->
                listOf(
                        row.title,
                        row.cwd,
                        row.agent.id,
                        row.branch,
                        row.activity.id,
                        sessionStatus(row).label,
                        row.computer.orEmpty(),
                        row.nebula?.group.orEmpty(),
                        row.nebula?.doing.orEmpty(),
                    )
                    .any { it.contains(filter, ignoreCase = true) }
            }
            .map { it.id }
            .toMutableSet()
    matching.toList().forEach { id ->
        var parent = parents[id]
        val seen = mutableSetOf<String>()
        while (parent != null && seen.add(parent.id)) {
            matching.add(parent.id)
            parent = parents[parent.id]
        }
    }
    val roots = eligible.filter { parents[it.id] == null && it.id in matching }
    // The same order as the terminal list (src/session-sort.ts): project groups gather a worktree
    // with its
    // repository, and ties fall to the most recently active, then the directory, then the oldest.
    fun groupDirectory(row: Row) =
        if (order == SessionOrder.PROJECT) row.repository ?: row.cwd else row.cwd
    fun groupName(row: Row) =
        if (row.where == Place.CLOUD) row.nebula?.group ?: row.title
        else
            groupDirectory(row).trimEnd('/').substringAfterLast('/').ifEmpty { groupDirectory(row) }
    val primary =
        when (order) {
            SessionOrder.PROJECT -> compareBy<Row> { groupName(it).lowercase() }
            SessionOrder.DIRECTORY ->
                compareBy { if (it.where == Place.CLOUD) groupName(it) else it.cwd }
            SessionOrder.RECENT -> compareByDescending { it.active }
            SessionOrder.AGE -> compareBy { it.started }
            SessionOrder.HARNESS -> compareBy { it.agent.id }
        }
    val comparator =
        (if (order == SessionOrder.RECENT || order == SessionOrder.AGE) primary
            else primary.thenByDescending { it.active })
            .thenBy { it.cwd }
            .thenBy { it.started }
    val grouped = order == SessionOrder.PROJECT || order == SessionOrder.DIRECTORY
    val groups =
        roots.sortedWith(comparator).groupBy {
            if (!grouped) "all"
            else if (it.nebula != null) "nebula:${it.nebula.group}"
            else if (it.where == Place.CLOUD) "task:${it.id}" else "dir:${groupDirectory(it)}"
        }
    val result = mutableListOf<SessionItem>()
    val seen = mutableSetOf<String>()
    fun append(row: Row, depth: Int) {
        if (row.id !in matching || !seen.add(row.id)) return
        val children =
            eligible
                .filter { parents[it.id]?.id == row.id && it.id in matching }
                .sortedWith(comparator)
        result.add(SessionItem.Entry(row, depth, children.size))
        if (row.id in expanded || filter.isNotBlank() || activity != null || agent != null)
            children.forEach { append(it, depth + 1) }
    }
    groups.forEach { (key, group) ->
        if (grouped) {
            val first = group.first()
            result.add(
                SessionItem.Header(
                    key,
                    groupName(first),
                    groupDirectory(first).takeIf { first.where != Place.CLOUD },
                )
            )
        }
        group.forEach { append(it, 0) }
    }
    return result
}

fun sessionTreeIds(rows: List<Row>, id: String): Set<String> {
    val ids = mutableSetOf(id)
    fun append(parent: String) {
        rows.filter { it.parent == parent }.forEach { if (ids.add(it.id)) append(it.id) }
    }
    append(id)
    return ids
}

/** True when the listed sessions run on more than one computer, so rows show a computer column. */
fun showsComputerColumn(rows: List<Row>): Boolean =
    rows.mapNotNull { it.computer }.distinct().size > 1

fun hiddenSessionIds(rows: List<Row>, hiddenIds: Set<String>): Set<String> =
    hiddenIds.flatMapTo(mutableSetOf()) { sessionTreeIds(rows, it) }

/** Stored as `id` or `id<TAB>ACTIVITY`: the activity a session had when it was hidden. */
fun hiddenEntries(stored: Set<String>): Map<String, Activity?> = stored.associate { entry ->
    entry.substringBefore('\t') to
        Activity.entries.find { it.name == entry.substringAfter('\t', "") }
}

fun storedHidden(entries: Map<String, Activity?>): Set<String> =
    entries.mapTo(mutableSetOf()) { (id, activity) ->
        if (activity == null) id else "$id\t${activity.name}"
    }

/** Hide `ids`, remembering each session's activity now; ids already hidden keep theirs. */
fun hideWithActivity(
    rows: List<Row>,
    entries: Map<String, Activity?>,
    ids: Set<String>,
): Map<String, Activity?> {
    val byId = rows.associateBy { it.id }
    return ids.associateWith { id -> entries[id] ?: byId[id]?.activity }
}

/**
 * A hidden session comes back, with its parents and helpers, once its activity changes, so a long
 * job hidden while working returns when it finishes or needs input. An activity that becomes
 * unknown is no change: the machine has only lost sight of it for now.
 */
fun settleHidden(rows: List<Row>, entries: Map<String, Activity?>): Map<String, Activity?> {
    val byId = rows.associateBy { it.id }
    val changed = entries.filter { (id, was) ->
        val now = byId[id]?.activity
        was != null && now != null && now != Activity.UNKNOWN && now != was
    }
    val restored = changed.keys.flatMapTo(mutableSetOf()) { sessionRestoreIds(rows, it) }
    return entries
        .filterKeys { it !in restored }
        .mapValues { (id, was) ->
            was ?: byId[id]?.activity?.takeIf { it != Activity.UNKNOWN }
        }
}

fun sessionRestoreIds(rows: List<Row>, id: String): Set<String> {
    val ids = sessionTreeIds(rows, id).toMutableSet()
    val byId = rows.associateBy { it.id }
    var parent = byId[id]?.parent
    while (parent != null && ids.add(parent)) parent = byId[parent]?.parent
    return ids
}
