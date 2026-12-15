package io.github.isac322.keep.ui.sidebar

import android.os.SystemClock
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.spring
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.unit.Constraints
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemGestures
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.ViewSidebar
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.AwaitPointerEventScope
import androidx.compose.ui.input.pointer.PointerEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerId
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.term.TerminalCanvasView
import io.github.isac322.keep.term.TerminalCanvasView.SidebarTouch
import io.github.isac322.keep.ui.Divider
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.Mono

internal enum class SidebarLeadingAction { ShowSidebar, Back }

internal class SidebarRegistry {
    val hits = SidebarHitRegions()
    var root: LayoutCoordinates? = null
    var terminalView: TerminalCanvasView? = null
}

internal val LocalSidebarRegistry = staticCompositionLocalOf<SidebarRegistry?> { null }

@Composable
internal fun Modifier.sidebarRegion(region: SidebarRegion): Modifier {
    val registry = LocalSidebarRegistry.current ?: return this
    val id = remember(registry, region) { Any() }
    DisposableEffect(registry, id) { onDispose { registry.hits.remove(id) } }
    return onGloballyPositioned { coordinates ->
        val rect = coordinates.boundsInRoot()
        registry.hits.put(id, region, SidebarRect(rect.left, rect.top, rect.right, rect.bottom))
    }
}


