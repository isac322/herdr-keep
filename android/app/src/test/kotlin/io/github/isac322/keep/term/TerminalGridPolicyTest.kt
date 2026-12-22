package io.github.isac322.keep.term

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TerminalGridPolicyTest {
    // Guards: I5
    @Test
    fun imeAndKeyBarOnlyCropTheViewport() {
        val policy = TerminalGridPolicy()
        assertEquals(GridSize(100, 40) to GridReason.Size, policy.measure(1000, 800, 0, 10f, 20f))
        assertNull(policy.measure(1000, 550, 200, 10f, 20f))
        assertNull(policy.measure(1000, 110, 640, 10f, 20f))
        assertNull(policy.measure(1000, 750, 0, 10f, 20f))
        assertEquals(GridSize(100, 40) to GridReason.Fit, policy.measure(1000, 110, 640, 10f, 20f, GridReason.Fit))
        assertNull(policy.measure(1000, 800, 0, 10f, 20f))
    }

    @Test
    fun aFoldWithImeUsesTheNewUnoccludedHeight() {
        val policy = TerminalGridPolicy()
        policy.measure(1000, 800, 0, 10f, 20f)
        assertEquals(GridSize(40, 30) to GridReason.Width, policy.measure(400, 200, 400, 10f, 20f))
        assertNull(policy.measure(400, 160, 440, 10f, 20f))
        assertEquals(GridSize(50, 37) to GridReason.Font, policy.measure(400, 160, 440, 8f, 16f, GridReason.Font))
        assertNull(policy.measure(400, 620, 0, 8f, 16f))
        assertEquals(GridSize(50, 38) to GridReason.Fit, policy.measure(400, 160, 440, 8f, 16f, GridReason.Fit))
    }

    @Test
    fun anAboveFoldCursorRemainsVisibleWhenTheGridIsCropped() {
        assertEquals(-740f, terminalTop(60, 20f, 40, 39), 0f)
        assertEquals(0f, terminalTop(60, 20f, 40, 2), 0f)
        assertEquals(-20f, terminalTop(60, 20f, 40, 3), 0f)
        assertEquals(0f, terminalTop(1000, 20f, 40, 3), 0f)
        assertEquals(-50f, terminalTop(10, 20f, 40, 2), 0f)
        assertEquals(-740f, terminalTop(60, 20f, 40, -1), 0f)
    }
}
