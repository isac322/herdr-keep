package io.github.isac322.keep

import androidx.compose.ui.unit.dp
import io.github.isac322.keep.ui.keybar.CoverRailFit
import io.github.isac322.keep.ui.keybar.GridSwipe
import io.github.isac322.keep.ui.keybar.PillKey
import io.github.isac322.keep.ui.keybar.coverRailFit
import io.github.isac322.keep.ui.keybar.gridSwipe
import io.github.isac322.keep.ui.keybar.pillLayout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyBarVariantTest {
    @Test
    fun alternateRemainsArmedOnLongUpwardDrag() {
        // Reproduced on a 2x screen, starting at the center of Esc's 40 dp row.
        assertEquals(GridSwipe.Alternate, escSwipe(dx = 0f, dy = -54f))
        assertEquals(GridSwipe.Alternate, escSwipe(dx = 0f, dy = -143f))
    }

    @Test
    fun gridSwipeCanCancelOrOpenTextWithoutSendingAlternate() {
        assertEquals(GridSwipe.None, escSwipe(dx = 0f, dy = -20f))
        assertEquals(GridSwipe.None, escSwipe(dx = 58f, dy = -143f))
        assertEquals(GridSwipe.None, escSwipe(dx = 0f, dy = -143f, hasAlternate = false))
        assertEquals(GridSwipe.TextPage, escSwipe(dx = -90f, dy = -20f))
    }

    @Test
    fun compactApprovalPillsKeepPadOverflowAndTerminalInputReachable() {
        val layout = pillLayout(availableSlots = 7, approval = true, wide = false)
        assertTrue(layout.pasteInOverflow)
        assertEquals(listOf(PillKey.Pad, PillKey.More, PillKey.Keyboard), layout.pinned)
        assertEquals(listOf(PillKey.Ctrl, PillKey.ShiftTab, PillKey.Escape, PillKey.Enter, PillKey.Interrupt), layout.scrollable)
    }

    @Test
    fun widePillsKeepOriginalKeyOrderAndAddAtMostFourArrows() {
        val layout = pillLayout(availableSlots = 20, approval = false, wide = true)
        assertFalse(layout.pasteInOverflow)
        assertEquals(
            listOf(PillKey.Ctrl, PillKey.Escape, PillKey.Tab, PillKey.Pad, PillKey.Paste, PillKey.Left, PillKey.Up, PillKey.Down, PillKey.Right),
            layout.scrollable,
        )
        assertEquals(listOf(PillKey.More, PillKey.Keyboard), layout.pinned)
    }

    @Test
    fun railFallsBackBeforeAnyControlWouldClip() {
        assertEquals(CoverRailFit.Stacked, coverRailFit(width = 320.dp, height = 107.dp))
        assertEquals(CoverRailFit.Inline, coverRailFit(width = 311.dp, height = 106.dp))
        assertEquals(CoverRailFit.Compact, coverRailFit(width = 310.dp, height = 106.dp))
        assertEquals(CoverRailFit.Compact, coverRailFit(width = 157.dp, height = 107.dp))
    }

    private fun escSwipe(dx: Float, dy: Float, hasAlternate: Boolean = true): GridSwipe =
        gridSwipe(x = 40f + dx, y = 40f + dy, dx = dx, dy = dy, left = 0, right = 88, density = 2f, hasAlternate = hasAlternate)
}