@Composable
internal fun SidebarFrame(
    settings: Settings,
    selected: String?,
    gesturesEnabled: Boolean,
    onCollapsed: (Boolean) -> Unit,
    onResize: (Int) -> Unit,
    onBack: () -> Unit,
    onPrevious: (() -> Unit)?,
    onNext: (() -> Unit)?,
    inbox: @Composable (wide: Boolean) -> Unit,
    session: @Composable (leading: SidebarLeadingAction?, onLeading: () -> Unit) -> Unit,
) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val wide = maxWidth >= 700.dp
        val mode = when {
            wide && settings.sidebarCollapsed -> SidebarMode.WideCollapsed
            wide -> SidebarMode.WideOpen
            selected != null -> SidebarMode.FoldedSession
            else -> SidebarMode.FoldedInbox
        }
        val sidebarDp = if (!wide) 0 else settings.sidebarWidthDp?.coerceIn(SidebarWidth.bounds(maxWidth.value))
            ?: SidebarWidth.default(maxWidth.value)
        val leading = when (mode) {
            SidebarMode.WideCollapsed -> SidebarLeadingAction.ShowSidebar
            SidebarMode.FoldedSession -> SidebarLeadingAction.Back
            else -> null
        }
        val displayDensity = LocalDensity.current.density
        val xSign = if (LocalLayoutDirection.current == LayoutDirection.Ltr) 1f else -1f
        val layout = remember(mode, maxWidth, maxHeight, sidebarDp, settings.fitMode, xSign, displayDensity, gesturesEnabled, selected) {
            // A new epoch cancels any pending gesture without reclassifying its remaining fingers.
            FrameLayout(mode, maxWidth.value, sidebarDp, xSign, gesturesEnabled)
        }
        val latestLayout by rememberUpdatedState(layout)
        val registry = remember { SidebarRegistry() }
        // The sidebar follows the finger; the session keeps its committed width until the new layout lands.
        val live = remember { mutableStateOf<LiveFrame?>(null) }
        val motion = remember { FrameMotion() }
        val scope = rememberCoroutineScope()
        val viewConfig by rememberUpdatedState(LocalViewConfiguration.current)
        val haptic by rememberUpdatedState(LocalHapticFeedback.current)
        val collapse by rememberUpdatedState(onCollapsed)
        val resize by rememberUpdatedState(onResize)
        val back by rememberUpdatedState(onBack)

        LaunchedEffect(layout) {
            if (live.value?.layout !== layout && motion.job == null) live.value = null
        }

        /** Keep the final frame on screen until the committed layout replaces it. */
        fun holdUntilCommitted(frame: FrameLayout) {
            scope.launch {
                delay(COMMIT_GRACE_MS)
                if (live.value?.layout === frame) live.value = null
            }
        }

        fun commitSlide(origin: SidebarStart) {
            when (origin) {
                SidebarStart.Back -> back()
                SidebarStart.Collapse -> collapse(true)
                SidebarStart.Expand -> collapse(false)
                else -> Unit
            }
        }

        fun settle(frame: FrameLayout, origin: SidebarStart, from: Float, panelPx: Float, commit: Boolean, velocity: Float) {
            motion.job = scope.launch {
                var arrived = false
                try {
                    animate(from, if (commit) panelPx else 0f, velocity, spring(dampingRatio = 1f, stiffness = SETTLE_STIFFNESS)) { value, _ ->
                        live.value = LiveFrame.Slide(frame, origin, value.coerceIn(0f, panelPx))
                    }
                    arrived = true
                } finally {
                    motion.job = null
                    if (arrived && commit) {
                        commitSlide(origin)
                        holdUntilCommitted(frame)
                    } else {
                        live.value = null
                    }
                }
            }
        }

        fun panelPx(frame: FrameLayout, origin: SidebarStart): Float =
            (if (origin == SidebarStart.Back) frame.windowDp else frame.sidebarDp.toFloat()) * displayDensity

        /** Buttons run the same motion as a completed swipe. */
        val animateTo = { origin: SidebarStart ->
            val frame = latestLayout
            if (motion.job == null && live.value == null) {
                live.value = LiveFrame.Slide(frame, origin, 0f)
                settle(frame, origin, 0f, panelPx(frame, origin), commit = true, velocity = 0f)
            }
        }
        val onLeading = {
            when (leading) {
                SidebarLeadingAction.ShowSidebar -> animateTo(SidebarStart.Expand)
                SidebarLeadingAction.Back -> animateTo(SidebarStart.Back)
                null -> Unit
            }
        }

        BackHandler(enabled = mode == SidebarMode.FoldedSession, onBack = onBack)
        CompositionLocalProvider(LocalSidebarRegistry provides registry) {
            val now = live.value?.takeIf { it.layout === layout }
            val slide = now as? LiveFrame.Slide
            val sizing = now as? LiveFrame.Resize
            val showSide = mode == SidebarMode.WideOpen || mode == SidebarMode.FoldedInbox || slide != null
            val showMain = mode != SidebarMode.FoldedInbox
            Layout(
                modifier = Modifier.fillMaxSize().clipToBounds().onGloballyPositioned { registry.root = it }.pointerInput(registry) {
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        val frame = latestLayout
                        if (!frame.enabled || motion.job != null || live.value != null) return@awaitEachGesture
                        if (currentEvent.hasAnotherPointer(down.id)) return@awaitEachGesture
                        val root = registry.root?.takeIf { it.isAttached } ?: return@awaitEachGesture
                        val point = root.localToRoot(down.position)
                        val hits = registry.hits
                        val origin = classifyStart(frame.mode, hits, point.x, point.y)
                        val canResize = canResizeAt(frame.mode, hits, point.x, point.y)
                        if (origin == SidebarStart.Ignore && !canResize) return@awaitEachGesture
                        val terminal = registry.terminalView?.takeIf { hits.terminalAt(point.x, point.y) }
                        val stillCurrent = { latestLayout === frame && (terminal == null || registry.terminalView === terminal) }
                        val config = viewConfig
                        val panel = panelPx(frame, origin)
                        val swipe = SidebarSwipe(origin, panel, density, config.touchSlop, config.minimumFlingVelocity)
                        val hold = if (canResize) SidebarResize(
                            frame.windowDp, frame.sidebarDp, down.position.x * (frame.xSign / density),
                            down.position.y / density, config.touchSlop / density, down.uptimeMillis + config.longPressTimeoutMillis,
                        ) else null
                        var handedOff = false
                        terminal?.sidebarTouch = if (hold == null) SidebarTouch.PendingSwipe else SidebarTouch.PendingResize
                        try {
                            val end = routeGesture(
                                down, swipe, hold, frame.xSign, terminal,
                                earlySwipe = terminal != null || origin == SidebarStart.Expand || origin == SidebarStart.Back,
                                stillCurrent = stillCurrent,
                                onSwipePreview = { live.value = LiveFrame.Slide(frame, origin, it) },
                                onResizeHeld = { haptic.performHapticFeedback(HapticFeedbackType.LongPress) },
                                onResizePreview = { live.value = LiveFrame.Resize(frame, it) },
                            )
                            if (!stillCurrent()) return@awaitEachGesture
                            if (end is GestureEnd.Resize) {
                                handedOff = true
                                resize(end.widthDp)
                                holdUntilCommitted(frame)
                            } else {
                                val from = (live.value as? LiveFrame.Slide)?.distancePx
                                if (from != null) {
                                    val release = end as? GestureEnd.Swipe
                                    handedOff = true
                                    settle(frame, origin, from, panel, release?.commit == true, release?.velocity ?: 0f)
                                }
                            }
                        } finally {
                            terminal?.sidebarTouch = SidebarTouch.Idle
                            if (!handedOff) live.value = null
                        }
                    }
                },
                content = {
                    if (showSide) {
                        Box(Modifier.layoutId(SLOT_SIDE)) {
                            Column(Modifier.fillMaxSize().background(K.canvas)) {
                                if (wide) SideHead({ animateTo(SidebarStart.Collapse) }, onPrevious, onNext)
                                inbox(wide)
                            }
                        }
                        Box(Modifier.layoutId(SLOT_DIVIDER).background(K.border))
                    }
                    // Keep one detail call site even when its siblings disappear.
                    if (showMain) {
                        Box(Modifier.layoutId(SLOT_MAIN).background(K.canvas)) { session(leading, onLeading) }
                    }
                    if (mode == SidebarMode.WideOpen) {
                        Box(Modifier.layoutId(SLOT_RESIZE).sidebarRegion(SidebarRegion.ResizeStrip))
                    }
                },
            ) { measurables, constraints ->
                val total = constraints.maxWidth
                val height = constraints.maxHeight
                val openPx = sidebarDp.dp.roundToPx()
                val dividerPx = 1.dp.roundToPx().coerceAtLeast(1)
                val resizeHalfPx = SidebarWidth.RESIZE_HALF_DP.dp.roundToPx()
                val distance = slide?.distancePx?.roundToInt() ?: 0
                val sideWidth: Int
                val sideX: Int
                val dividerX: Int
                val mainWidth: Int
                val mainX: Int
                if (wide) {
                    sideWidth = sizing?.let { it.widthDp.dp.roundToPx() } ?: openPx
                    val edge = when {
                        slide != null -> if (slide.origin == SidebarStart.Collapse) openPx - distance else distance
                        sizing != null -> sideWidth
                        mode == SidebarMode.WideOpen -> openPx
                        else -> 0
                    }
                    sideX = if (slide != null) edge - openPx else 0
                    dividerX = edge
                    // Committed width: the PTY is resized once, after the new layout lands.
                    mainWidth = if (mode == SidebarMode.WideOpen) total - openPx - dividerPx else total
                    mainX = if (showSide) edge + dividerPx else 0
                } else {
                    sideWidth = total
                    sideX = 0
                    dividerX = distance - dividerPx
                    mainWidth = total
                    mainX = distance
                }
                val placeables = measurables.map { m ->
                    val w = when (m.layoutId) {
                        SLOT_SIDE -> sideWidth
                        SLOT_DIVIDER -> dividerPx
                        SLOT_RESIZE -> 2 * resizeHalfPx
                        else -> mainWidth
                    }
                    m.layoutId to m.measure(Constraints.fixed(w.coerceAtLeast(0), height))
                }
                layout(total, height) {
                    for ((id, placeable) in placeables) {
                        val x = when (id) {
                            SLOT_SIDE -> sideX
                            SLOT_DIVIDER -> dividerX
                            SLOT_RESIZE -> dividerX - resizeHalfPx
                            else -> mainX
                        }
                        if (id == SLOT_DIVIDER && !wide && slide == null) continue
                        placeable.placeRelative(x, 0)
                    }
                }
            }
            if (sizing != null) ResizeChip(sizing, registry, settings.fitMode)
        }
    }
}

