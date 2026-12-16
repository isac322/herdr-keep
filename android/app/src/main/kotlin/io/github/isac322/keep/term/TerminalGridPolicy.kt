package io.github.isac322.keep.term

import kotlin.math.floor

internal enum class GridReason(val wire: String) {
    Size("size"), Width("width"), Fit("fit"), Font("font"), ImeHold("ime_hold"),
}

internal data class GridSize(val cols: Int, val rows: Int)

/** Height-only layout changes affect clipping, never the PTY. */
internal class TerminalGridPolicy {
    private var width = 0
    private var stableHeight = 0
    private var hasUnoccludedHeight = false

    fun measure(
        width: Int,
        height: Int,
        imeHeight: Int,
        cellWidth: Float,
        cellHeight: Float,
        requested: GridReason? = null,
    ): Pair<GridSize, GridReason>? {
        if (width <= 0 || height <= 0) return null
        val reason = when {
            this.width == 0 -> GridReason.Size
            requested != null -> requested
            this.width != width -> GridReason.Width
            else -> null
        }
        if (width != this.width) {
            stableHeight = 0
            hasUnoccludedHeight = false
        }
        if (imeHeight == 0) {
            stableHeight = if (hasUnoccludedHeight) maxOf(stableHeight, height) else height
            hasUnoccludedHeight = true
        } else if (!hasUnoccludedHeight) {
            // A fold/rotation can change the width while the keyboard is still up.
            stableHeight = height + imeHeight
        }
        this.width = width
        return reason?.let {
            GridSize(floor(width / cellWidth).toInt().coerceAtLeast(10),
                floor(stableHeight / cellHeight).toInt().coerceAtLeast(4)) to it
        }
    }
}
