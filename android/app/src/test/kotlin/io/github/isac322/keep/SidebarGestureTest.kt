package io.github.isac322.keep

import io.github.isac322.keep.ui.sidebar.*
import org.junit.Assert.*
import org.junit.Test

class SidebarGestureTest {
    // Guards: I8
    @Test
    fun swipeNeedsAtLeastTwelveDpAndMustStayInThirtyDegreeCone() {
        val open = SidebarSwipe(opens = true, closes = false, density = 2f, touchSlop = 16f)
        assertEquals(SwipePhase.Pending, open.move(23f, 0f))
        assertEquals(SwipePhase.Pending, open.move(24f, 14f))
        assertEquals(SwipePhase.Locked, open.move(25f, 14f))
        assertEquals(SwipePhase.Locked, open.move(10f, 72f))

        val diagonal = SidebarSwipe(opens = true, closes = false, density = 2f, touchSlop = 16f)
        assertEquals(SwipePhase.Abandoned, diagonal.move(50f, 31f))
    }

    // Guards: I8
    @Test
    fun largerPlatformSlopWinsAndVerticalOrBlockedMovesYield() {
        fun closing() = SidebarSwipe(opens = false, closes = true, density = 1f, touchSlop = 20f)
        val swipe = closing()
        assertEquals(SwipePhase.Pending, swipe.move(-19f, 0f))
        assertEquals(SwipePhase.Locked, swipe.move(-20f, 0f))
        assertEquals(SwipePhase.Abandoned, closing().move(25f, 0f))
        assertEquals(SwipePhase.Abandoned, closing().move(-7f, 20f))
        assertEquals(SwipePhase.Abandoned, closing().move(-25f, 0f, blocked = true))
    }

    @Test
    fun settleUsesVelocityBeforeNearestAnchor() {
        assertFalse(settleSidebar(0.49f, 399f))
        assertTrue(settleSidebar(0.49f, 400f))
        assertTrue(settleSidebar(0.50f, -399f))
        assertFalse(settleSidebar(0.90f, -400f))
    }

    @Test
    fun revealClampsAndEasesAtBothEnds() {
        assertEquals(0f, smoothstep(.22f, .55f, .1f), .0001f)
        assertEquals(.15625f, smoothstep(.3f, .8f, .425f), .0001f)
        assertEquals(.5f, smoothstep(.50f, .85f, .675f), .0001f)
        assertEquals(.84375f, smoothstep(.3f, .8f, .675f), .0001f)
        assertEquals(1f, smoothstep(.22f, .55f, .7f), .0001f)
    }

    // Guards: I7
    @Test
    fun widthClampsForFoldAndSmallCoverAndOnlyResistsBeyondOpen() {
        assertEquals(240f, clampSidebarWidth(0f), .0001f)
        assertEquals(301f, clampSidebarWidth(301f), .0001f)
        assertEquals(360f, clampSidebarWidth(600f), .0001f)
        assertEquals(280f, clampSidebarWidth(340f, 280f), .0001f)
        assertEquals(220f, clampSidebarWidth(300f, 220f), .0001f)
        assertEquals(210f, sidebarDragWidth(210f, 244f), .0001f)
        assertEquals(247f, sidebarDragWidth(264f, 244f), .0001f)
    }
}
