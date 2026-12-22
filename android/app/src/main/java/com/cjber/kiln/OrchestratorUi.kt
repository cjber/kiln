package com.cjber.kiln

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

enum class OrchestratorTone {
    ATTENTION,
    DANGER,
    READY,
    ACTIVE,
    DONE,
    MUTED,
}

data class OrchestratorBlockerRow(
    val number: Int,
    val row: Row,
    val detail: String,
    val repo: String,
    val tone: OrchestratorTone,
)

data class OrchestratorActiveRow(
    val row: Row,
    val state: String,
    val tone: OrchestratorTone,
)

data class OrchestratorDoneRow(
    val row: Row,
    val summary: String,
)

data class OrchestratorStatusModel(
    val needsYou: List<OrchestratorBlockerRow>,
    val active: List<OrchestratorActiveRow>,
    val done: List<OrchestratorDoneRow>,
)

data class OrchestratorChatMessage(
    val id: String,
    val kind: String,
    val text: String,
    val pending: Boolean = false,
)

data class OrchestratorFeed(
    val state: String,
    val identity: String?,
    val agent: Agent?,
    val account: String?,
    val busy: Boolean,
    val queued: Int,
    val error: String?,
    val write: Boolean,
    val messages: List<OrchestratorChatMessage>,
)

fun parseOrchestratorFeed(source: String): OrchestratorFeed {
    val json = JSONObject(source)
    val items = json.optJSONArray("messages")
    val messages =
        if (items == null) emptyList()
        else
            (0 until items.length()).mapNotNull { index ->
                val item = items.optJSONObject(index) ?: return@mapNotNull null
                OrchestratorChatMessage(
                    id = item.optString("id"),
                    kind = item.optString("kind", "agent"),
                    text = item.optString("text"),
                    pending = item.optBoolean("pending", false),
                )
            }
    val agentId = json.optString("agent", "")
    return OrchestratorFeed(
        state = json.optString("state", "idle"),
        identity = json.optString("identity").takeIf { it.isNotEmpty() },
        agent = Agent.entries.find { it.id == agentId },
        account = json.optString("account").takeIf { it.isNotEmpty() },
        busy = json.optBoolean("busy", false),
        queued = json.optInt("queued", 0),
        error = json.optString("error").takeIf { it.isNotEmpty() },
        write = json.optBoolean("write", false),
        messages = messages,
    )
}

private fun repoName(row: Row): String {
    if (row.where == Place.CLOUD) return row.title
    val path = (row.repository ?: row.cwd).trimEnd('/')
    return path.substringAfterLast('/').ifEmpty { path }
}

private fun pullStateLabel(pr: PullInfo): String =
    when {
        pr.state == "MERGED" -> "PR #${pr.number} merged"
        pr.state != "OPEN" -> "PR #${pr.number} closed"
        pr.failed > 0 -> "PR #${pr.number} failing (${pr.failed} failed)"
        pr.running > 0 -> "PR #${pr.number} checks (${pr.running} running)"
        pr.queued -> "PR #${pr.number} queued"
        pr.draft -> "PR #${pr.number} draft"
        pr.passed == 0 -> "PR #${pr.number} checks pending"
        else -> "PR #${pr.number} green"
    }

/**
 * Deterministic 3-band classification matching `src/orchestrator-status.ts`: every visible session
 * appears in exactly one of `needsYou`, `active`, or `done`.
 */
