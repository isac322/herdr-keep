package io.github.isac322.keep

import io.github.isac322.keep.data.parseSession
import io.github.isac322.keep.ui.ThreadAction
import io.github.isac322.keep.ui.forEachThreadSheetGroup
import io.github.isac322.keep.ui.splitThreadScreenActions
import io.github.isac322.keep.ui.threadAwaitAction
import io.github.isac322.keep.ui.threadListActions
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreadMenuGroupingTest {
    // Guards: L4
    @Test
    fun emptyGroupsAddNoDividers() {
        fun dividerIndices(vararg sizes: Int) = buildList {
            forEachThreadSheetGroup(sizes.size, { sizes[it] }) { _, firstIndex ->
                if (firstIndex > 0) add(firstIndex)
            }
        }

        assertEquals(emptyList<Int>(), dividerIndices(0, 0, 0))
        assertEquals(emptyList<Int>(), dividerIndices(0, 1, 0))
        assertEquals(listOf(1), dividerIndices(1, 0, 0, 2, 0))
        assertEquals(listOf(1, 6, 8), dividerIndices(1, 5, 0, 2, 1))
    }

    @Test
    fun screenSectionSplitsOnlyWhenBothSectionsContributeToFourRows() {
        assertFalse(splitThreadScreenActions(sessionCount = 0, screenCount = 4))
        assertFalse(splitThreadScreenActions(sessionCount = 4, screenCount = 0))
        assertFalse(splitThreadScreenActions(sessionCount = 1, screenCount = 2))
        assertTrue(splitThreadScreenActions(sessionCount = 2, screenCount = 2))
        assertTrue(splitThreadScreenActions(sessionCount = 3, screenCount = 2))
    }

    @Test
    fun awaitingUsesTheSessionSectionWithoutChangingListActions() {
        val active = requireNotNull(parseSession(buildJsonObject {
            put("id", "t1")
            put("shelf", "active")
        }, "core", null, "conn", "Test host")).copy(working = false, ownActivity = "idle",
            workingLeftAt = null, unloaded = false, unread = true, childrenWorking = 1)

        assertEquals(listOf(ThreadAction.Pin, ThreadAction.Snooze, ThreadAction.Settle, ThreadAction.MarkRead, ThreadAction.Rename),
            threadListActions(active))
        assertEquals(ThreadAction.AwaitChildren, threadAwaitAction(active))
        assertEquals(ThreadAction.StopAwaiting, threadAwaitAction(active.copy(working = true, awaitingChildrenSince = 1L)))
        assertNull(threadAwaitAction(active.copy(unloaded = true)))
        assertNull(threadAwaitAction(active.copy(childrenAttention = 1)))
    }
}
