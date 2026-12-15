package io.github.isac322.keep

import io.github.isac322.keep.ui.sidebar.SidebarHitRegions
import io.github.isac322.keep.ui.sidebar.SidebarMode
import io.github.isac322.keep.ui.sidebar.SidebarRect
import io.github.isac322.keep.ui.sidebar.SidebarRegion
import io.github.isac322.keep.ui.sidebar.SidebarStart
import io.github.isac322.keep.ui.sidebar.SidebarSwipe
import io.github.isac322.keep.ui.sidebar.SwipePhase
import io.github.isac322.keep.ui.sidebar.canResizeAt
import io.github.isac322.keep.ui.sidebar.classifyStart
import kotlin.math.sqrt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SidebarGestureTest {
    private fun regions() = SidebarHitRegions().apply {
        put("head", SidebarRegion.InboxHeader, SidebarRect(10f, 20f, 350f, 72f))
        put("input", SidebarRegion.InboxInput, SidebarRect(10f, 20f, 260f, 72f))
        put("inbox", SidebarRegion.InboxBody, SidebarRect(10f, 72f, 350f, 500f))
        put("resize", SidebarRegion.ResizeStrip, SidebarRect(338f, 20f, 362f, 560f))
        put("leading", SidebarRegion.SessionHeaderLeading, SidebarRect(28f, 20f, 76f, 68f))
        put("terminal", SidebarRegion.Terminal, SidebarRect(351f, 72f, 850f, 500f))
        put("tabs", SidebarRegion.SessionControls, SidebarRect(351f, 72f, 600f, 120f))
        put("inputBar", SidebarRegion.SessionControls, SidebarRect(351f, 500f, 850f, 560f))
    }

    @Test fun firstDownResolvesSwipeAtRegionBoundaries() {
        val hits = regions()
        fun start(x: Int, y: Int) = classifyStart(SidebarMode.WideOpen, hits, x.toFloat(), y.toFloat())
        assertEquals(SidebarStart.Ignore, start(259, 71))
        assertEquals(SidebarStart.Collapse, start(260, 71))
        assertEquals(SidebarStart.Collapse, start(259, 72))
        assertEquals(SidebarStart.Collapse, start(349, 499))
        assertEquals(SidebarStart.Ignore, start(350, 499))
        assertEquals(SidebarStart.Collapse, start(351, 499))
        assertEquals(SidebarStart.Ignore, start(351, 500))
        assertEquals(SidebarStart.Ignore, start(329, 500))
        assertEquals(SidebarStart.Ignore, start(9, 72))
    }

    @Test fun resizeStripLeavesShortSwipesToThePaneOnEitherSide() {
        val hits = regions()
        fun resizeAt(x: Float) = canResizeAt(SidebarMode.WideOpen, hits, x, 250f)
        assertFalse(resizeAt(337f))
        assertTrue(resizeAt(338f))
        assertTrue(resizeAt(350f))
        assertTrue(resizeAt(361f))
        assertFalse(resizeAt(362f))
        assertFalse(canResizeAt(SidebarMode.WideCollapsed, hits, 351f, 250f))
        for (x in listOf(349f, 351f)) {
            val origin = classifyStart(SidebarMode.WideOpen, hits, x, 250f)
            assertEquals(SidebarStart.Collapse, origin)
            assertEquals(SwipePhase.Locked, swipe(origin).advance(-24f, 0f))
        }
    }

    @Test fun terminalOverlayTabsAndInputDoNotStartASwipeOrResize() {
        val hits = regions()
        for (mode in SidebarMode.entries) {
            assertEquals(SidebarStart.Ignore, classifyStart(mode, hits, 355f, 100f))
            assertEquals(SidebarStart.Ignore, classifyStart(mode, hits, 355f, 510f))
        }
        assertFalse(canResizeAt(SidebarMode.WideOpen, hits, 355f, 100f))
        assertFalse(canResizeAt(SidebarMode.WideOpen, hits, 355f, 510f))
    }

    @Test fun registeredLeadingAreaStillExpandsOrGoesBack() {
        val hits = regions()
        for ((mode, action) in listOf(SidebarMode.WideCollapsed to SidebarStart.Expand, SidebarMode.FoldedSession to SidebarStart.Back)) {
            assertEquals(SidebarStart.Ignore, classifyStart(mode, hits, 27f, 20f))
            assertEquals(action, classifyStart(mode, hits, 28f, 20f))
            assertEquals(action, classifyStart(mode, hits, 75f, 67f))
            assertEquals(SidebarStart.Ignore, classifyStart(mode, hits, 76f, 67f))
            assertEquals(SidebarStart.Ignore, classifyStart(mode, hits, 75f, 68f))
        }
        assertEquals(SidebarStart.Ignore, classifyStart(SidebarMode.FoldedInbox, hits, 50f, 40f))
    }

    @Test fun locksAtSlopAndThirtyDegreesButNotOutsideTheCone() {
        assertEquals(SwipePhase.Pending, swipe().advance(11.99f, 0f))
        assertEquals(SwipePhase.Locked, swipe().advance(12f, 0f))
        assertEquals(SwipePhase.Pending, swipe(touchSlop = 16f).advance(15.99f, 0f))
        assertEquals(SwipePhase.Locked, swipe(touchSlop = 16f).advance(16f, 0f))
        val boundary = sqrt(3f) * 10f
        assertEquals(SwipePhase.Locked, swipe().advance(boundary, 10f))
        assertEquals(SwipePhase.Pending, swipe().advance(boundary - 0.01f, 10f))
    }

    @Test fun abandonsForChildScrollWrongWayVerticalOrUnresolvedTravel() {
        assertEquals(SwipePhase.Abandoned, swipe().advance(14f, 0f, childConsumed = true))
        assertEquals(SwipePhase.Abandoned, swipe().advance(-12f, 0f))
        assertEquals(SwipePhase.Abandoned, swipe().advance(12f, 12f))
        val unresolved = swipe()
        assertEquals(SwipePhase.Pending, unresolved.advance(23.99f, 15f))
        assertEquals(SwipePhase.Abandoned, unresolved.advance(24f, 15f))
        assertEquals(SwipePhase.Abandoned, unresolved.advance(100f, 0f))
    }

    @Test fun reversingAfterLockKeepsOwnershipButCanCancelTheSettle() {
        val collapse = swipe(SidebarStart.Collapse)
        assertEquals(SwipePhase.Locked, collapse.advance(-20f, 0f))
        assertEquals(SwipePhase.Locked, collapse.advance(20f, 60f, childConsumed = true))
        assertEquals(0f, collapse.previewDistance(20f), 0f)
        assertFalse(collapse.settles(20f, 0f, 0f, 0L))
        assertFalse(collapse.settles(-88f, 1_500f, 0f, 10L))
    }

    @Test fun aSecondPointerCancelsBeforeOrAfterLock() {
        assertEquals(SwipePhase.Abandoned, swipe().advance(100f, 0f, secondPointer = true))
        val locked = swipe().apply { advance(100f, 0f) }
        assertEquals(SwipePhase.Abandoned, locked.advance(140f, 0f, secondPointer = true))
        assertFalse(locked.settles(140f, 2_000f, 0f, 0L))
    }

    @Test fun slowAndFastReleaseNeedEightyEightOrFortyEightDp() {
        val locked = swipe().apply { advance(12f, 0f) }
        assertFalse(locked.settles(87.99f, 400f, 0f, 0L))
        assertTrue(locked.settles(88f, 0f, 0f, 0L))
        assertFalse(locked.settles(47.99f, 2_000f, 0f, 0L))
        assertTrue(locked.settles(48f, 2_000f, 0f, 0L))
    }

    @Test fun staleOrOffAxisVelocityDoesNotHelpAndPlatformMinimumCanBeHigher() {
        val locked = swipe().apply { advance(12f, 0f) }
        assertTrue(locked.settles(48f, 2_000f, 0f, 40L))
        assertFalse(locked.settles(48f, 2_000f, 0f, 41L))
        assertFalse(locked.settles(48f, 2_000f, 1_300f, 0L))
        val highMinimum = swipe(minVelocity = 1_000f).apply { advance(12f, 0f) }
        assertFalse(highMinimum.settles(80f, 900f, 0f, 0L))
    }

    @Test fun foldedBackUsesTheScreenWidthWhenLessThanTheMaximumTrack() {
        val back = swipe(SidebarStart.Back, panelWidth = 100f).apply { advance(12f, 0f) }
        assertFalse(back.settles(54.99f, 0f, 0f, 0L))
        assertTrue(back.settles(55f, 0f, 0f, 0L))
    }

    @Test fun wideOpenTerminalTracksLeftwardCollapse() {
        val origin = classifyStart(SidebarMode.WideOpen, regions(), 420f, 250f)
        assertEquals(SidebarStart.Collapse, origin)
        val gesture = swipe(origin)
        assertEquals(SwipePhase.Locked, gesture.advance(-24f, 0f))
        assertEquals(24f, gesture.visualDistance(-24f), 0f)
        assertEquals(340f, gesture.visualDistance(-360f), 0f)
        assertTrue(gesture.settles(-88f, 0f, 0f, 0L))
    }

    @Test fun wideCollapsedTerminalTracksRightwardExpansion() {
        val origin = classifyStart(SidebarMode.WideCollapsed, regions(), 420f, 250f)
        assertEquals(SidebarStart.Expand, origin)
        val gesture = swipe(origin)
        assertEquals(SwipePhase.Locked, gesture.advance(24f, 0f))
        assertEquals(24f, gesture.visualDistance(24f), 0f)
        assertEquals(340f, gesture.visualDistance(360f), 0f)
        assertTrue(gesture.settles(88f, 0f, 0f, 0L))
    }

    @Test fun foldedSessionTerminalTracksRightwardBack() {
        val origin = classifyStart(SidebarMode.FoldedSession, regions(), 420f, 250f)
        assertEquals(SidebarStart.Back, origin)
        val gesture = swipe(origin, panelWidth = 500f)
        assertEquals(SwipePhase.Locked, gesture.advance(24f, 0f))
        assertEquals(24f, gesture.visualDistance(24f), 0f)
        assertEquals(500f, gesture.visualDistance(520f), 0f)
        assertTrue(gesture.settles(88f, 0f, 0f, 0L))
    }

    @Test fun oppositeDirectionAbandonsTerminalSwipe() {
        for (mode in listOf(SidebarMode.WideOpen, SidebarMode.WideCollapsed, SidebarMode.FoldedSession)) {
            val origin = classifyStart(mode, regions(), 420f, 250f)
            val gesture = swipe(origin)
            assertEquals(SwipePhase.Abandoned, gesture.advance(-origin.direction * 24f, 0f))
            assertEquals(SwipePhase.Abandoned, gesture.advance(origin.direction * 100f, 0f))
        }
    }

    @Test fun verticalDragAbandonsTerminalSwipe() {
        for (mode in listOf(SidebarMode.WideOpen, SidebarMode.WideCollapsed, SidebarMode.FoldedSession)) {
            val origin = classifyStart(mode, regions(), 420f, 250f)
            val gesture = swipe(origin)
            assertEquals(SwipePhase.Pending, gesture.advance(origin.direction * 5f, 8f))
            assertEquals(SwipePhase.Abandoned, gesture.advance(origin.direction * 5f, 24f))
            assertEquals(SwipePhase.Abandoned, gesture.advance(origin.direction * 100f, 24f))
        }
    }

    @Test fun crossingTheTerminalDoesNotChangeAnUnregisteredOrigin() {
        val firstDown = classifyStart(SidebarMode.WideOpen, regions(), 420f, 42f)
        val gesture = swipe(firstDown)
        assertEquals(SwipePhase.Abandoned, gesture.advance(-160f, 208f))
        assertFalse(gesture.settles(-340f, -10_000f, 0f, 0L))
        assertEquals(SidebarStart.Ignore, classifyStart(SidebarMode.FoldedInbox, regions(), 420f, 250f))
    }

    private fun swipe(
        start: SidebarStart = SidebarStart.Expand,
        panelWidth: Float = 340f,
        touchSlop: Float = 8f,
        minVelocity: Float = 50f,
    ) = SidebarSwipe(start, panelWidth, 1f, touchSlop, minVelocity)
}
