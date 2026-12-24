package com.cjber.kiln

import org.junit.Assert.*
import org.junit.Test

class ProtocolTest {
    @Test
    fun rejectsUntrustedHandoffs() {
        assertEquals(
            "https://claude.ai/code/cse_example",
            safeLink(Agent.CLAUDE, "https://claude.ai/code/cse_example"),
        )
        assertEquals(
            "https://chatgpt.com/codex",
            safeLink(Agent.CODEX, "https://chatgpt.com/codex"),
        )
        for (url in
            listOf(
                "http://chatgpt.com/codex",
                "https://chatgpt.com.evil/codex",
                "https://user@chatgpt.com/codex",
                "https://chatgpt.com:444/codex",
                "https://chatgpt.com/codex?token=x",
                "https://chatgpt.com/codex#x",
                "https://chatgpt.com/codex/tasks/../settings",
            )) assertNull(safeLink(Agent.CODEX, url))
        assertNull(safeLink(Agent.PI, "https://chatgpt.com/codex"))
        assertNull(safeLink(Agent.MUSE, "https://chatgpt.com/codex"))
        assertNull(safeLink(Agent.AUTO, "https://claude.ai/code/cse_example"))
    }

    @Test
    fun opencodeLinksOnlyReachThePairedMachine() {
        val origin = "https://machine.example.ts.net"
        val path = "/opencode/" + "a".repeat(32)
        assertEquals("$origin$path", safeLink(Agent.OPENCODE, path, origin))
        assertEquals("$origin$path", safeLink(Agent.OPENCODE, path, "$origin/"))
        assertNull(safeLink(Agent.OPENCODE, path))
        assertNull(safeLink(Agent.OPENCODE, path, "http://machine.example.ts.net"))
        for (value in
            listOf(
                "https://evil.example$path",
                "//evil.example$path",
                "$path?x=1",
                "/opencode/" + "a".repeat(31),
                "/opencode/../" + "a".repeat(29),
            )) assertNull(safeLink(Agent.OPENCODE, value, origin))
    }

