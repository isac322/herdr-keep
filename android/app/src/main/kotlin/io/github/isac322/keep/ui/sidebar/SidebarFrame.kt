package io.github.isac322.keep.ui.sidebar

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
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
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemGestures
import androidx.compose.foundation.layout.width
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
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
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
    session: @Composable (leading: SidebarLeadingAction?) -> Unit,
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
        val guide = remember { mutableStateOf<FrameGuide?>(null) }
        val viewConfig by rememberUpdatedState(LocalViewConfiguration.current)
        val haptic by rememberUpdatedState(LocalHapticFeedback.current)
        val collapse by rememberUpdatedState(onCollapsed)
        val resize by rememberUpdatedState(onResize)
        val back by rememberUpdatedState(onBack)

        BackHandler(enabled = mode == SidebarMode.FoldedSession, onBack = onBack)
        CompositionLocalProvider(LocalSidebarRegistry provides registry) {
            Box(
                Modifier.fillMaxSize().onGloballyPositioned { registry.root = it }.pointerInput(registry) {
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        val frame = latestLayout
                        if (!frame.enabled || currentEvent.hasAnotherPointer(down.id)) return@awaitEachGesture
                        val root = registry.root?.takeIf { it.isAttached } ?: return@awaitEachGesture
                        val point = root.localToRoot(down.position)
                        val origin = classifyStart(frame.mode, registry.hits, point.x, point.y)
                        if (origin == SidebarStart.Ignore) return@awaitEachGesture
                        val stillCurrent = { latestLayout === frame }
                        try {
                            when (origin) {
                                SidebarStart.Resize -> {
                                    val width = routeResize(
                                        down, frame, viewConfig.touchSlop, viewConfig.longPressTimeoutMillis, stillCurrent,
                                        onHeld = { haptic.performHapticFeedback(HapticFeedbackType.LongPress) },
                                        onPreview = { guide.value = FrameGuide.Resize(frame, it) },
                                    )
                                    if (width != null) resize(width)
                                }
                                SidebarStart.Collapse, SidebarStart.Expand, SidebarStart.Back -> {
                                    val panelDp = if (origin == SidebarStart.Back) frame.windowDp else frame.sidebarDp.toFloat()
                                    val swipe = SidebarSwipe(origin, panelDp.dp.toPx(), density, viewConfig.touchSlop, viewConfig.minimumFlingVelocity)
                                    val commit = routeSwipe(down, swipe, frame.xSign, stillCurrent) {
                                        guide.value = FrameGuide.Swipe(frame, origin, it)
                                    }
                                    if (commit) {
                                        if (origin == SidebarStart.Back) back() else collapse(origin == SidebarStart.Collapse)
                                    }
                                }
                                SidebarStart.Ignore -> Unit
                            }
                        } finally {
                            guide.value = null
                        }
                    }
                },
            ) {
                Row(Modifier.fillMaxSize()) {
                    if (mode == SidebarMode.WideOpen || mode == SidebarMode.FoldedInbox) {
                        Box(if (wide) Modifier.width(sidebarDp.dp).fillMaxHeight() else Modifier.weight(1f).fillMaxHeight()) {
                            Column(Modifier.fillMaxSize()) {
                                if (wide) SideHead({ onCollapsed(true) }, onPrevious, onNext)
                                inbox(wide)
                            }
                            if (wide) {
                                Box(Modifier.align(Alignment.CenterEnd).width(20.dp).fillMaxHeight().sidebarRegion(SidebarRegion.ResizeStrip)) {
                                    Box(Modifier.align(Alignment.CenterEnd).size(4.dp, 32.dp).background(K.muted))
                                }
                            }
                        }
                        if (wide) Box(Modifier.width(1.dp).fillMaxHeight().background(K.border))
                    }
                    // Keep one detail call site even when its siblings disappear.
                    if (mode != SidebarMode.FoldedInbox) {
                        Box(Modifier.weight(1f).fillMaxHeight()) { session(leading) }
                    }
                }
                GestureGuide(guide, layout, registry, settings.fitMode)
            }
        }
    }
}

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

private sealed interface FrameGuide {
    val layout: FrameLayout
    data class Swipe(override val layout: FrameLayout, val origin: SidebarStart, val distancePx: Float) : FrameGuide
    data class Resize(override val layout: FrameLayout, val widthDp: Int) : FrameGuide
}

@Composable
private fun BoxScope.GestureGuide(guide: State<FrameGuide?>, layout: FrameLayout, registry: SidebarRegistry, fit: FitMode) {
    when (val preview = guide.value?.takeIf { it.layout === layout }) {
        is FrameGuide.Swipe -> {
            val color = K.accentText
            val shade = K.popover.copy(alpha = 0.68f)
            Canvas(Modifier.matchParentSize()) {
                val edge = if (preview.origin == SidebarStart.Collapse) layout.sidebarDp.dp.roundToPx() - preview.distancePx else preview.distancePx
                val line = if (layout.xSign > 0f) edge else size.width - edge
                val left = if (layout.xSign > 0f) 0f else line
                drawRect(shade, topLeft = Offset(left, 0f), size = Size(edge, size.height))
                drawLine(color, Offset(line, 0f), Offset(line, size.height), strokeWidth = 2.dp.toPx())
            }
        }
        is FrameGuide.Resize -> {
            val columns = with(LocalDensity.current) {
                registry.terminalView?.let { view ->
                    if (fit == FitMode.Desktop) view.frame?.cols?.toInt()?.takeIf { it > 0 }
                    else if (view.width > 0) {
                        val canvasPx = view.width + layout.sidebarDp.dp.roundToPx() - preview.widthDp.dp.roundToPx()
                        (canvasPx / view.cellW).toInt().coerceAtLeast(10)
                    } else null
                }
            }
            Box(Modifier.offset(x = preview.widthDp.dp - 1.dp).width(2.dp).fillMaxHeight().background(K.accentText))
            Text(
                if (columns == null) stringResource(R.string.ss_resize_width, preview.widthDp)
                else stringResource(R.string.ss_resize_columns, preview.widthDp, columns),
                modifier = Modifier.offset(x = preview.widthDp.dp + 10.dp, y = 8.dp).background(K.popover).padding(horizontal = 8.dp, vertical = 4.dp),
                color = K.fg,
                fontFamily = Mono,
                fontSize = 12.sp,
            )
        }
        null -> Unit
    }
}

