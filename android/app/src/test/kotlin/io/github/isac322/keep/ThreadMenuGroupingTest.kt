package io.github.isac322.keep

import io.github.isac322.keep.ui.forEachThreadSheetGroup
import io.github.isac322.keep.ui.splitThreadScreenActions
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
}