fun classifyMobileSessions(
    rows: List<Row>,
    excludeId: String? = null,
    hiddenIds: Set<String> = emptySet(),
    now: Long = System.currentTimeMillis(),
): OrchestratorStatusModel {
    val hidden = hiddenSessionIds(rows, hiddenIds)
    val blockers = mutableListOf<Pair<Int, OrchestratorBlockerRow>>()
    val active = mutableListOf<OrchestratorActiveRow>()
    val done = mutableListOf<OrchestratorDoneRow>()

    for (row in rows) {
        if (row.id == excludeId || row.id in hidden) continue
        if (!isCurrentSession(row, now)) continue
        val openPrs = row.pulls.filter { it.state == "OPEN" }.sortedByDescending { it.number }
        val openPr = openPrs.firstOrNull()
        val failingPr = openPrs.firstOrNull { it.failed > 0 }
        val greenPr = openPrs.firstOrNull {
            !it.draft && !it.queued && it.passed > 0 && it.stage == Stage.GREEN
        }
        val mergedPr =
            if (openPr == null) row.pulls.filter { it.state == "MERGED" }.maxByOrNull { it.number }
            else null
        val repo = repoName(row)
        val closeable = row.where == Place.KILN || row.where == Place.BACKGROUND
        val waitingOnCi = openPrs.any { it.running > 0 || it.queued }

        when {
            row.activity == Activity.WAITING ->
                blockers +=
                    0 to
                        OrchestratorBlockerRow(
                            0,
                            row,
                            "needs input",
                            repo,
                            OrchestratorTone.ATTENTION,
                        )
            failingPr != null ->
                blockers +=
                    1 to
                        OrchestratorBlockerRow(
                            0,
                            row,
                            "PR #${failingPr.number} failing (${failingPr.failed} failed)",
                            repo,
                            OrchestratorTone.DANGER,
                        )
            row.activity == Activity.IDLE && greenPr != null ->
                blockers +=
                    2 to
                        OrchestratorBlockerRow(
                            0,
                            row,
                            "PR #${greenPr.number} green · ready to merge",
                            repo,
                            OrchestratorTone.READY,
                        )
            row.activity == Activity.IDLE &&
                row.where != Place.CLOUD &&
                mergedPr == null &&
                !waitingOnCi ->
                blockers +=
                    3 to
                        OrchestratorBlockerRow(
                            0,
                            row,
                            if (openPr != null) "ready · ${pullStateLabel(openPr)}"
                            else "ready for input",
                            repo,
                            OrchestratorTone.READY,
                        )
            (row.activity == Activity.COMPLETED ||
                (row.activity == Activity.IDLE && mergedPr != null)) && closeable ->
                blockers +=
                    4 to
                        OrchestratorBlockerRow(
                            0,
                            row,
                            if (mergedPr != null) "PR #${mergedPr.number} merged · ready to close"
                            else "completed · ready to close",
                            repo,
                            OrchestratorTone.DONE,
                        )
            row.activity == Activity.COMPLETED ||
                (row.activity == Activity.IDLE && mergedPr != null) ->
                done +=
                    OrchestratorDoneRow(
                        row,
                        if (mergedPr != null) "PR #${mergedPr.number} merged · ${row.title}"
                        else row.title,
                    )
            else -> {
                val state =
                    when {
                        row.activity == Activity.STOPPED -> "stopped · tap to resume"
                        openPr != null -> pullStateLabel(openPr)
                        else -> activityName(row.activity).lowercase()
                    }
                val tone =
                    when {
                        row.activity == Activity.STOPPED || row.activity == Activity.UNKNOWN ->
                            OrchestratorTone.MUTED
                        openPr != null && openPr.running > 0 -> OrchestratorTone.ATTENTION
                        row.activity == Activity.WORKING -> OrchestratorTone.ACTIVE
                        else -> OrchestratorTone.READY
                    }
                active += OrchestratorActiveRow(row, state, tone)
            }
        }
    }

    val numbered =
        blockers
            .sortedWith(
                compareBy<Pair<Int, OrchestratorBlockerRow>> { it.first }
                    .thenByDescending {
                        it.second.row.active
                    }
            )
            .mapIndexed { idx, (_, item) -> item.copy(number = idx + 1) }

    return OrchestratorStatusModel(numbered, active, done)
}

private fun toneColor(tone: OrchestratorTone): Color =
    when (tone) {
        OrchestratorTone.ATTENTION -> Tui.yellow
        OrchestratorTone.DANGER -> Tui.red
        OrchestratorTone.READY -> Tui.ready
        OrchestratorTone.ACTIVE -> Tui.tealBright
        OrchestratorTone.DONE -> Tui.tealBright
        OrchestratorTone.MUTED -> Tui.comment
    }

private fun toneBadgeBg(tone: OrchestratorTone): Color? =
    when (tone) {
        OrchestratorTone.READY -> Tui.readyBg
        OrchestratorTone.ATTENTION -> Tui.yellowBg
        OrchestratorTone.DANGER -> Tui.redBg
        else -> null
    }

internal fun draftRows(
    current: List<OrchestratorBlockerRow>,
    ids: List<String>?,
): List<OrchestratorBlockerRow> {
    if (ids == null) return current
    val byId = current.associateBy { it.row.id }
    return ids.mapIndexedNotNull { index, id -> byId[id]?.copy(number = index + 1) }
}

