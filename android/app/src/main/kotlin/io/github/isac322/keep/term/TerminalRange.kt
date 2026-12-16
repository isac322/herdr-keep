package io.github.isac322.keep.term

import io.github.isac322.keep.core.TermSelection

internal data class TerminalCell(val row: Int, val col: Int) : Comparable<TerminalCell> {
    override fun compareTo(other: TerminalCell): Int =
        if (row == other.row) col.compareTo(other.col) else row.compareTo(other.row)
}

internal data class TerminalRange(val start: TerminalCell, val end: TerminalCell)

internal fun TermSelection.toRange() = TerminalRange(
    TerminalCell(startRow, startCol.toInt()), TerminalCell(endRow, endCol.toInt()),
)

internal fun terminalTop(height: Int, cellHeight: Float, rows: Int, cursorRow: Int): Float {
    val bottomAligned = minOf(0f, height - rows * cellHeight)
    if (cursorRow < 0) return bottomAligned
    val cursorTop = -cursorRow * cellHeight
    // Place an entire cursor row in the viewport, even when it was above the bottom-aligned crop.
    return maxOf(bottomAligned, cursorTop + minOf(0f, height - cellHeight))
}
