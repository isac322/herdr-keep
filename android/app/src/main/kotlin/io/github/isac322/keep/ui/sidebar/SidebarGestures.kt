package io.github.isac322.keep.ui.sidebar

import kotlin.math.abs
import kotlin.math.sqrt

internal enum class SwipePhase { Pending, Locked, Abandoned }

internal class SidebarSwipe(
    private val opens: Boolean,
    private val closes: Boolean,
    density: Float,
    touchSlop: Float,
) {
    private val slop = maxOf(12f * density, touchSlop)
    private val cone = sqrt(3f)
    var phase = SwipePhase.Pending
        private set
    var abandonReason: String? = null
        private set

    fun move(dx: Float, dy: Float, blocked: Boolean = false): SwipePhase {
        if (phase != SwipePhase.Pending) return phase
        val x = abs(dx)
        val y = abs(dy)
        phase = when {
            blocked -> abandon("consumed")
            x >= slop && x >= cone * y ->
                if ((dx > 0f && opens) || (dx < 0f && closes)) SwipePhase.Locked else abandon("direction")
            y >= slop || (x >= 2 * slop && x < cone * y) -> abandon("vertical")
            else -> SwipePhase.Pending
        }
        return phase
    }

    private fun abandon(reason: String): SwipePhase {
        abandonReason = reason
        return SwipePhase.Abandoned
    }
}

internal const val SidebarFlingDpPerSecond = 400f

internal fun settleSidebar(fraction: Float, velocityDpPerSecond: Float): Boolean = when {
    velocityDpPerSecond >= SidebarFlingDpPerSecond -> true
    velocityDpPerSecond <= -SidebarFlingDpPerSecond -> false
    else -> fraction >= 0.5f
}

internal fun sidebarDragWidth(rawWidth: Float, expandedWidth: Float): Float =
    if (rawWidth > expandedWidth) expandedWidth + (rawWidth - expandedWidth) * 0.15f else rawWidth
