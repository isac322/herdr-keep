package io.github.isac322.keep

import io.github.isac322.keep.ui.sidebar.ResizePhase
import io.github.isac322.keep.ui.sidebar.SidebarResize
import io.github.isac322.keep.ui.sidebar.SidebarWidth
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SidebarResizeTest {
    @Test fun wideBoundsPreserveBothPanes() {
        assertEquals(240..339, SidebarWidth.bounds(700f))
        assertEquals(240..400, SidebarWidth.bounds(800f))
        assertEquals(240..450, SidebarWidth.bounds(900f))
        assertEquals(240..480, SidebarWidth.bounds(1200f))
        assertEquals(339, SidebarWidth.default(700f))
        assertEquals(340, SidebarWidth.default(800f))
        assertEquals(340, SidebarWidth.default(899.9f))
        assertEquals(400, SidebarWidth.default(900f))
    }

    @Test fun holdWaitsForTheDeadlineAndAnchorsAtTheLastInSlopPosition() {
        val resize = holding()
        resize.move(8f, 0f)
        assertFalse(resize.holdElapsed(499L))
        assertTrue(resize.holdElapsed(500L))
        assertFalse(resize.holdElapsed(501L))
        resize.move(18f, 100f)
        assertEquals(310, resize.widthDp)
    }

    @Test fun movementOutsideSlopAndATapNeverStartResize() {
        val scroll = holding()
        scroll.move(6f, 6f)
        assertEquals(ResizePhase.Finished, scroll.phase)
        assertFalse(scroll.holdElapsed(500L))
        assertNull(scroll.release(100f))
        val tap = holding()
        assertNull(tap.release(0f))
        assertFalse(tap.holdElapsed(500L))
    }

    @Test fun detentsEnterAtEightDpAndReleaseOutsideFourteenDp() {
        val resize = preview()
        resize.move(31f, 0f)
        assertEquals(331, resize.widthDp)
        resize.move(32f, 0f)
        assertEquals(340, resize.widthDp)
        resize.move(54f, 0f)
        assertEquals(340, resize.widthDp)
        resize.move(55f, 0f)
        assertEquals(355, resize.widthDp)
    }

    @Test fun dragIsClampedAndReleaseCommitsOnlyTheFinalWidthOnce() {
        val resize = preview()
        resize.move(-200f, 0f)
        assertEquals(240, resize.widthDp)
        resize.move(200f, 0f)
        assertEquals(400, resize.widthDp)
        assertEquals(370, resize.release(70f))
        assertNull(resize.release(80f))
        resize.move(80f, 0f)
        assertNull(resize.release(80f))
    }

    @Test fun holdingStillNearADetentOrReturningToTheGrabNeverChangesWidth() {
        assertNull(preview(334).release(0f))
        val resize = preview()
        resize.move(40f, 0f)
        assertEquals(340, resize.widthDp)
        assertNull(resize.release(0f))
    }

    @Test fun cancellationFromASecondPointerOrSystemCancelDiscardsThePreview() {
        val holding = holding()
        holding.cancel()
        assertFalse(holding.holdElapsed(500L))
        val resize = preview()
        resize.move(70f, 0f)
        resize.cancel()
        assertEquals(ResizePhase.Finished, resize.phase)
        assertNull(resize.release(70f))
    }

    private fun holding(initialDp: Int = 300) = SidebarResize(800f, initialDp, 0f, 0f, 8f, 500L)
    private fun preview(initialDp: Int = 300) = holding(initialDp).apply { holdElapsed(500L) }
}
