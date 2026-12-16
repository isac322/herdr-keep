package io.github.isac322.keep.ui.sidebar

import kotlin.math.abs
import kotlin.math.sqrt

internal enum class SwipePhase { Pending, Locked, Abandoned }

/** Uses physical right to open and physical left to close, in pixels. */
internal class ThreadListSwipe(private val opening: Boolean, private val density: Float, touchSlop: Float) {
    private val direction = if (opening) 1 else -1
    private val slop = maxOf(12f * density, touchSlop)
    var phase = SwipePhase.Pending
        private set

    fun move(dx: Float, dy: Float, blocked: Boolean): SwipePhase {
        val travel = distance(dx)
        val vertical = abs(dy)
        phase = when {
            blocked -> SwipePhase.Abandoned
            phase != SwipePhase.Pending -> phase
            direction * dx <= -slop || vertical >= slop && vertical >= abs(dx) -> SwipePhase.Abandoned
            travel >= slop && travel >= sqrt(3f) * vertical -> SwipePhase.Locked
            maxOf(abs(dx), vertical) >= 2 * slop -> SwipePhase.Abandoned
            else -> SwipePhase.Pending
        }
        return phase
    }

    fun distance(dx: Float): Float = (direction * dx).coerceAtLeast(0f)

    fun commit(dx: Float, dy: Float): Boolean = phase == SwipePhase.Locked &&
        distance(dx) >= 48f * density && distance(dx) - abs(dy) >= 8f * density
}