private const val SLOT_SIDE = "side"
private const val SLOT_DIVIDER = "divider"
private const val SLOT_MAIN = "main"
private const val SLOT_RESIZE = "resize"
private const val SETTLE_STIFFNESS = 700f
private const val COMMIT_GRACE_MS = 1_000L

@Composable
private fun SideHead(onToggle: () -> Unit, onPrevious: (() -> Unit)?, onNext: (() -> Unit)?) {
    Row(
        Modifier.fillMaxWidth().height(52.dp).background(K.chrome).sidebarRegion(SidebarRegion.InboxHeader)
            .windowInsetsPadding(WindowInsets.systemGestures.only(WindowInsetsSides.Start)).padding(start = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SidebarIconButton(Icons.Outlined.ViewSidebar, stringResource(R.string.ss_toggle_sidebar), onToggle)
        SidebarIconButton(Icons.AutoMirrored.Filled.KeyboardArrowLeft, stringResource(R.string.ss_previous_thread), onPrevious)
        SidebarIconButton(Icons.AutoMirrored.Filled.KeyboardArrowRight, stringResource(R.string.ss_next_thread), onNext)
    }
    Divider()
}

@Composable
internal fun SidebarIconButton(
    icon: ImageVector,
    label: String,
    onClick: (() -> Unit)?,
    modifier: Modifier = Modifier,
    tint: Color = K.fg,
) {
    Box(
        modifier.size(48.dp).clickable(enabled = onClick != null, role = Role.Button) { onClick?.invoke() },
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, label, tint = if (onClick != null) tint else K.dim, modifier = Modifier.size(20.dp))
    }
}

