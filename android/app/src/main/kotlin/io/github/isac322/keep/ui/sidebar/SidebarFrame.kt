package io.github.isac322.keep.ui.sidebar

import android.os.SystemClock
import android.view.HapticFeedbackConstants
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.animate
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import io.github.isac322.keep.R
import io.github.isac322.keep.diag.Diag
import io.github.isac322.keep.term.TerminalCanvasView
import io.github.isac322.keep.term.TerminalCanvasView.SidebarTouch
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KeepMotion
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.compactSessionBarHeight
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.roundToInt

internal class ListGestureTarget {
    var bounds: Rect? = null
    var view: TerminalCanvasView? = null
    /** A key bar overlay owns the current pointer (ring slide, d-pad or joystick drag). */
    var keyBarClaimsPointer = false
}
internal val LocalListGestureTarget = staticCompositionLocalOf<ListGestureTarget?> { null }

internal interface SidebarPresentation {
    val fraction: Float
    val pointerDown: Boolean
    val dragging: Boolean
    val expandedAtRest: Boolean
    val moving: Boolean
}

private class SidebarMotionState(opened: Boolean) : SidebarPresentation {
    var position by mutableFloatStateOf(if (opened) 1f else 0f)
    override val fraction get() = position.coerceIn(0f, 1f)
    override var pointerDown by mutableStateOf(false)
    override var dragging by mutableStateOf(false)
    override val expandedAtRest get() = !moving && position == 1f
    override val moving get() = dragging || settling || resizing
    var resizeWidth by mutableStateOf<Float?>(null)
    var resizeHint by mutableFloatStateOf(0f)
    var resizing by mutableStateOf(false)
    private var settling by mutableStateOf(false)
    private var job: Job? = null
    private var destination: Pair<Boolean, Boolean>? = null

    fun interrupt() {
        job?.cancel()
        job = null
        destination = null
        settling = false
    }

    fun settle(scope: CoroutineScope, open: Boolean, motion: KeepMotion) {
        val next = open to motion.reduced
        if (next == destination) return
        interrupt()
        destination = next
        val anchor = if (open) 1f else 0f
        if (motion.reduced || position == anchor) {
            position = anchor
        } else {
            settling = true
            job = scope.launch {
                animate(position, anchor, animationSpec = motion.spatial()) { value, _ -> position = value }
                position = anchor
                settling = false
            }
        }
    }
}

