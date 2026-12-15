package io.github.isac322.keep.ui.sidebar

import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sign
import kotlin.math.sqrt

internal enum class SidebarRegion { InboxBody, InboxHeader, InboxInput, SessionHeaderLeading, SessionControls, Terminal, ResizeStrip }
internal enum class SidebarMode { WideOpen, WideCollapsed, FoldedInbox, FoldedSession }
internal enum class SidebarStart(val direction: Int = 0) { Ignore, Collapse(-1), Expand(1), Back(1) }

internal data class SidebarRect(val left: Float, val top: Float, val right: Float, val bottom: Float) {
    fun contains(x: Float, y: Float): Boolean = x >= left && x < right && y >= top && y < bottom
}

internal class SidebarHitRegions {
    private data class Registered(val region: SidebarRegion, val rect: SidebarRect)
    private val regions = mutableMapOf<Any, Registered>()

    fun put(id: Any, region: SidebarRegion, rect: SidebarRect) {
        regions[id] = Registered(region, rect)
    }

    fun remove(id: Any) {
        regions.remove(id)
    }

    fun contains(region: SidebarRegion, x: Float, y: Float): Boolean =
        regions.values.any { it.region == region && it.rect.contains(x, y) }

    fun terminalAt(x: Float, y: Float): Boolean =
        contains(SidebarRegion.Terminal, x, y) && !contains(SidebarRegion.SessionControls, x, y)
}

internal fun classifyStart(mode: SidebarMode, hits: SidebarHitRegions, x: Float, y: Float): SidebarStart = when (mode) {
    SidebarMode.WideOpen -> when {
        hits.contains(SidebarRegion.InboxInput, x, y) -> SidebarStart.Ignore
        hits.contains(SidebarRegion.InboxBody, x, y) || hits.contains(SidebarRegion.InboxHeader, x, y) ||
            hits.terminalAt(x, y) -> SidebarStart.Collapse
        else -> SidebarStart.Ignore
    }
    SidebarMode.WideCollapsed, SidebarMode.FoldedSession ->
        if (!hits.contains(SidebarRegion.SessionHeaderLeading, x, y) && !hits.terminalAt(x, y)) SidebarStart.Ignore
        else if (mode == SidebarMode.WideCollapsed) SidebarStart.Expand else SidebarStart.Back
    SidebarMode.FoldedInbox -> SidebarStart.Ignore
}

internal fun canResizeAt(mode: SidebarMode, hits: SidebarHitRegions, x: Float, y: Float): Boolean =
    mode == SidebarMode.WideOpen && hits.contains(SidebarRegion.ResizeStrip, x, y) &&
        !hits.contains(SidebarRegion.InboxInput, x, y) && !hits.contains(SidebarRegion.SessionControls, x, y)

internal enum class SwipePhase { Pending, Locked, Abandoned }
private val SQRT_3 = sqrt(3f)

/** All distances are in pixels, and velocities in pixels per second. */
internal class SidebarSwipe(
    private val start: SidebarStart,
    private val panelWidthPx: Float,
    density: Float,
    touchSlopPx: Float,
    minFlingVelocityPx: Float,
) {
    private val slop = maxOf(12f * density, touchSlopPx)
    private val track = minOf(panelWidthPx, 160f * density)
    private val minVelocity = maxOf(400f * density, minFlingVelocityPx)

    var phase = if (start.direction != 0 && track > 0f) SwipePhase.Pending else SwipePhase.Abandoned
        private set

    fun advance(dx: Float, dy: Float, childConsumed: Boolean = false, secondPointer: Boolean = false): SwipePhase {
        val u = start.direction * dx
        val vertical = abs(dy)
        phase = when {
            secondPointer -> SwipePhase.Abandoned
            phase != SwipePhase.Pending -> phase
            childConsumed || u <= -slop || (vertical >= slop && vertical >= abs(dx)) -> SwipePhase.Abandoned
            u >= slop && u >= SQRT_3 * vertical -> SwipePhase.Locked
            maxOf(abs(dx), vertical) >= 2f * slop -> SwipePhase.Abandoned
            else -> SwipePhase.Pending
        }
        return phase
    }

    val direction: Int get() = start.direction

    fun previewDistance(dx: Float): Float = (start.direction * dx).coerceIn(0f, track)

    /** How far the panel follows the finger: the whole panel, unlike the shorter decision track. */
    fun visualDistance(dx: Float): Float = (start.direction * dx).coerceIn(0f, panelWidthPx)

    fun settles(dx: Float, vx: Float, vy: Float, horizontalAgeMs: Long): Boolean {
        if (phase != SwipePhase.Locked) return false
        val v = start.direction * vx
        val effective = if (horizontalAgeMs <= 40L && abs(vx) >= SQRT_3 * abs(vy)) {
            sign(v) * (abs(v) - minVelocity).coerceAtLeast(0f)
        } else 0f
        val cap = 0.25f * track
        val projected = (previewDistance(dx) + (0.12f * effective).coerceIn(-cap, cap)).coerceIn(0f, track)
        return projected >= 0.55f * track
    }
}

internal enum class ResizePhase { Holding, Preview, Finished }

/** Tracks a resize candidate independently of the underlying swipe. Positions are in dp. */
internal class SidebarResize(
    windowDp: Float,
    private val initialWidthDp: Int,
    private val downX: Float,
    private val downY: Float,
    private val slopDp: Float,
    val deadlineMs: Long,
) {
    private val bounds = SidebarWidth.bounds(windowDp)
    private val detents = intArrayOf(bounds.first, SidebarWidth.default(windowDp), bounds.last)
    private var grabX = downX
    private var detent: Int? = null

    var phase = ResizePhase.Holding
        private set
    var widthDp = initialWidthDp
        private set

    fun move(x: Float, y: Float) {
        when (phase) {
            ResizePhase.Holding -> {
                val dx = x - downX
                val dy = y - downY
                if (dx * dx + dy * dy > slopDp * slopDp) cancel() else grabX = x
            }
            ResizePhase.Preview -> widthDp = draggedWidth(x)
            ResizePhase.Finished -> Unit
        }
    }

    /** True once, when the adapter should start the preview and perform haptics. */
    fun holdElapsed(nowMs: Long): Boolean {
        if (phase != ResizePhase.Holding || nowMs < deadlineMs) return false
        phase = ResizePhase.Preview
        return true
    }

    fun release(x: Float): Int? {
        val commit = if (phase == ResizePhase.Preview) draggedWidth(x).takeIf { it != initialWidthDp } else null
        cancel()
        return commit
    }

    fun cancel() {
        phase = ResizePhase.Finished
    }

    private fun draggedWidth(x: Float): Int {
        if (x == grabX) {
            detent = null
            return initialWidthDp
        }
        val raw = (initialWidthDp + x - grabX).coerceIn(bounds.first.toFloat(), bounds.last.toFloat())
        detent?.let { if (abs(raw - it) <= 14f) return it }
        var nearest: Int? = null
        var distance = Float.POSITIVE_INFINITY
        for (anchor in detents) {
            val delta = abs(raw - anchor)
            // Detents are in ascending order; ties favor the narrower width.
            if (delta < distance) {
                nearest = anchor
                distance = delta
            }
        }
        detent = nearest.takeIf { distance <= 8f }
        return detent ?: raw.roundToInt()
    }
}
