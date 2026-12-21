package com.cjber.kiln

import org.junit.Assert.assertEquals
import org.junit.Test

class OrchestratorTest {
    private val now = 1_800_000_000_000L

    private fun row(
        id: String,
        activity: Activity = Activity.WORKING,
        where: Place = Place.KILN,
        pr: PullInfo? = null,
        activeOffsetMs: Long = 60_000L,
    ) =
        Row(
            id = id,
            agent = Agent.AGY,
            title = "Task $id",
            cwd = "/home/demo/code/fastbrowse",
            branch = "main",
            activity = activity,
            where = where,
            started = now - 300_000L,
            active = now - activeOffsetMs,
            url = null,
            label = "",
            exact = true,
            pr = pr,
            prs = listOfNotNull(pr),
        )

    private fun pr(
        number: Int,
        state: String = "OPEN",
        draft: Boolean = false,
        queued: Boolean = false,
        failed: Int = 0,
        running: Int = 0,
    ) =
        PullInfo(
            number = number,
            url = "https://github.com/demo/fastbrowse/pull/$number",
            draft = draft,
            queued = queued,
            passed = 4,
            failed = failed,
            running = running,
            state = state,
        )

    @Test
    fun `classifies sessions into needsYou, active, and done without duplicates`() {
        val waiting = row("agy:wait", activity = Activity.WAITING)
        val failing = row("agy:fail", pr = pr(10, failed = 2))
        val greenIdle = row("agy:green", activity = Activity.IDLE, pr = pr(11))
        val readyPlain = row("agy:ready", activity = Activity.IDLE)
        val mergedCloseable =
            row("agy:merged", activity = Activity.IDLE, pr = pr(12, state = "MERGED"))
        val mergedKitty =
            row(
                "agy:kitty",
                activity = Activity.IDLE,
                where = Place.KITTY,
                pr = pr(13, state = "MERGED"),
            )
        val ciRunningIdle = row("agy:ci", activity = Activity.IDLE, pr = pr(14, running = 2))
        val working = row("agy:work", activity = Activity.WORKING)
        val orch = row("agy:orch", activity = Activity.IDLE)

        val status =
            classifyMobileSessions(
                listOf(
                    waiting,
                    failing,
                    greenIdle,
                    readyPlain,
                    mergedCloseable,
                    mergedKitty,
                    ciRunningIdle,
                    working,
                    orch,
                ),
                excludeId = "agy:orch",
                now = now,
            )

        assertEquals(
            listOf("agy:wait", "agy:fail", "agy:green", "agy:ready", "agy:merged"),
            status.needsYou.map { it.row.id },
        )
        assertEquals(listOf(1, 2, 3, 4, 5), status.needsYou.map { it.number })
        assertEquals("ready for input", status.needsYou[3].detail)
        assertEquals(listOf("agy:ci", "agy:work"), status.active.map { it.row.id })
        assertEquals(listOf("agy:kitty"), status.done.map { it.row.id })
    }

    @Test
    fun `parses orchestrator feed JSON cleanly`() {
        val feed =
            parseOrchestratorFeed(
                """{"state":"ready","identity":"agy:o1","agent":"agy","account":"default","busy":false,"queued":1,"write":true,"messages":[{"id":"m1","kind":"agent","text":"Ready."}]}"""
            )
        assertEquals("ready", feed.state)
        assertEquals(Agent.AGY, feed.agent)
        assertEquals(1, feed.queued)
        assertEquals(1, feed.messages.size)
        assertEquals("Ready.", feed.messages.first().text)
    }

    @Test
    fun `a newer draft does not hide another queued pull request`() {
        val session =
            row("codex:multi", activity = Activity.IDLE)
                .copy(prs = listOf(pr(11, draft = true), pr(10, queued = true)))
        assertEquals(0, classifyMobileSessions(listOf(session)).needsYou.size)
    }

    @Test
    fun `restoring a draft preserves numbering even if a session leaves`() {
        val current =
            classifyMobileSessions(listOf(row("codex:b", activity = Activity.IDLE))).needsYou
        val restored = draftRows(current, arrayListOf("codex:a", "codex:b"))
        assertEquals(2, restored.single().number)
    }
}
