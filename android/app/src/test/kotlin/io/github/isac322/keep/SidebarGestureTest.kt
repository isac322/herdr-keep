package io.github.isac322.keep

import io.github.isac322.keep.ui.sidebar.*
import org.junit.Assert.*
import org.junit.Test

class SidebarGestureTest {
    @Test
    fun openingRequiresRightSwipeAxisLockAndFullTravel() {
        val swipe = ThreadListSwipe(opening = true, density = 2f, touchSlop = 16f)
        assertEquals(SwipePhase.Pending, swipe.move(22f, 14f, false))
        assertEquals(SwipePhase.Locked, swipe.move(26f, 14f, false))
        assertFalse(swipe.commit(95f, 0f))
        assertFalse(swipe.commit(96f, 82f))
        assertTrue(swipe.commit(96f, 78f))
    }

    @Test
    fun closingAbandonsVerticalAndChildConsumedGestures() {
        assertEquals(SwipePhase.Abandoned, ThreadListSwipe(false, 1f, 8f).move(-8f, 14f, false))
        assertEquals(SwipePhase.Abandoned, ThreadListSwipe(false, 1f, 8f).move(-24f, 0f, true))
        val swipe = ThreadListSwipe(false, 1f, 8f)
        assertEquals(SwipePhase.Locked, swipe.move(-20f, 0f, false))
        assertTrue(swipe.commit(-48f, 0f))
    }

    @Test
    fun pressShowsPopoverThenActionsWithoutOpeningTwice() {
        val tap = RailPressGesture()
        assertEquals(RailPress.Waiting, tap.update(79, inside = true, released = false))
        assertEquals(RailPress.Open, tap.update(79, inside = true, released = true))
        val peek = RailPressGesture()
        assertEquals(RailPress.Popover, peek.update(80, inside = true, released = false))
        assertEquals(RailPress.Open, peek.update(419, inside = true, released = true))
        val hold = RailPressGesture()
        assertEquals(RailPress.Actions, hold.update(420, inside = true, released = false))
        assertEquals(RailPress.Actions, hold.update(421, inside = true, released = true))
        val drag = RailPressGesture()
        assertEquals(RailPress.Popover, drag.update(80, inside = true, released = false))
        assertEquals(RailPress.Cancelled, drag.update(100, inside = false, released = false))
        assertEquals(RailPress.Cancelled, drag.update(200, inside = true, released = true))
    }

    @Test
    fun overlayCanResizeOnlyBetween240And280Dp() {
        assertEquals(240f, overlayWidth(0f))
        assertEquals(253.5f, overlayWidth(253.5f))
        assertEquals(280f, overlayWidth(600f))
    }
}
