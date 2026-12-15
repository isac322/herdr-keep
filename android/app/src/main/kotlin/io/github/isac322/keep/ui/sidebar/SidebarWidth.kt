package io.github.isac322.keep.ui.sidebar

import kotlin.math.floor

object SidebarWidth {
    const val MIN_DP = 240
    const val MAX_DP = 480
    internal const val RESIZE_HALF_DP = 12

    fun bounds(windowDp: Float): IntRange {
        // The divider and a 360dp session pane must fit beside the sidebar.
        val max = floor(minOf(MAX_DP.toFloat(), windowDp * 0.5f, windowDp - 1f - 360f))
        return MIN_DP..max.toInt().coerceAtLeast(MIN_DP)
    }

    fun default(windowDp: Float): Int = (if (windowDp >= 900f) 400 else 340).coerceIn(bounds(windowDp))
}
