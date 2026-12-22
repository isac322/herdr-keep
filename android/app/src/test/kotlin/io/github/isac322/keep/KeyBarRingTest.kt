package io.github.isac322.keep

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntSize
import io.github.isac322.keep.ui.keybar.RingArrowRepeat
import io.github.isac322.keep.ui.keybar.RingKey
import io.github.isac322.keep.ui.keybar.RingLayout
import io.github.isac322.keep.ui.keybar.ringLayout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyBarRingTest {
    private val density = Density(2f)

    @Test
    fun handleMenuIsCenteredInWideTerminal() {
        val size = IntSize(1750, 1000)
        val layout = ringLayout(density, size, wide = true)
        assertEquals(875f, (layout.slots.minOf { it.point.x } + layout.slots.maxOf { it.point.x }) / 2, .01f)
        assertEquals(500f, (layout.slots.minOf { it.point.y } + layout.slots.maxOf { it.point.y }) / 2, .01f)
        assertEquals(96f, layout.diameter, .01f)
        assertReachable(layout)
    }

    @Test
    fun heldMenuFollowsFingerUntilItReachesAnEdge() {
        val size = IntSize(1750, 1000)
        val finger = Offset(620f, 610f)
        val local = ringLayout(density, size, wide = true, anchor = finger)
        val pad = local.slots.single { it.key == RingKey.Pad }.point
        val rotation = local.slots.single { it.key == RingKey.Rotate }.point
        assertEquals(finger.x, (pad.x + rotation.x) / 2, .01f)
        assertEquals(finger.y, pad.y + 34f, .01f)

        for (corner in listOf(Offset.Zero, Offset(1750f, 0f), Offset(0f, 1000f), Offset(1750f, 1000f))) {
            val edge = ringLayout(density, size, wide = true, anchor = corner)
            assertReachable(edge)
            val edgePad = edge.slots.single { it.key == RingKey.Pad }.point
            assertEquals(corner.x < finger.x, edgePad.x < pad.x)
            assertEquals(corner.y < finger.y, edgePad.y < pad.y)
        }
    }

    @Test
    fun shortCoverTerminalKeepsBothPagesReachable() {
        val size = IntSize(500, 165)
        val first = ringLayout(density, size, wide = false, anchor = Offset(2f, 162f))
        val second = ringLayout(density, size, wide = false, nextPage = true, anchor = Offset(498f, 2f))
        assertReachable(first)
        assertReachable(second)
        assertEquals(RingKey.Escape, first.slots.first().key)
        assertEquals(RingKey.Tab, second.slots.first().key)
        assertEquals(RingKey.Pad, first.hit(first.slots.single { it.key == RingKey.Pad }.point))
        assertEquals(RingKey.Rotate, second.hit(second.slots.single { it.key == RingKey.Rotate }.point))
    }

    @Test
    fun arrowDragAcceleratesWithoutSendingExtraKeysOnSpeedChanges() {
        val drag = RingArrowRepeat(density)
        assertNull(drag.aim(Offset(10f, -10f), 0L))
        assertEquals(RingKey.Right, drag.aim(Offset(30f, 12f), 100L))
        assertNull(drag.repeat(224L))
        assertEquals(RingKey.Right, drag.repeat(225L))
        assertNull(drag.aim(Offset(80f, 12f), 235L))
        assertEquals(RingKey.Right, drag.repeat(305L))
        assertNull(drag.aim(Offset(200f, 12f), 315L))
        assertNull(drag.repeat(359L))
        assertEquals(RingKey.Right, drag.repeat(360L))
    }

    @Test
    fun reversingDirectionSendsImmediatelyAndReturningToOriginStops() {
        val drag = RingArrowRepeat(density)
        assertEquals(RingKey.Up, drag.aim(Offset(3f, -220f), 100L))
        assertEquals(RingKey.Left, drag.aim(Offset(-220f, 40f), 115L))
        assertNull(drag.repeat(145L))
        assertEquals(RingKey.Left, drag.repeat(160L))
        assertEquals(RingKey.Down, drag.aim(Offset(3f, 220f), 170L))
        assertNull(drag.aim(Offset.Zero, 180L))
        assertNull(drag.direction)
        assertNull(drag.repeat(1000L))
    }

    private fun assertReachable(layout: RingLayout) {
        val half = layout.diameter / 2
        for ((index, slot) in layout.slots.withIndex()) {
            assertTrue(slot.point.x in half..(layout.size.width - half))
            assertTrue(slot.point.y in half..(layout.size.height - half))
            assertEquals(slot.key, layout.hit(slot.point))
            for (other in layout.slots.take(index)) {
                assertTrue((slot.point - other.point).getDistance() + .01f >= layout.diameter)
            }
        }
    }
}
