package com.cjber.kiln

import org.junit.Assert.*
import org.junit.Test

class WriteTest {
    private fun snapshot(extra: String, row: String = "") =
        parseSnapshot(
            """{"version":1,"instance":"i","sequence":1,"updatedAt":1,"problem":""$extra,"sessions":[
            {"id":"claude:a","agent":"claude","title":"t","cwd":"/w","where":"kiln",
            "startedAt":1,"handoff":{"reason":"r"}$row}]}"""
        )

    @Test
    fun anOlderServerIsReadOnlyAndRowsCarryTheirTerminal() {
        assertFalse(snapshot("").write)
        assertTrue(snapshot(""","write":true""").write)
        assertNull(snapshot("").rows.single().terminal)
        assertEquals(
            "claude-1",
            snapshot("", ""","terminal":"claude-1"""").rows.single().terminal,
        )
    }

    @Test
    fun onlyRowsTheMachineMarksResumableOfferResume() {
        assertFalse(snapshot("").rows.single().resumable)
        assertTrue(snapshot("", ""","resumable":true""").rows.single().resumable)
    }

    @Test
    fun startOptionsKeepTheMachineOrderAndDropUnknownAgents() {
        val options =
            parseStartOptions(
                """{"directories":["/b","/a"],"agents":["auto","codex","gemini","pi","muse","agy"]}"""
            )
        assertEquals(listOf("/b", "/a"), options.directories)
        assertEquals(
            listOf(Agent.AUTO, Agent.CODEX, Agent.PI, Agent.MUSE, Agent.AGY),
            options.agents,
        )
        assertEquals(
            listOf("/home/me/kiln"),
            matchingDirectories(listOf("/home/me/kiln", "/home/me/notes"), "Me KI"),
        )
    }

    @Test
    fun startOptionsCarryComputersFromNewerMachinesAndNoneFromOlder() {
        val older = parseStartOptions("""{"directories":[],"agents":["claude"]}""")
        assertEquals(emptyList<String>(), older.computers)
        val newer =
            parseStartOptions(
                """{"directories":[],"agents":["claude"],"computers":["laptop","work-box"]}"""
            )
        assertEquals(listOf("laptop", "work-box"), newer.computers)
    }

    @Test
    fun startOptionsListAccountsAndDropWhatTheyCannotName() {
        val options =
            parseStartOptions(
                """{"directories":[],"agents":["claude"],"accounts":[
                {"agent":"claude","name":"home","state":"ok"},
                {"agent":"claude","name":"work","state":"spent","until":9},
                {"agent":"gemini","name":"x","state":"ok"},
                {"agent":"claude","state":"ok"}]}"""
            )
        assertEquals(
            listOf(
                AccountOption(Agent.CLAUDE, "home", "ok"),
                AccountOption(Agent.CLAUDE, "work", "spent"),
            ),
            options.accounts,
        )
        assertEquals("home", accountLabel(options.accounts[0]))
        assertEquals("work · at limit", accountLabel(options.accounts[1]))
    }

    @Test
    fun startedSessionsNameAKilnTerminal() {
        assertEquals("claude-abc-1", parseStarted("""{"terminal":"claude-abc-1"}"""))
        assertThrows(IllegalArgumentException::class.java) {
            parseStarted("""{"terminal":"../../x"}""")
        }
    }

    @Test
    fun theSendBoxUsesKilnMsgWording() {
        assertEquals("Delivered", parseSent("""{"delivered":true}"""))
        assertEquals(
            "Delivered. Read as another agent's.",
            parseSent("""{"delivered":true,"note":"Read as another agent's."}"""),
        )
        assertEquals(
            "Waiting: Claude is working",
            parseSent("""{"delivered":false,"reason":"Claude is working"}"""),
        )
        val row = snapshot("").rows.single()
        assertTrue(canMessage(row))
        assertFalse(canMessage(row.copy(where = Place.CLOUD)))
        assertFalse(canMessage(row.copy(activity = Activity.COMPLETED)))
    }
}