private suspend fun AwaitPointerEventScope.routeSwipe(
    down: PointerInputChange,
    swipe: SidebarSwipe,
    xSign: Float,
    stillCurrent: () -> Boolean,
    onPreview: (Float) -> Unit,
): Boolean {
    val tracker = VelocityTracker().apply { addPosition(down.uptimeMillis, down.position) }
    var lastX = down.position.x
    var lastHorizontalMove = down.uptimeMillis
    fun track(change: PointerInputChange) {
        for (sample in change.historical) {
            if (sample.position.x != lastX) lastHorizontalMove = sample.uptimeMillis
            lastX = sample.position.x
            tracker.addPosition(sample.uptimeMillis, sample.position)
        }
        if (change.position.x != lastX) lastHorizontalMove = change.uptimeMillis
        lastX = change.position.x
        tracker.addPosition(change.uptimeMillis, change.position)
    }
    while (true) {
        val locked = swipe.phase == SwipePhase.Locked
        val event = awaitPointerEvent(if (locked) PointerEventPass.Initial else PointerEventPass.Main)
        val owner = event.changes.firstOrNull { it.id == down.id } ?: return false
        if (!stillCurrent()) return false
        val dx = (owner.position.x - down.position.x) * xSign
        if (locked) {
            // Compose's synthetic CANCEL is an already-consumed UP at Initial.
            if (owner.isConsumed) return false
            owner.consume()
        }
        val anotherPointer = event.hasAnotherPointer(down.id)
        if (!owner.pressed) {
            if (!locked || anotherPointer) return false // UP cannot establish ownership.
            track(owner) // A one-frame flick arrives as samples on the UP itself.
            val velocity = tracker.calculateVelocity()
            return swipe.settles(dx, velocity.x * xSign, velocity.y, owner.uptimeMillis - lastHorizontalMove)
        }
        if (!owner.previousPressed) continue // Main for the same DOWN seen at Initial.
        val phase = swipe.advance(
            dx, owner.position.y - down.position.y, childConsumed = !locked && owner.isConsumed, secondPointer = anotherPointer,
        )
        if (phase == SwipePhase.Abandoned) return false
        track(owner)
        if (phase == SwipePhase.Locked) {
            if (!locked) owner.consume() // Claim the locking move after children had Main.
            onPreview(swipe.previewDistance(dx))
        }
    }
}

private suspend fun AwaitPointerEventScope.routeResize(
    down: PointerInputChange,
    layout: FrameLayout,
    touchSlopPx: Float,
    timeoutMs: Long,
    stillCurrent: () -> Boolean,
    onHeld: () -> Unit,
    onPreview: (Int) -> Unit,
): Int? {
    val xScale = layout.xSign / density
    val resize = SidebarResize(
        layout.windowDp, layout.sidebarDp, down.position.x * xScale, down.position.y / density,
        touchSlopPx / density, down.uptimeMillis + timeoutMs,
    )
    var heldAt = withTimeoutOrNull(timeoutMs) {
        var firstAfterDeadline: PointerInputChange? = null
        while (resize.phase == ResizePhase.Holding && firstAfterDeadline == null) {
            val event = awaitPointerEvent(PointerEventPass.Initial)
            val owner = event.changes.firstOrNull { it.id == down.id }
            if (!stillCurrent() || owner == null || !owner.pressed || owner.isConsumed || event.hasAnotherPointer(down.id)) {
                resize.cancel()
                break
            }
            for (sample in owner.historical) {
                if (sample.uptimeMillis >= resize.deadlineMs) break
                resize.move(sample.position.x * xScale, sample.position.y / density)
            }
            if (owner.uptimeMillis >= resize.deadlineMs) firstAfterDeadline = owner
            else resize.move(owner.position.x * xScale, owner.position.y / density)
        }
        firstAfterDeadline
    }
    if (!stillCurrent() || !resize.holdElapsed(resize.deadlineMs)) return null
    onHeld()
    onPreview(resize.widthDp)
    while (true) {
        val held = heldAt
        val owner: PointerInputChange
        if (held != null) {
            owner = held
        } else {
            val event = awaitPointerEvent(PointerEventPass.Initial)
            if (!stillCurrent()) return null
            val change = event.changes.firstOrNull { it.id == down.id } ?: return null
            if (event.hasAnotherPointer(down.id)) {
                change.consume()
                return null
            }
            owner = change
        }
        heldAt = null
        if (owner.isConsumed) return null
        owner.consume()
        val x = owner.position.x * xScale
        if (!owner.pressed) return resize.release(x)
        resize.move(x, owner.position.y / density)
        onPreview(resize.widthDp)
    }
}

private fun PointerEvent.hasAnotherPointer(owner: PointerId): Boolean =
    changes.any { it.id != owner && (it.pressed || it.previousPressed) }