    @Test
    fun finishedBackgroundJobsShowHowTheyEndedAndLeaveTheLiveList() {
        fun row(extra: String) =
            parseSnapshot(
                    """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":"","sessions":[
                    {"id":"claude:bg","agent":"claude","title":"t","cwd":"/w","where":"background",
                    "startedAt":1,"handoff":{"reason":"Attach in kiln"}$extra}]}"""
                )
                .rows
                .single()
        val done = row(""","lifecycle":"completed"""")
        assertEquals(Activity.COMPLETED, done.activity)
        assertEquals("Completed", activityName(done.activity))
        assertEquals(Activity.STOPPED, row(""","lifecycle":"stopped"""").activity)
        assertEquals(Activity.IDLE, row(""","lifecycle":"other","activity":"idle"""").activity)
        val day = 86_400_000L
        assertFalse(isCurrentSession(done, 2 * day))
        assertTrue(isCurrentSession(done.copy(active = 2 * day - 1000), 2 * day))
        assertTrue(isCurrentSession(done.copy(activity = Activity.IDLE), 2 * day))
    }

    @Test
    fun pullRequestsKeepOnlyGithubLinksAndTheirChecks() {
        fun row(extra: String) =
            parseSnapshot(
                    """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":"","sessions":[
                    {"id":"claude:a","agent":"claude","title":"t","cwd":"/w","where":"kiln",
                    "startedAt":1,"handoff":{}$extra}]}"""
                )
                .rows
                .single()
        val failing =
            row(
                ""","stage":"failing","pr":{"number":212,"url":"https://github.com/o/r/pull/212",
                "state":"OPEN","draft":false,"queued":true,"checks":{"passed":9,"failed":2,"running":0}}"""
            )
        assertEquals(Stage.FAILING, failing.stage)
        assertEquals(
            PullInfo(212, "https://github.com/o/r/pull/212", false, true, 9, 2, 0),
            failing.pr,
        )
        assertNull(
            row(""","stage":"green","pr":{"number":1,"url":"https://evil.example/o/r/pull/1"}""").pr
        )
        val several =
            row(
                ""","pr":{"number":3,"url":"https://github.com/o/a/pull/3","state":"OPEN"},
                "prs":[{"number":3,"url":"https://github.com/o/a/pull/3","state":"OPEN"},
                {"number":4,"url":"https://evil.example/o/b/pull/4"},
                {"number":5,"url":"https://github.com/o/b/pull/5","state":"MERGED"}]"""
            )
        assertEquals(listOf(3, 5), several.pulls.map { it.number })
        assertEquals(listOf("a", "b"), several.pulls.map { it.repository })
        assertEquals(Stage.DONE, several.pulls[1].stage)
        // A machine that sends only `pr` still shows it.
        assertEquals(listOf(212), failing.pulls.map { it.number })
        assertNull(row(""","stage":"later"""").stage)
        assertNull(row("").stage)
    }

    @Test
    fun newerServerValuesAreToleratedAndUnknownAgentsAreLeftOut() {
        fun snapshot(agent: String) =
            parseSnapshot(
                """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":"","sessions":[
                {"id":"x:1","agent":"$agent","title":"t","cwd":"/w","where":"orbit",
                "activity":"dreaming","startedAt":1,"handoff":{"reason":"r"}}]}"""
            )
        val row = snapshot("claude").rows.single()
        assertEquals(Place.OTHER, row.where)
        assertEquals(Activity.UNKNOWN, row.activity)
        assertTrue(isCurrentSession(row, 2 * 86_400_000L))
        assertTrue(snapshot("gemini").rows.isEmpty())
    }

    @Test
    fun parsesMuseSnapshotRows() {
        val row =
            parseSnapshot(
                    """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":"","sessions":[
                    {"id":"muse:1","agent":"muse","title":"t","cwd":"/w","where":"kiln",
                    "startedAt":1,"handoff":{"reason":"r"}}]}"""
                )
                .rows
                .single()
        assertEquals(Agent.MUSE, row.agent)
        assertNull(row.account)
    }

    @Test
    fun nebulaRunsJoinTheSessionsAndOpenTheirThread() {
        fun runs(url: String) =
            parseSnapshot(
                    """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":"","sessions":[],
                    "runs":[{"id":"claude:run_1","agent":"claude","title":"Fix the build","cwd":"",
                    "where":"cloud","activity":"working","computer":"jenny-pc","group":"#ops",
                    "doing":"Builder · Running tests","startedAt":1,
                    "handoff":{"url":"$url","label":"Open in Nebula","exact":true}},
                    {"id":"nebula:run_2","agent":"nebula","title":"Weekly digest","cwd":"",
                    "where":"cloud","activity":"waiting","computer":"cloud","group":"#ops",
                    "doing":"Nebula","startedAt":2,"handoff":{"reason":"r"}}]}"""
                )
                .rows
        val thread = "https://app.nebula.gg/workspace/wsp_1/channel/ops/thr_1?message=evt_1"
        val rows = runs(thread)
        assertEquals(listOf(Agent.CLAUDE, Agent.NEBULA), rows.map { it.agent })
        assertEquals(NebulaRun("#ops", "Builder · Running tests"), rows[0].nebula)
        assertEquals(thread, rows[0].url)
        assertNull(runs("https://app.nebula.gg.example.com/workspace").first().url)
        assertNull(runs("https://claude.ai/code/session_1").first().url)
        val items =
            sessionItems(
                rows,
                SessionOrder.PROJECT,
                "",
                emptySet(),
                SessionScope.LIVE,
                3,
                null,
                null,
                emptySet(),
            )
        assertEquals(1, items.filterIsInstance<SessionItem.Header>().size)
        assertTrue(showsComputerColumn(rows))
    }

    @Test
    fun rowsNameTheirAccount() {
        val row =
            parseSnapshot(
                    """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":"","sessions":[
                    {"id":"claude:1","agent":"claude","title":"t","cwd":"/w","where":"kiln",
                    "account":"work","startedAt":1,"handoff":{"reason":"r"}}]}"""
                )
                .rows
                .single()
        assertEquals("work", row.account)
    }

    @Test
    fun rowsCarryWhenAnOfflineComputerLastAnswered() {
        fun row(extra: String) =
            parseSnapshot(
                    """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":"","sessions":[
                    {"id":"claude:1","agent":"claude","title":"t","cwd":"/w","where":"background",
                    "startedAt":1,"lifecycle":"stopped","handoff":{"reason":"r"}$extra}]}"""
                )
                .rows
                .single()
        val offline = row(""","offlineSince":1700000000000""")
        assertEquals(1_700_000_000_000L, offline.offlineSince)
        assertEquals("offline", sessionStatus(offline).label)
        assertEquals(activityColor(Activity.UNKNOWN), sessionStatus(offline).color)
        val online = row("")
        assertNull(online.offlineSince)
        assertEquals("stopped", sessionStatus(online).label)
    }

    @Test
    fun startOptionsTreatMissingComputersAsEmpty() {
        val options = parseStartOptions("""{"directories":[],"agents":["auto"]}""")
        assertEquals(emptyList<String>(), options.computers)
    }

    @Test
    fun rowsNameTheirComputerWhenTheServerSendsIt() {
        fun row(extra: String) =
            parseSnapshot(
                    """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":"","sessions":[
                    {"id":"claude:1","agent":"claude","title":"t","cwd":"/w","where":"kiln",
                    "startedAt":1,"handoff":{"reason":"r"}$extra}]}"""
                )
                .rows
                .single()
        assertEquals("work", row(", \"computer\": \"work\"").computer)
        assertNull(row("").computer)
        assertNull(row(", \"computer\": \"\"").computer)
    }

    @Test
    fun freshnessUsesThePhoneClockWhenTheMachineLoadsAgain() {
        val first = Snapshot("i", 1, updated = 9_000_000, problem = "", rows = emptyList())
        assertEquals(500L, receivedAt(null, first, 0, 500))
        assertEquals(500L, receivedAt(first, first.copy(sequence = 2), 500, 800))
        assertEquals(
            900L,
            receivedAt(first, first.copy(sequence = 3, updated = 9_000_100), 500, 900),
        )
    }

    @Test
    fun remoteThreadLinksRequireAnExactHostAndThread() {
        val route = "https://chatgpt.com/codex/remote/thread/00000000-0000-0000-0000-000000000001"
        val url = "$route?hostId=slingshot%3Aenv_example%3A8765"
        assertEquals(url, safeLink(Agent.CODEX, url))
        for (invalid in
            listOf(
                route,
                "$route?hostId=env_example",
                "$url&token=private",
                "$url&hostId=other",
                "$url#other",
                "$route?hostId=slingshot%3Aenv_example%3A8888",
                "https://claude.ai/code/cse_example?hostId=slingshot%3Aenv_example%3A8765",
            )) assertNull(
            safeLink(if (invalid.contains("claude.ai")) Agent.CLAUDE else Agent.CODEX, invalid)
        )
    }

    @Test
    fun acceptsOnlyHttpsPairingOrigins() {
        assertEquals("https://machine.example:8443", httpsOrigin("https://machine.example:8443/"))
        for (url in
            listOf(
                "http://localhost",
                "https://user@machine.example",
                "https://machine.example/path",
                "https://machine.example?token=x",
            )) {
            try {
                httpsOrigin(url)
                fail("accepted $url")
            } catch (_: IllegalArgumentException) {}
        }
        val code = "a".repeat(43)
        assertEquals(
            "https://machine.example" to code,
            invitation("kiln://pair?server=https%3A%2F%2Fmachine.example&code=$code"),
        )
    }

    @Test
    fun invalidInvitationsReportOnTheirField() {
        val message = "Paste a valid kiln invitation with an HTTPS server URL"
        assertEquals(message, invitationError("not-a-link"))
        assertEquals(message, invitationError("kiln://pair?server=http%3A%2F%2Fmachine&code=x"))
        assertEquals(
            "",
            invitationError(
                "kiln://pair?server=https%3A%2F%2Fmachine.example&code=${"a".repeat(43)}"
            ),
        )
    }
}