@Composable
internal fun ThreadListFrame(
    wide: Boolean,
    opened: Boolean,
    widthDp: Float,
    gesturesEnabled: Boolean,
    onOpened: (Boolean) -> Unit,
    onResize: (Float) -> Unit,
    sidebar: @Composable (SidebarPresentation) -> Unit,
    session: @Composable () -> Unit,
) {
    val target = remember { ListGestureTarget() }
    val motion = LocalKeepMotion.current
    val haptic = LocalHapticFeedback.current
    val platformView = LocalView.current
    val scope = rememberCoroutineScope()
    val insets = WindowInsets.systemGestures
    val safeInsets = WindowInsets.safeDrawing
    val localDensity = LocalDensity.current
    val direction = LocalLayoutDirection.current
    // The activity already applied safeDrawing; compare the remainder in local coordinates.
    val leftInset = (insets.getLeft(localDensity, direction) - safeInsets.getLeft(localDensity, direction)).coerceAtLeast(0)
    val rightInset = (insets.getRight(localDensity, direction) - safeInsets.getRight(localDensity, direction)).coerceAtLeast(0)
    val setOpened by rememberUpdatedState(onOpened)
    val setWidth by rememberUpdatedState(onResize)
    val motionNow by rememberUpdatedState(motion)
    val enabled by rememberUpdatedState(gesturesEnabled)
    val openNow by rememberUpdatedState(opened)
    val closed = if (wide) RailWidthDp.toFloat() else 0f
    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
        val top = if (wide) 0.dp else compactSessionBarHeight()
        val collapseLabel = stringResource(R.string.sb_sidebar_collapse)
        val limit = if (wide) 360f else maxWidth.value * 0.88f
        val savedWidth = clampSidebarWidth(widthDp, limit)
        val panel = remember(wide) { SidebarMotionState(opened) }
        val savedWidthNow by rememberUpdatedState(savedWidth)
        val updateOpen: (Boolean) -> Unit = { open ->
            panel.settle(scope, open, motionNow)
            setOpened(open)
        }
        val updateOpenNow by rememberUpdatedState(updateOpen)
        LaunchedEffect(panel, opened, savedWidth, motion) {
            if (!panel.dragging && !panel.resizing) {
                panel.resizeWidth = null
                panel.settle(scope, opened, motion)
            }
        }
        PredictiveBackHandler(enabled = opened && gesturesEnabled) { events ->
            panel.interrupt()
            panel.dragging = true
            try {
                events.collect { if (!motionNow.reduced) panel.position = 1f - 0.3f * it.progress }
                panel.dragging = false
                updateOpen(false)
            } catch (_: CancellationException) {
                panel.dragging = false
                panel.settle(scope, openNow, motionNow)
            }
        }

        var frameBounds: Rect? by remember { mutableStateOf(null) }
        val railColor = K.chrome
        val edgeColor = K.accent
        val divider = K.border
        CompositionLocalProvider(LocalListGestureTarget provides target) {
            Layout(
                modifier = Modifier.fillMaxSize().onGloballyPositioned { frameBounds = it.boundsInRoot() }
                    .pointerInput(panel, leftInset, rightInset, limit, top) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                            val basePx = closed.dp.toPx()
                            val width = panel.resizeWidth ?: savedWidthNow
                            val span = (width.dp.toPx() - basePx).coerceAtLeast(1f)
                            val edge = basePx + panel.position * span
                            val belowTop = down.position.y >= top.toPx()
                            val inColumn = belowTop && down.position.x < edge
                            val inStrip = belowTop && panel.expandedAtRest && abs(down.position.x - edge) <= 12.dp.toPx()
                            panel.pointerDown = inColumn || inStrip
                            var last = currentEvent
                            var terminal: TerminalCanvasView? = null
                            var hint: Job? = null
                            var isDrag = false
                            var didResize = false
                            var released = false
                            var edgeOwned = false
                            var velocity = 0f
                            var swipeOrigin: String? = null
                            var swipeReason: String? = null
                            var dragFromRest = false
                            try {
                                if (!enabled || down.position.x < leftInset || down.position.x >= size.width - rightInset ||
                                    !belowTop
                                ) return@awaitEachGesture
                                val frame = frameBounds ?: return@awaitEachGesture
                                val onTerminal = target.bounds?.contains(down.position + frame.topLeft) == true
                                val inScrim = panel.fraction > 0f && !inColumn
                                val inSearch = openNow && panel.fraction > 0f && inColumn &&
                                    down.position.y < top.toPx() + SidebarToolbarDp.dp.toPx() && down.position.x >= RailWidthDp.dp.toPx() &&
                                    down.position.x < edge - 48.dp.toPx()
                                // Anything right of the column can swipe, including the "Pick a thread" placeholder.
                                if (inSearch && !inStrip) return@awaitEachGesture
                                swipeOrigin = when {
                                    inStrip || inColumn && panel.fraction > 0f -> "list"
                                    inColumn -> "rail"
                                    onTerminal -> "terminal"
                                    else -> "placeholder"
                                }
                                val fromRest = !panel.moving
                                val swipe = SidebarSwipe(opens = !inStrip && (!openNow || !fromRest), closes = openNow || !fromRest,
                                    density = density, touchSlop = viewConfiguration.touchSlop)
                                val tracker = VelocityTracker()
                                tracker.addPosition(down.uptimeMillis, down.position)
                                var lastMotionAt = down.uptimeMillis
                                terminal = target.view.takeIf { inStrip || onTerminal && !inColumn && !inScrim }
                                var pendingResize = inStrip
                                var dragStart = panel.position
                                var aboveThreshold = dragStart >= 0.5f
                                var detent = 0
                                var resizeOriginX = down.position.x
                                val holdUntil = down.uptimeMillis + 400L
                                if (inStrip) {
                                    edgeOwned = true
                                    terminal?.sidebarTouch = SidebarTouch.Claimed
                                    down.consume()
                                    if (!motionNow.reduced) hint = scope.launch {
                                        while (true) {
                                            withFrameNanos {
                                                panel.resizeHint = ((SystemClock.uptimeMillis() - down.uptimeMillis) / 400f).coerceIn(0f, 1f)
                                            }
                                        }
                                    }
                                } else terminal?.sidebarTouch = SidebarTouch.PendingSwipe
                                while (true) {
                                    val event = if (pendingResize) {
                                        withTimeoutOrNull((holdUntil - SystemClock.uptimeMillis()).coerceAtLeast(1L)) {
                                            awaitPointerEvent(PointerEventPass.Initial)
                                        }
                                    } else awaitPointerEvent(PointerEventPass.Initial)
                                    if (event == null) {
                                        pendingResize = false
                                        didResize = true
                                        panel.resizing = true
                                        panel.resizeWidth = width
                                        panel.resizeHint = 1f
                                        hint?.cancel()
                                        resizeOriginX = last.changes.firstOrNull { it.id == down.id }?.position?.x ?: down.position.x
                                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                        continue
                                    }
                                    last = event
                                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                    if (event.changes.any { it.id != down.id && it.pressed }) {
                                        if (isDrag) swipeReason = "multitouch"
                                        break
                                    }
                                    if (terminal?.longPressStarted == true) {
                                        if (isDrag) swipeReason = "long_press"
                                        break
                                    }
                                    if (target.keyBarClaimsPointer) {
                                        if (isDrag) swipeReason = "key_bar"
                                        break
                                    }
                                    val delta = change.position - down.position
                                    if (change.position != change.previousPosition) {
                                        tracker.addPosition(change.uptimeMillis, change.position)
                                        lastMotionAt = change.uptimeMillis
                                    }
                                    if (!change.pressed) {
                                        released = true
                                        if (isDrag || edgeOwned) change.consume()
                                        // Keep the AndroidView claimed until it has seen this up/cancel.
                                        if (terminal?.sidebarTouch == SidebarTouch.Claimed) last = awaitPointerEvent(PointerEventPass.Final)
                                        if (isDrag && change.uptimeMillis - lastMotionAt <= 100L) velocity = tracker.calculateVelocity().x / density
                                        break
                                    }
                                    if (pendingResize) {
                                        change.consume()
                                        if (delta.getDistance() <= viewConfiguration.touchSlop) continue
                                        pendingResize = false
                                        hint?.cancel()
                                        panel.resizeHint = 0f
                                    }
                                    if (didResize) {
                                        change.consume()
                                        val nextWidth = clampSidebarWidth(width + (change.position.x - resizeOriginX) / density, limit)
                                        panel.resizeWidth = nextWidth
                                        val nextDetent = ((nextWidth - width) / 20f).toInt()
                                        if (nextDetent != detent) haptic.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                        detent = nextDetent
                                        continue
                                    }
                                    when (swipe.move(delta.x, delta.y, blocked = !edgeOwned && change.isConsumed)) {
                                        SwipePhase.Abandoned -> {
                                            if (delta.getDistance() >= viewConfiguration.touchSlop) swipeReason = swipe.abandonReason
                                            break
                                        }
                                        SwipePhase.Pending -> {
                                            if (edgeOwned) change.consume()
                                            if (!edgeOwned && terminal == null) {
                                                last = awaitPointerEvent(PointerEventPass.Final)
                                                if (change.isConsumed && delta.getDistance() >= viewConfiguration.touchSlop) {
                                                    swipeReason = "consumed"
                                                    break
                                                }
                                            }
                                        }
                                        SwipePhase.Locked -> {
                                            if (!isDrag) {
                                                isDrag = true
                                                dragFromRest = !panel.moving
                                                dragStart = panel.position
                                                aboveThreshold = dragStart >= 0.5f
                                                panel.interrupt()
                                                panel.dragging = true
                                                terminal?.sidebarTouch = SidebarTouch.Claimed
                                            }
                                            change.consume()
                                            val raw = (dragStart * span + delta.x).coerceAtLeast(0f)
                                            val next = sidebarDragWidth(raw, span) / span
                                            val above = next >= 0.5f
                                            if (above != aboveThreshold) {
                                                if (above) haptic.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate)
                                                // Compose exposes the activation effect but not its deactivation counterpart.
                                                else if (android.os.Build.VERSION.SDK_INT >= 34) {
                                                    platformView.performHapticFeedback(HapticFeedbackConstants.GESTURE_THRESHOLD_DEACTIVATE)
                                                }
                                                aboveThreshold = above
                                            }
                                            panel.position = next
                                        }
                                    }
                                }
                            } finally {
                                hint?.cancel()
                                panel.resizeHint = 0f
                                terminal?.sidebarTouch = SidebarTouch.Idle
                                if (didResize) {
                                    panel.resizing = false
                                    val next = panel.resizeWidth
                                    if (released && next != null && next != width) {
                                        setWidth(next)
                                        Diag.event("sidebar.resize", "widthDp" to next)
                                    } else panel.resizeWidth = null
                                }
                                if (isDrag) {
                                    panel.dragging = false
                                    val next = if (released) settleSidebar(panel.fraction, velocity) else openNow
                                    val origin = swipeOrigin
                                    if (origin != null) {
                                        val flung = abs(velocity) >= SidebarFlingDpPerSecond
                                        val returned = dragFromRest && next == openNow
                                        val result = when {
                                            !released || returned -> "abandon"
                                            next -> "open"
                                            else -> "close"
                                        }
                                        val reason = when {
                                            !released -> swipeReason ?: "cancel"
                                            flung -> "velocity"
                                            else -> "threshold"
                                        }
                                        Diag.event("sidebar.swipe", "origin" to origin, "result" to result, "reason" to reason)
                                    }
                                    updateOpenNow(next)
                                } else if (!didResize && swipeOrigin != null && swipeReason != null) {
                                    Diag.event("sidebar.swipe", "origin" to swipeOrigin, "result" to "abandon", "reason" to swipeReason)
                                }
                                // Keep bucket order fixed through the rest of vertical scrolls and multi-touch.
                                try {
                                    if (panel.pointerDown) while (last.changes.any { it.pressed }) last = awaitPointerEvent(PointerEventPass.Final)
                                } finally {
                                    panel.pointerDown = false
                                }
                            }
                        }
                    },
                content = {
                    Box(Modifier.clipToBounds()) { session() }
                    Box(Modifier.drawBehind { drawRect(Color.Black, alpha = 0.10f * panel.fraction) }
                        .semantics { if (opened) contentDescription = collapseLabel else hideFromAccessibility() }
                        .focusProperties { canFocus = opened }
                        .clickable(interactionSource = null, indication = null, role = Role.Button) { updateOpen(false) })
                    Box(Modifier.clipToBounds().background(railColor)
                        .pointerInput(Unit) { awaitPointerEventScope { while (true) awaitPointerEvent() } }
                        .layout { child, constraints ->
                            val expanded = (panel.resizeWidth ?: savedWidth).dp.roundToPx()
                            val rail = closed.dp.toPx()
                            val visual = (rail + (expanded - rail) * panel.position).roundToInt().coerceIn(0, constraints.maxWidth)
                            val content = child.measure(constraints.copy(minWidth = expanded, maxWidth = expanded))
                            layout(visual, content.height) { content.place(0, 0) }
                        }) { sidebar(panel) }
                    Box(Modifier.width(2.dp).fillMaxHeight().drawBehind {
                        val borderWidth = 1.dp.toPx()
                        drawRect(divider, topLeft = androidx.compose.ui.geometry.Offset(size.width - borderWidth, 0f),
                            size = androidx.compose.ui.geometry.Size(borderWidth, size.height))
                        val length = size.height * panel.resizeHint
                        if (length > 0f) drawRect(edgeColor, topLeft = androidx.compose.ui.geometry.Offset(0f, (size.height - length) / 2),
                            size = androidx.compose.ui.geometry.Size(size.width, length))
                    })
                },
            ) { nodes, constraints ->
                val (w, h) = constraints.maxWidth to constraints.maxHeight
                val y = top.roundToPx().coerceAtMost(h)
                // The expanded sidebar always overlays: the terminal keeps the collapsed-rail width.
                val terminalX = closed.dp.roundToPx().coerceIn(0, w)
                val detail = nodes[0].measure(Constraints.fixed(w - terminalX, h))
                val scrim = nodes[1].measure(Constraints.fixed((w - terminalX).coerceAtLeast(0), h - y))
                val column = nodes[2].measure(Constraints(maxWidth = w, minHeight = h - y, maxHeight = h - y))
                val edge = nodes[3].measure(Constraints(maxWidth = w, maxHeight = h - y))
                layout(w, h) {
                    detail.place(terminalX, 0)
                    if (column.width > terminalX) scrim.place(terminalX, y)
                    if (column.width > 0) {
                        column.place(0, y)
                        edge.place((column.width - edge.width).coerceAtLeast(0), y)
                    }
                }
            }
        }
    }
}
