package io.github.isac322.keep.ui.sidebar

internal const val RailPopoverMs = 80L
internal const val ListHoldMs = 420L
internal const val RailWidthDp = 56
internal const val SidebarToolbarDp = 48
internal const val WideMinDp = 600
internal const val CompactBarDp = 48

internal fun clampSidebarWidth(width: Float, compactLimit: Float = 360f): Float {
    val maxWidth = compactLimit.coerceIn(0f, 360f)
    return width.coerceIn(minOf(240f, maxWidth), maxWidth)
}

internal fun smoothstep(start: Float, end: Float, value: Float): Float {
    val t = ((value - start) / (end - start)).coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
}

internal enum class SidebarShelf(val setting: String) { Working("working"), Snoozed("snoozed"), Settled("settled") }
