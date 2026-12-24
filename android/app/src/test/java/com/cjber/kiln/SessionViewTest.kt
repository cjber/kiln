package com.cjber.kiln

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SessionViewTest {
    private val abilities = """"abilities":{"read":true,"stop":true}"""

    @Test
    fun resultsAttachToTheirCallAcrossPages() {
        val first =
            parseView(
                """{$abilities,"reset":true,"cursor":"1:10","items":[
                {"id":"u1","kind":"you","text":"run it"},
                {"id":"t1","kind":"tool","tool":"Bash","text":"Run tests"}]}"""
            )
        assertEquals(listOf(ItemKind.YOU, ItemKind.TOOL), first.lines.map { it.kind })
        assertNull(first.abilities.reply)
        assertNull(first.abilities.inbox)
        val next =
            parseView(
                """{$abilities,"reset":false,"cursor":"1:20","items":[
                {"id":"r1","kind":"result","of":"t1","text":"1 failed","error":true},
                {"id":"a1","kind":"agent","text":"One test fails"}]}""",
                first.lines,
            )
        assertEquals("1:20", next.cursor)
        assertEquals(3, next.lines.size)
        assertEquals("1 failed", next.lines[1].result)
        assertEquals(true, next.lines[1].error)
    }

    @Test
    fun aResetReplacesWhatWasHeld() {
        val held = listOf(Line("old", ItemKind.AGENT, "stale"))
        val page =
            parseView(
                """{"abilities":{"read":true,"reply":"kiln can only type into Claude sessions it started","stop":false},
                "reset":true,"cursor":"2:5","items":[{"id":"u1","kind":"you","text":"hi"}]}""",
                held,
            )
        assertEquals(listOf("hi"), page.lines.map { it.text })
        assertEquals("kiln can only type into Claude sessions it started", page.abilities.reply)
    }

    @Test
    fun queuedMessagesFollowTheConversationAndLeaveWhenDelivered() {
        val first =
            parseView(
                """{$abilities,"reset":true,"cursor":"1:10","items":[],"queued":[
                {"id":"m1","from":"phone:test","text":"wait for me","at":1234}],
                "waiting":"Claude is working"}"""
            )
        assertEquals(listOf("wait for me"), first.lines.map { it.text })
        assertEquals(true, first.lines.single().queued)
        assertEquals(1234, first.lines.single().at)
        assertEquals("Claude is working", first.waiting)

        val delivered =
            parseView(
                """{$abilities,"reset":false,"cursor":"1:20","items":[
                {"id":"u1","kind":"you","text":"wait for me","at":2000}],"queued":[]}""",
                first.lines,
            )
        assertEquals(listOf("wait for me"), delivered.lines.map { it.text })
        assertEquals(false, delivered.lines.single().queued)
        assertNull(delivered.waiting)
    }

    @Test
    fun failedMessagesShowTheirTaggedTextAndLeaveOnTheNextPage() {
        val first =
            parseView(
                """{$abilities,"reset":true,"cursor":"1:10","items":[],"queued":[
                {"id":"m1","from":"phone:test","text":"first\n\n(Not confirmed: link lost)","failed":true,
                 "tagged":"first\n\n(link lost)","at":1234},
                {"id":"m2","from":"phone:test","text":"wait for me","at":1235}],
                "waiting":"Claude is working"}"""
            )
        assertEquals(listOf("first\n\n(link lost)", "wait for me"), first.lines.map { it.text })
        assertEquals(listOf(true, false), first.lines.map { it.failed })
        assertEquals(listOf(false, true), first.lines.map { it.queued })
        assertEquals("Claude is working", first.waiting)

        val next =
            parseView(
                """{$abilities,"reset":false,"cursor":"1:20","items":[],"queued":[]}""",
                first.lines,
            )
        assertEquals(emptyList<Line>(), next.lines)
        assertNull(next.waiting)
    }

    @Test
    fun inboxReasonDoesNotRefuseTheReplyBox() {
        val page =
            parseView(
                """{"abilities":{"read":false,"inbox":"it waits in the mailbox","stop":false},
                "reset":true,"cursor":"","items":[],"queued":[]}"""
            )
        assertNull(page.abilities.reply)
        assertEquals("it waits in the mailbox", page.abilities.inbox)
    }

    @Test
    fun aWaitingMenuParsesWithItsTypedOption() {
        val page =
            parseView(
                """{$abilities,"reset":true,"cursor":"","items":[],"prompt":{"key":"k1",
                "question":"Would you like to proceed?","context":["Here is Claude's plan:"],"cursor":1,
                "options":[{"number":1,"label":"Yes","detail":""},
                {"number":3,"label":"Tell Claude what to change","detail":"","typed":"inline"}]}}"""
            )
        val menu = page.menu!!
        assertEquals("k1", menu.key)
        assertEquals(listOf(false, true), menu.options.map { it.typed })
        assertNull(
            parseView("""{$abilities,"reset":true,"cursor":"","items":[],"prompt":null}""").menu
        )
    }

    @Test
    fun attachedFilesFollowTheMessage() {
        assertEquals("hi", withAttachments("hi", emptyList()))
        assertEquals(
            "see\n\nAttached files:\n/a.png\n/b.txt",
            withAttachments("see ", listOf("/a.png", "/b.txt")),
        )
        assertEquals("Attached files:\n/a.png", withAttachments("", listOf("/a.png")))
    }

    @Test
    fun anOversizedFileIsNeverReadWhole() {
        assertEquals(3, readAtMost(java.io.ByteArrayInputStream(ByteArray(3)), 3).size)
        assertEquals(4, readAtMost(java.io.ByteArrayInputStream(ByteArray(1_000)), 3).size)
    }

    @Test
    fun editsListEachPromptWithItsFiles() {
        val turns =
            parseEdits(
                """{"turns":[{"turn":1,"prompt":"fix it","at":5,"added":3,"removed":1,"files":[
                {"file":"/r/a.ts","added":2,"removed":1,"created":false,"deleted":false,"edits":2},
                {"file":"/r/b.ts","added":1,"removed":0,"created":false,"deleted":false,"rewritten":true,"edits":1}]}]}"""
            )
        assertEquals(1, turns.size)
        assertEquals("fix it", turns[0].prompt)
        assertEquals(listOf("/r/a.ts", "/r/b.ts"), turns[0].files.map { it.file })
        assertEquals(true, turns[0].files[1].rewritten)
    }

    @Test
    fun filesAttachToTheirLineAndAResultAddsToItsCall() {
        val page =
            parseView(
                """{$abilities,"reset":true,"cursor":"1:1","items":[
                {"id":"a1","kind":"agent","text":"look",
                 "files":[{"ref":"https://x.dev/a.png","name":"a.png","image":true,"via":"web"}]},
                {"id":"t1","kind":"tool","tool":"Bash","text":"shoot",
                 "files":[{"ref":"/s/1.png","name":"1.png","image":true,"via":"host"}]},
                {"id":"r1","kind":"result","of":"t1","text":"ok",
                 "files":[{"ref":"/s/1.png","name":"1.png","image":true,"via":"host"},
                  {"ref":"/s/clip.mp4","name":"clip.mp4","image":false,"via":"host"}]}]}"""
            )
        assertEquals(
            listOf(SharedFile("https://x.dev/a.png", "a.png", true, "web")),
            page.lines[0].files,
        )
        assertEquals(
            listOf(
                SharedFile("/s/1.png", "1.png", true, "host"),
                SharedFile("/s/clip.mp4", "clip.mp4", false, "host"),
            ),
            page.lines[1].files,
        )
    }
}