private class FrameLayout(val mode: SidebarMode, val windowDp: Float, val sidebarDp: Int, val xSign: Float, val enabled: Boolean)

private class FrameMotion {
    var job: Job? = null
}

private sealed interface LiveFrame {
    val layout: FrameLayout
    data class Slide(override val layout: FrameLayout, val origin: SidebarStart, val distancePx: Float) : LiveFrame
    data class Resize(override val layout: FrameLayout, val widthDp: Int) : LiveFrame
}

/** The terminal keeps its size while dragging, so show what it will become. */
@Composable
private fun BoxScope.ResizeChip(sizing: LiveFrame.Resize, registry: SidebarRegistry, fit: FitMode) {
    val columns = with(LocalDensity.current) {
        registry.terminalView?.let { view ->
            if (fit == FitMode.Desktop) view.frame?.cols?.toInt()?.takeIf { it > 0 }
            else if (view.width > 0) {
                val canvasPx = view.width + sizing.layout.sidebarDp.dp.roundToPx() - sizing.widthDp.dp.roundToPx()
                (canvasPx / view.cellW).toInt().coerceAtLeast(10)
            } else null
        }
    }
    Text(
        if (columns == null) stringResource(R.string.ss_resize_width, sizing.widthDp)
        else stringResource(R.string.ss_resize_columns, sizing.widthDp, columns),
        modifier = Modifier.offset(x = sizing.widthDp.dp + 10.dp, y = 8.dp).background(K.popover).padding(horizontal = 8.dp, vertical = 4.dp),
        color = K.fg,
        fontFamily = Mono,
        fontSize = 12.sp,
    )
}

private sealed interface GestureEnd {
    data object Cancelled : GestureEnd
    data class Swipe(val commit: Boolean, val velocity: Float) : GestureEnd
    data class Resize(val widthDp: Int) : GestureEnd
}

