package io.github.isac322.keep

import io.github.isac322.keep.data.Attention
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.ui.groupSessions
import io.github.isac322.keep.ui.snoozePresets
import java.time.LocalDateTime
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionGroupingTest {
    private fun s(
        id: String,
        shelf: Shelf = Shelf.Active,
        attention: Attention = Attention.None,
        working: Boolean = false,
        unread: Boolean = false,
        last: Long = 0,
    ) = Session(
        key = "c/$id", tabId = id, spaceId = null, coreId = "c", peerAlias = null, connId = "m", machineName = "mac",
        title = id, agent = "claude", cwd = null, branch = null, shelf = shelf, unloaded = false, working = working,
        activity = if (working) "working" else "idle", attention = attention, unread = unread, lastTurn = 0, seenTurn = 0,
        updatedAt = last, lastActivityAt = last, snoozedUntil = null, pinnedAt = null, children = emptyList(),
        childrenWorking = 0, childrenAttention = 0, settleNeedsConfirm = false, raw = JsonObject(emptyMap()),
    )

    @Test
    fun needsYouComesFirstByUrgencyThenRecency() {
        val g = groupSessions(
            listOf(
                s("idle", last = 9),
                s("plan", attention = Attention.PlanReady, last = 8),
                s("approve", attention = Attention.Approval, last = 1),
                s("input", attention = Attention.Input, last = 5),
            ),
            "",
        )
        assertEquals("needs", g[0].id)
        assertEquals(listOf("approve", "input", "plan"), g[0].items.map { it.title })
    }

    @Test
    fun settledThreadsNeverCountAsNeedingYou() {
        val g = groupSessions(listOf(s("old", shelf = Shelf.Settled, attention = Attention.Failed)), "")
        assertEquals(listOf("settled"), g.map { it.id })
    }

    @Test
    fun archivedAreHiddenAndSearchFilters() {
        val g = groupSessions(listOf(s("gone", shelf = Shelf.Archived), s("alpha"), s("beta")), "alp")
        assertEquals(listOf("alpha"), g.flatMap { it.items }.map { it.title })
    }

    @Test
    fun unreadActiveSortsAboveRead() {
        val g = groupSessions(listOf(s("read", last = 10), s("unread", unread = true, last = 1)), "")
        assertEquals(listOf("unread", "read"), g.single().items.map { it.title })
    }

    @Test
    fun snoozePresetsAreFutureAndSkipPastEvening() {
        val late = LocalDateTime.of(2026, 12, 15, 19, 0)
        val p = snoozePresets(late)
        assertTrue(p.none { it.label == "Today 18:00" })
        val morning = LocalDateTime.of(2026, 12, 15, 9, 0)
        assertTrue(snoozePresets(morning).any { it.label == "Today 18:00" })
        assertEquals(p.sortedBy { it.untilMs }, p)
    }
}