@Composable
fun OrchestratorPanel(
    rows: List<Row>,
    hiddenIds: Set<String>,
    now: Long,
    feed: OrchestratorFeed?,
    canWrite: Boolean,
    sending: Boolean,
    sendError: String,
    onSend: (String, List<String>) -> Unit,
    onOpenRow: (Row) -> Unit,
    header: @Composable () -> Unit,
    modifier: Modifier = Modifier,
) {
    val status =
        remember(rows, feed?.identity, hiddenIds, now) {
            classifyMobileSessions(rows, feed?.identity, hiddenIds, now)
        }
    var draft by rememberSaveable { mutableStateOf("") }
    var draftIds by rememberSaveable { mutableStateOf<ArrayList<String>?>(null) }
    val needsYou = draftRows(status.needsYou, draftIds)
    val chatState = rememberLazyListState()
    val messages = feed?.messages.orEmpty()

    LaunchedEffect(messages.size) {
        if (messages.isNotEmpty()) chatState.scrollToItem(messages.lastIndex)
    }

    Column(modifier.fillMaxSize().padding(horizontal = 12.dp)) {
        header()

        // Top half: calm at-a-glance status (needs you / active / done)
        LazyColumn(
            modifier = Modifier.fillMaxWidth().weight(0.46f),
            contentPadding = PaddingValues(vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            item(key = "hdr-needs") {
                SectionBandHeading(
                    label = "needs you",
                    suffix = if (needsYou.isEmpty()) " · zero" else " · ${needsYou.size}",
                    color = if (needsYou.isEmpty()) Tui.green else Tui.yellow,
                )
            }
            if (needsYou.isEmpty()) {
                item(key = "empty-needs") {
                    Text(
                        "Nothing waiting on you.",
                        style = MaterialTheme.typography.bodySmall,
                        color = Tui.fgDim,
                        modifier = Modifier.padding(start = 8.dp, bottom = 6.dp),
                    )
                }
            } else {
                items(needsYou, key = { "need:${it.row.id}" }) { item ->
                    Row(
                        Modifier.fillMaxWidth()
                            .clickable { onOpenRow(item.row) }
                            .padding(horizontal = 6.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            "${item.number}",
                            style = MaterialTheme.typography.labelLarge,
                            color = Tui.yellow,
                            fontWeight = FontWeight.Bold,
                        )
                        Column(
                            Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                item.row.title,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = Tui.fgBright,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                val accent = toneColor(item.tone)
                                val pillBg = toneBadgeBg(item.tone)
                                if (pillBg != null) {
                                    Text(
                                        "● ${item.detail}",
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.Bold,
                                        color = accent,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier =
                                            Modifier.background(pillBg, RoundedCornerShape(4.dp))
                                                .padding(horizontal = 6.dp, vertical = 1.dp),
                                    )
                                } else {
                                    Text(
                                        item.detail,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = accent,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                Text(
                                    item.repo,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = Tui.orange,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }

            item(key = "hdr-active") {
                SectionBandHeading(
                    label = "active",
                    suffix = " · ${status.active.size}",
                    color = Tui.tealBright,
                    topPad = 8,
                )
            }
            items(status.active, key = { "act:${it.row.id}" }) { item ->
                Row(
                    Modifier.fillMaxWidth()
                        .clickable { onOpenRow(item.row) }
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        agentName(item.row.agent),
                        style = MaterialTheme.typography.labelMedium,
                        color = agentColor(item.row.agent),
                        modifier = Modifier.width(64.dp),
                        maxLines = 1,
                    )
                    Text(
                        item.row.title,
                        style = MaterialTheme.typography.bodySmall,
                        color = Tui.fg,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    StatusDot(toneColor(item.tone))
                    Text(
                        relativeTime(item.row.active, now),
                        style = MaterialTheme.typography.labelSmall,
                        color = Tui.comment,
                    )
                }
            }

            if (status.done.isNotEmpty()) {
                item(key = "hdr-done") {
                    SectionBandHeading(
                        label = "done",
                        suffix = " · ${status.done.size}",
                        color = Tui.green,
                        topPad = 8,
                    )
                }
                items(status.done, key = { "done:${it.row.id}" }) { item ->
                    Row(
                        Modifier.fillMaxWidth()
                            .clickable { onOpenRow(item.row) }
                            .padding(horizontal = 6.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text("✓", color = Tui.green, style = MaterialTheme.typography.labelMedium)
                        Text(
                            item.summary,
                            style = MaterialTheme.typography.bodySmall,
                            color = Tui.fgDim,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

        // Bottom half: single `auto`-driven orchestrator chat + input box
        Column(Modifier.fillMaxWidth().weight(0.54f).padding(top = 6.dp, bottom = 8.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    "orchestrator",
                    style = MaterialTheme.typography.labelLarge,
                    color = Tui.peach,
                    fontWeight = FontWeight.Bold,
                )
                Text("·", color = Tui.comment, style = MaterialTheme.typography.labelMedium)
                Text(
                    "auto" + (feed?.agent?.let { " (${agentName(it)})" } ?: ""),
                    style = MaterialTheme.typography.labelMedium,
                    color = Tui.tealBright,
                )
                if (feed?.busy == true) {
                    Text(
                        "working…",
                        style = MaterialTheme.typography.labelSmall,
                        color = Tui.comment,
                    )
                }
                if ((feed?.queued ?: 0) > 0) {
                    Text(
                        "${feed?.queued} queued",
                        style = MaterialTheme.typography.labelSmall,
                        color = Tui.yellow,
                    )
                }
            }

            LazyColumn(
                state = chatState,
                modifier = Modifier.fillMaxWidth().weight(1f),
                verticalArrangement = Arrangement.spacedBy(6.dp),
                contentPadding = PaddingValues(vertical = 4.dp),
            ) {
                if (messages.isEmpty()) {
                    item(key = "orch-empty") {
                        Text(
                            if (feed?.state == "starting") "Starting orchestrator via auto…"
                            else
                                "Tell the orchestrator what to relay, start (auto), or close across your sessions.",
                            style = MaterialTheme.typography.bodySmall,
                            color = Tui.fgDim,
                        )
                    }
                } else {
                    items(messages, key = { it.id }) { msg ->
                        when (msg.kind) {
                            "you" ->
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(
                                        "you",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = Tui.peach,
                                        fontWeight = FontWeight.Bold,
                                    )
                                    Text(
                                        msg.text,
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = if (msg.pending) Tui.fgDim else Tui.fgBright,
                                    )
                                }
                            "tool" ->
                                Text(
                                    "-> ${msg.text}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = Tui.green,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            else ->
                                Text(
                                    msg.text,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = Tui.fg,
                                )
                        }
                    }
                }
            }

            val problemText = sendError.ifEmpty { feed?.error.orEmpty() }
            if (problemText.isNotEmpty()) {
                Text(
                    problemText,
                    style = MaterialTheme.typography.bodySmall,
                    color = Tui.red,
                    modifier = Modifier.padding(bottom = 4.dp),
                )
            }

            if (canWrite) {
                Row(
                    Modifier.fillMaxWidth().padding(top = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedTextField(
                        value = draft,
                        onValueChange = { next ->
                            if (next.isBlank()) draftIds = null
                            else if (draft.isBlank())
                                draftIds = status.needsYou.mapTo(arrayListOf()) { it.row.id }
                            draft = next
                        },
                        modifier = Modifier.weight(1f),
                        placeholder = {
                            Text(
                                "Tell orchestrator (e.g. 1 approved, close 3)",
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        },
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodyMedium,
                        shape = RoundedCornerShape(6.dp),
                    )
                    IconButton(
                        enabled = !sending && draft.isNotBlank(),
                        onClick = {
                            val text = draft.trim()
                            if (text.isNotEmpty()) {
                                val blockerIds = draftIds.orEmpty()
                                draft = ""
                                draftIds = null
                                onSend(text, blockerIds)
                            }
                        },
                    ) {
                        Icon(
                            Icons.AutoMirrored.Filled.Send,
                            contentDescription = "Send to orchestrator",
                            tint = if (draft.isNotBlank() && !sending) Tui.peach else Tui.comment,
                        )
                    }
                }
            } else {
                Text(
                    "Enable [phone] write on your computer to steer sessions from here.",
                    style = MaterialTheme.typography.bodySmall,
                    color = Tui.comment,
                    modifier = Modifier.padding(top = 4.dp),
                )
            }
        }
    }
}

@Composable
private fun SectionBandHeading(label: String, suffix: String, color: Color, topPad: Int = 2) {
    Row(
        Modifier.padding(top = topPad.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            label,
            style = MaterialTheme.typography.labelLarge,
            color = color,
            fontWeight = FontWeight.Bold,
        )
        Text(suffix, style = MaterialTheme.typography.labelMedium, color = Tui.comment)
    }
}

@Composable
private fun StatusDot(color: Color) {
    Box(Modifier.size(8.dp).background(color, CircleShape))
}