private suspend fun AwaitPointerEventScope.routeGesture(
    down: PointerInputChange,
    swipe: SidebarSwipe,
    resize: SidebarResize?,
    xSign: Float,
    terminal: TerminalCanvasView?,
    earlySwipe: Boolean,
    stillCurrent: () -> Boolean,
    onSwipePreview: (Float) -> Unit,
    onResizeHeld: () -> Unit,
    onResizePreview: (Int) -> Unit,
): GestureEnd {
    var tracker: VelocityTracker? = null
    var lastX = down.position.x
    var lastHorizontalMove = down.uptimeMillis
    fun track(change: PointerInputChange): VelocityTracker {
        val velocity = tracker ?: VelocityTracker().also {
            it.addPosition(down.uptimeMillis, down.position)
            tracker = it
        }
        for (sample in change.historical) {
            if (sample.position.x != lastX) lastHorizontalMove = sample.uptimeMillis
            lastX = sample.position.x
            velocity.addPosition(sample.uptimeMillis, sample.position)
        }
        if (change.position.x != lastX) lastHorizontalMove = change.uptimeMillis
        lastX = change.position.x
        velocity.addPosition(change.uptimeMillis, change.position)
        return velocity
    }

    fun beginResize(hold: SidebarResize) {
        if (!hold.holdElapsed(hold.deadlineMs)) return
        terminal?.sidebarTouch = SidebarTouch.Claimed
        onResizeHeld()
        onResizePreview(hold.widthDp)
    }

    val xScale = xSign / density
    while (true) {
        val hold = resize?.takeIf { it.phase == ResizePhase.Holding }
        val resizing = resize?.phase == ResizePhase.Preview
        val locked = swipe.phase == SwipePhase.Locked
        // AndroidView can dispatch before Main. Let inbox children arbitrate scroll on Main as before.
        val pass = if (earlySwipe || locked || hold != null || resizing) PointerEventPass.Initial else PointerEventPass.Main
        val event = if (hold != null) {
            val remaining = hold.deadlineMs - SystemClock.uptimeMillis()
            val next = if (remaining > 0L) withTimeoutOrNull(remaining) { awaitPointerEvent(pass) } else null
            if (next == null) {
                if (!stillCurrent()) return GestureEnd.Cancelled
                beginResize(hold)
                continue
            }
            next
        } else awaitPointerEvent(pass)
        val owner = event.changes.firstOrNull { it.id == down.id } ?: return GestureEnd.Cancelled
        if (owner.pressed && !owner.previousPressed) continue // Main for the DOWN already seen at Initial.
        if (!stillCurrent() || owner.isConsumed) {
            // A system CANCEL arrives as an already-consumed UP.
            terminal?.sidebarTouch = SidebarTouch.Claimed
            return GestureEnd.Cancelled
        }
        if (event.hasAnotherPointer(down.id)) {
            if (locked || resizing) owner.consume()
            return GestureEnd.Cancelled
        }

        if (hold != null) {
            for (sample in owner.historical) {
                if (sample.uptimeMillis >= hold.deadlineMs) break
                hold.move(sample.position.x * xScale, sample.position.y / density)
                if (hold.phase != ResizePhase.Holding) break
            }
            if (owner.uptimeMillis >= hold.deadlineMs) beginResize(hold)
            else if (owner.pressed) hold.move(owner.position.x * xScale, owner.position.y / density)
            if (hold.phase == ResizePhase.Finished) terminal?.sidebarTouch = SidebarTouch.PendingSwipe
        }
        if (resize?.phase == ResizePhase.Preview) {
            owner.consume()
            val x = owner.position.x * xScale
            if (!owner.pressed) return resize.release(x)?.let { GestureEnd.Resize(it) } ?: GestureEnd.Cancelled
            resize.move(x, owner.position.y / density)
            onResizePreview(resize.widthDp)
            continue
        }

        val dx = (owner.position.x - down.position.x) * xSign
        if (!owner.pressed) {
            if (!locked) return GestureEnd.Cancelled // A release cannot start a swipe.
            owner.consume()
            val velocity = track(owner).calculateVelocity()
            val vx = velocity.x * xSign
            onSwipePreview(swipe.visualDistance(dx))
            val commit = swipe.settles(dx, vx, velocity.y, owner.uptimeMillis - lastHorizontalMove)
            return GestureEnd.Swipe(commit, swipe.direction * vx)
        }
        if (pass == PointerEventPass.Initial && !earlySwipe && !locked) {
            awaitPointerEvent(PointerEventPass.Main)
            if (owner.isConsumed) return GestureEnd.Cancelled
        }
        if (terminal?.longPressStarted == true) return GestureEnd.Cancelled
        val phase = swipe.advance(dx, owner.position.y - down.position.y)
        if (phase == SwipePhase.Abandoned && resize?.phase != ResizePhase.Holding) return GestureEnd.Cancelled
        if (phase != SwipePhase.Abandoned) track(owner)
        if (phase == SwipePhase.Locked) {
            if (!locked) {
                resize?.cancel()
                terminal?.sidebarTouch = SidebarTouch.Claimed
            }
            owner.consume() // The interop filter cancels the AndroidView stream on this move.
            onSwipePreview(swipe.visualDistance(dx))
        }
    }
}

private fun PointerEvent.hasAnotherPointer(owner: PointerId): Boolean =
    changes.any { it.id != owner && (it.pressed || it.previousPressed) }
