package io.github.isac322.keep.ui.sidebar

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.systemGestures
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.layoutId
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import io.github.isac322.keep.term.TerminalCanvasView
import io.github.isac322.keep.term.TerminalCanvasView.SidebarTouch
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.LocalKeepMotion
import kotlin.math.roundToInt

internal class ListGestureTarget {
    var bounds: Rect? = null
    var view: TerminalCanvasView? = null
}

internal val LocalListGestureTarget = staticCompositionLocalOf<ListGestureTarget?> { null }

private val listEasing = CubicBezierEasing(0.2f, 0.8f, 0.2f, 1f)

@Composable
internal fun ThreadListFrame(
    wide: Boolean,
    opened: Boolean,
    docked: Boolean,
    gesturesEnabled: Boolean,
    onOpened: (Boolean) -> Unit,
    onPin: () -> Unit,
    rail: @Composable () -> Unit,
    list: @Composable (docked: Boolean) -> Unit,
    session: @Composable () -> Unit,
) {
    val target = remember { ListGestureTarget() }
    val reduced = LocalKeepMotion.current.reduced
    val haptic = LocalHapticFeedback.current
    val insets = WindowInsets.systemGestures
    val density = LocalDensity.current
    val direction = LocalLayoutDirection.current
    val leftInset = insets.getLeft(density, direction)
    val rightInset = insets.getRight(density, direction)
    val setOpened by rememberUpdatedState(onOpened)
    val setPin by rememberUpdatedState(onPin)
    var listWidth by remember { mutableFloatStateOf(OverlayMaxDp.toFloat()) }
    var resizeUsed by remember(wide) { mutableStateOf(false) }
    var dockMenu by remember(wide) { mutableStateOf(false) }
    var settledDock by remember { mutableStateOf(docked) }
    val dockProgress = remember { Animatable(if (docked) 1f else 0f) }
    LaunchedEffect(docked, reduced) {
        if (reduced) dockProgress.snapTo(if (docked) 1f else 0f)
        else dockProgress.animateTo(if (docked) 1f else 0f, tween(300, easing = listEasing))
        settledDock = docked
    }
    val docking = wide && (docked || settledDock || dockProgress.value > 0f)
    var dragFraction by remember(wide) { mutableStateOf<Float?>(null) }
    var settleFrom by remember(wide) { mutableStateOf<Float?>(null) }
    var gestureId by remember(wide) { mutableIntStateOf(0) }
    val progress = remember(wide) { Animatable(if (opened) 1f else 0f) }
    LaunchedEffect(progress, opened, gestureId, reduced) {
        val from = settleFrom
        if (from != null) progress.snapTo(from)
        dragFraction = null
        val dest = if (opened) 1f else 0f
        progress.animateTo(dest, tween(if (reduced) 150 else 300, easing = listEasing))
        settleFrom = null
        if (!opened) resizeUsed = false
    }
    val fraction = dragFraction ?: progress.value
    val visible = docking || opened || fraction > 0f
    val swipeState by rememberUpdatedState(gesturesEnabled && !docking && !dockMenu && !progress.isRunning && settleFrom == null)
    val overlayOpen by rememberUpdatedState(opened)
    val overlayWidth by rememberUpdatedState(listWidth)
    BackHandler(enabled = opened && !docked && gesturesEnabled) { setOpened(false) }

    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
        val panelWidth = if (wide) listWidth.dp else maxWidth
        val listBackground = K.chrome
        val panelStart = if (wide) RailWidthDp.dp else 0.dp
        var frameBounds by remember { mutableStateOf<Rect?>(null) }
        CompositionLocalProvider(LocalListGestureTarget provides target) {
            Layout(
                modifier = Modifier.fillMaxSize()
                    .onGloballyPositioned { frameBounds = it.boundsInRoot() }
                    .pointerInput(wide, maxWidth, leftInset, rightInset) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                            if (!swipeState || down.position.x < leftInset || down.position.x >= size.width - rightInset) return@awaitEachGesture
                            val opening = !overlayOpen
                            val frame = frameBounds ?: return@awaitEachGesture
                            val fromTerminal = target.bounds?.contains(down.position + frame.topLeft) == true
                            val localX = down.position.x - panelStart.toPx()
                            val panelPx = overlayWidth.dp.toPx()
                            val fromList = localX >= 0f && (!wide || localX < panelPx - 12.dp.toPx() || localX >= panelPx)
                            if (opening && !fromTerminal || !opening && !fromList) return@awaitEachGesture
                            val terminal = target.view.takeIf { opening }
                            val width = if (wide) overlayWidth.dp.toPx() else size.width.toFloat()
                            val swipe = ThreadListSwipe(opening, density = this@pointerInput.density, viewConfiguration.touchSlop)
                            terminal?.sidebarTouch = SidebarTouch.PendingSwipe
                            var preview: Float? = null
                            try {
                                while (true) {
                                    val pass = if (opening || swipe.phase == SwipePhase.Locked) PointerEventPass.Initial else PointerEventPass.Main
                                    val event = awaitPointerEvent(pass)
                                    val owner = event.changes.firstOrNull { it.id == down.id } ?: break
                                    if (!owner.previousPressed && owner.pressed) continue
                                    if (terminal?.longPressStarted == true || event.changes.any { it.id != down.id && it.pressed }) break
                                    val dx = owner.position.x - down.position.x
                                    val dy = owner.position.y - down.position.y
                                    if (!owner.pressed) {
                                        if (preview != null && !owner.isConsumed) {
                                            owner.consume()
                                            if (swipe.commit(dx, dy)) setOpened(opening)
                                        }
                                        break
                                    }
                                    when (swipe.move(dx, dy, owner.isConsumed)) {
                                        SwipePhase.Abandoned -> break
                                        SwipePhase.Pending -> Unit
                                        SwipePhase.Locked -> {
                                            terminal?.sidebarTouch = SidebarTouch.Claimed
                                            owner.consume()
                                            val travel = (swipe.distance(dx) / width).coerceIn(0f, 1f)
                                            preview = if (opening) travel else 1f - travel
                                            dragFraction = preview
                                        }
                                    }
                                }
                            } finally {
                                terminal?.sidebarTouch = SidebarTouch.Idle
                                if (preview != null) {
                                    settleFrom = preview
                                    gestureId++
                                }
                            }
                        }
                    },
                content = {
                    Box(Modifier.layoutId("session").clipToBounds()) { session() }
                    if (wide) Box(Modifier.layoutId("rail").clipToBounds()) { rail() }
                    if (!docking && fraction > 0f) {
                        Box(Modifier.layoutId("scrim").background(androidx.compose.ui.graphics.Color.Black.copy(alpha = fraction * 0.12f))
                            .clickable(interactionSource = null, indication = null) { setOpened(false) })
                    }
                    if (visible) {
                        Box(Modifier.layoutId("list").clipToBounds().layout { content, constraints ->
                            val panel = content.measure(constraints)
                            val tracking = dragFraction != null || settleFrom != null
                            val slide = if (tracking) panel.width else if (reduced) 0 else 16.dp.roundToPx()
                            val shift = if (docking) 0 else -((1f - fraction) * slide).roundToInt()
                            layout(panel.width, panel.height) {
                                panel.placeWithLayer(shift, 0) { alpha = if (docking) 1f else fraction }
                            }
                        }.background(listBackground)) {
                            list(docking)
                            if (wide && !docking) {
                                OverlayResizeHandle(listWidth, resizeUsed, { resizeUsed = true }, { listWidth = it }, {
                                    dockMenu = true
                                }, { haptic.performHapticFeedback(HapticFeedbackType.LongPress) })
                            }
                        }
                    }
                },
            ) { nodes, constraints ->
                val w = constraints.maxWidth
                val h = constraints.maxHeight
                val left = panelStart.roundToPx()
                val dock = DockWidthDp.dp.roundToPx()
                val detailInset = if (wide && settledDock) dock else left
                val visualInset = if (wide) (left + (dock - left) * dockProgress.value).roundToInt() else 0
                val detail = nodes.first { it.layoutId == "session" }.measure(Constraints.fixed(w - detailInset, h))
                val railPlace = nodes.firstOrNull { it.layoutId == "rail" }?.measure(Constraints.fixed(left, h))
                val scrim = nodes.firstOrNull { it.layoutId == "scrim" }?.measure(Constraints.fixed(w - left, h))
                val panel = nodes.firstOrNull { it.layoutId == "list" }?.measure(
                    Constraints.fixed(if (docking) dock else panelWidth.roundToPx(), h),
                )
                layout(w, h) {
                    // The list moves; the PTY uses the old grid until the dock transition completes.
                    detail.place(detailInset, 0)
                    if (dockProgress.value < 1f) railPlace?.place(0, 0)
                    scrim?.place(left, 0)
                    if (docking) {
                        panel?.placeWithLayer(visualInset - dock, 0) { alpha = if (reduced) 1f else dockProgress.value }
                    } else panel?.place(left, 0)
                }
            }
        }
    }
    if (dockMenu) ThreadListDockSheet({ dockMenu = false }, onPin = {
        dockMenu = false
        setPin()
    }, onResize = {
        resizeUsed = false
        dockMenu = false
    })
}
