package io.github.isac322.keep.ui.keybar

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.fadeIn
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Backspace
import androidx.compose.material.icons.automirrored.filled.KeyboardReturn
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.KeyboardArrowLeft
import androidx.compose.material.icons.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.OpenWith
import androidx.compose.material.icons.filled.RotateRight
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.AwaitPointerEventScope
import androidx.compose.ui.input.pointer.PointerEvent
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.PointerInputEventHandler
import androidx.compose.ui.input.pointer.SuspendingPointerInputModifierNode
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.node.DelegatingNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.PointerInputModifierNode
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.sidebar.LocalListGestureTarget
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

private object RingStateKey

private class RingKeyBarState {
    internal var menu by mutableStateOf<RingMenu?>(null)
    internal var terminalSize by mutableStateOf(IntSize.Zero)
    internal var terminalCoordinates: LayoutCoordinates? = null
    internal var active by mutableStateOf<RingKey?>(null)
    internal var direction by mutableStateOf<RingKey?>(null)
    internal var ctrlLocked by mutableStateOf(false)
    internal var altLocked by mutableStateOf(false)
    internal val handleFocus = FocusRequester()

    internal fun close() { menu = null }
}

private data class RingMenu(val anchor: Offset, val nextPage: Boolean = false, val keyboard: Boolean = false)
private enum class RingCommand { Tap, Dwell, Hold }

private enum class RingKey(val action: KeyBarAction? = null, val repeat: Boolean = false) {
    Escape(named(KeyBarNamedKey.Escape)), Ctrl(KeyBarAction.Latch(KeyBarModifier.Ctrl)),
    ShiftTab(KeyBarAction.Named(KeyBarNamedKey.Tab, shift = true)),
    Up(named(KeyBarNamedKey.Up), true), Down(named(KeyBarNamedKey.Down), true),
    Interrupt(control("c")), Paste(KeyBarAction.App(KeyBarAppAction.Paste)), Enter(named(KeyBarNamedKey.Enter)),
    Left(named(KeyBarNamedKey.Left), true), Right(named(KeyBarNamedKey.Right), true),
    Home(named(KeyBarNamedKey.Home)), End(named(KeyBarNamedKey.End)),
    Tab(named(KeyBarNamedKey.Tab)), Alt(KeyBarAction.Latch(KeyBarModifier.Alt)),
    Slash(KeyBarAction.Char("/")), Backspace(named(KeyBarNamedKey.Backspace), true),
    PageUp(named(KeyBarNamedKey.PageUp), true), PageDown(named(KeyBarNamedKey.PageDown), true),
    Clear(control("l")), History(control("r")), Eof(control("d")), Suspend(control("z")),
    Word(control("w")), Rotate, Pad;

    val modifier get() = this == Ctrl || this == Alt
}

private fun named(key: KeyBarNamedKey) = KeyBarAction.Named(key)
private fun control(char: String) = KeyBarAction.Char(char, ctrl = true)
private val ringCore = listOf(RingKey.Escape, RingKey.Ctrl, RingKey.ShiftTab, RingKey.Up, RingKey.Down,
    RingKey.Interrupt, RingKey.Paste, RingKey.Enter)
private val ringWide = ringCore + listOf(RingKey.Left, RingKey.Right, RingKey.Home, RingKey.End)
private val ringMore = listOf(RingKey.Tab, RingKey.Alt, RingKey.Slash, RingKey.Backspace, RingKey.PageUp,
    RingKey.PageDown, RingKey.Clear, RingKey.History, RingKey.Eof, RingKey.Suspend, RingKey.Word, RingKey.Home)
private val ringArrows = listOf(RingKey.Up, RingKey.Right, RingKey.Down, RingKey.Left)
private val repeatIntervals = longArrayOf(125, 70, 45)

internal object RingKeyBar : KeyBarLayoutSpec {
    @Composable
    override fun InputLeading(ctx: KeyBarContext) {
        val state = ctx.shared.get(RingStateKey) { RingKeyBarState() }
        val density = LocalDensity.current
        val sidebar = LocalListGestureTarget.current
        val send = rememberRingSend(ctx, state)
        var coordinates by remember(state) { mutableStateOf<LayoutCoordinates?>(null) }
        var focused by remember(state) { mutableStateOf(false) }
        var pressed by remember(state) { mutableStateOf(false) }
        val label = stringResource(if (state.menu == null) R.string.kbr_open else R.string.kbr_close)
        fun toggle(keyboard: Boolean) {
            if (state.menu != null) state.close()
            else if (state.terminalSize != IntSize.Zero) {
                val width = state.terminalSize.width.toFloat()
                val x = if (keyboard) width / 2 else handlePoint(coordinates, state)?.x ?: width / 2
                state.menu = RingMenu(Offset(x, state.terminalSize.height - with(density) { 78.dp.toPx() }), keyboard = keyboard)
            }
        }

        val toggleNow by rememberUpdatedState(::toggle)
        val wide by rememberUpdatedState(ctx.wide)
        Box(
            Modifier.size(44.dp)
                .onGloballyPositioned { coordinates = it }
                .focusRequester(state.handleFocus)
                .onFocusChanged { focused = it.isFocused }
                .onPreviewKeyEvent {
                    when (it.key) {
                        Key.Enter, Key.NumPadEnter, Key.Spacebar -> {
                            if (it.type == KeyEventType.KeyUp) toggle(true)
                            true
                        }
                        Key.Escape -> (state.menu != null).also { dismiss ->
                            if (dismiss && it.type == KeyEventType.KeyDown) state.close()
                        }
                        else -> false
                    }
                }
                .focusable()
                .semantics {
                    role = Role.Button
                    contentDescription = label
                    onClick { toggle(false); true }
                }
                .clip(RoundedCornerShape(8.dp))
                .background(if (pressed) K.fg.copy(alpha = .10f) else K.chrome)
                .then(if (focused) Modifier.border(1.dp, K.ring, RoundedCornerShape(8.dp)) else Modifier)
                .pointerInput(state, sidebar) {
                    var last: RingTap? = null
                    awaitEachGesture {
                        val down = awaitFirstDown(pass = PointerEventPass.Initial)
                        val previous = last
                        last = null
                        val origin = handlePoint(coordinates, state, down.position)
                        if (origin != null && previous.matches(down, 48.dp.toPx()) &&
                            currentEvent.changes.count { it.pressed } == 1
                        ) {
                            val menu = RingMenu(origin)
                            val layout = state.layout(this, wide, menu)
                            state.menu = menu
                            down.consume()
                            sidebar?.keyBarClaimsPointer = true
                            try {
                                trackRing(state, down, layout, heldOpen = true, send = send) { local ->
                                    handlePoint(coordinates, state, local) ?: Offset.Unspecified
                                }
                            } finally {
                                sidebar?.keyBarClaimsPointer = false
                            }
                        } else {
                            down.consume()
                            sidebar?.keyBarClaimsPointer = true
                            pressed = true
                            try {
                                last = observeTap(down, owned = true)
                                if (last != null) toggleNow(false)
                            } finally {
                                pressed = false
                                sidebar?.keyBarClaimsPointer = false
                            }
                        }
                    }
                },
            contentAlignment = Alignment.Center,
        ) {
            Box(Modifier.size(32.dp, 4.dp).background(K.muted, CircleShape))
        }
    }

    @Composable
    override fun BoxScope.TerminalOverlay(ctx: KeyBarContext) {
        val state = ctx.shared.get(RingStateKey) { RingKeyBarState() }
        val sidebar = LocalListGestureTarget.current
        val density = LocalDensity.current
        val send = rememberRingSend(ctx, state)
        val wide by rememberUpdatedState(ctx.wide)
        val firstKey = remember(state) { FocusRequester() }
        val touch = remember(state, sidebar) {
            RingTouchElement {
                var last: RingTap? = null
                awaitEachGesture {
                    val down = awaitFirstDown(pass = PointerEventPass.Initial)
                    val previous = last
                    last = null
                    if (currentEvent.changes.count { it.pressed } != 1) return@awaitEachGesture
                    val open = state.menu
                    val heldOpen = open == null && previous.matches(down, 48.dp.toPx())
                    if (open == null && !heldOpen) {
                        last = observeTap(down, owned = false)
                    } else {
                        val menu = open ?: RingMenu(down.position)
                        val layout = state.layout(this, wide, menu)
                        if (!heldOpen && layout.hit(down.position) == null) {
                            // Dismiss without taking the tap, scroll or selection from the terminal.
                            state.close()
                            return@awaitEachGesture
                        }
                        if (heldOpen) state.menu = menu
                        down.consume()
                        sidebar?.keyBarClaimsPointer = true
                        try {
                            trackRing(state, down, layout, heldOpen, send) { it }
                        } finally {
                            sidebar?.keyBarClaimsPointer = false
                        }
                    }
                }
            }
        }

        DisposableEffect(state, ctx.c) {
            onDispose {
                state.close()
                state.terminalCoordinates = null
                state.terminalSize = IntSize.Zero
                if (state.ctrlLocked) ctx.c.ctrlLatched.value = false
                if (state.altLocked) ctx.c.altLatched.value = false
                state.ctrlLocked = false
                state.altLocked = false
            }
        }
        val c = ctx.c
        LaunchedEffect(state.ctrlLocked, c) {
            if (state.ctrlLocked) c.ctrlLatched.collect { if (!it && state.ctrlLocked) c.ctrlLatched.value = true }
        }
        LaunchedEffect(state.altLocked, c) {
            if (state.altLocked) c.altLatched.collect { if (!it && state.altLocked) c.altLatched.value = true }
        }

        fun dismiss() {
            if (state.menu?.keyboard == true) state.handleFocus.requestFocus()
            state.close()
        }

        val menu = state.menu
        val ctrl by c.ctrlLatched.collectAsState()
        val alt by c.altLatched.collectAsState()
        val motion = LocalKeepMotion.current
        BackHandler(enabled = menu != null) { dismiss() }
        Box(Modifier.matchParentSize().onGloballyPositioned {
            state.terminalCoordinates = it
            state.terminalSize = it.size
        }.then(touch)) {
            AnimatedVisibility(
                visible = menu != null,
                modifier = Modifier.matchParentSize(),
                enter = fadeIn(motion.timing(170)),
                exit = ExitTransition.None,
            ) {
                if (menu != null) {
                    val size = state.terminalSize
                    val layout = remember(size, menu, density, ctx.wide) { state.layout(density, ctx.wide, menu) }
                    LaunchedEffect(menu.keyboard, menu.nextPage) {
                        if (menu.keyboard) firstKey.requestFocus()
                    }
                    Box(Modifier.fillMaxSize()) {
                        for ((index, slot) in layout.slots.withIndex()) {
                            val key = slot.key
                            RingButton(
                                slot, layout.diameter, state.active == key, state.direction,
                                latched = key == RingKey.Ctrl && ctrl || key == RingKey.Alt && alt,
                                locked = key == RingKey.Ctrl && state.ctrlLocked || key == RingKey.Alt && state.altLocked,
                                modifier = if (index == 0) Modifier.focusRequester(firstKey) else Modifier,
                                onActivate = {
                                    when {
                                        key == RingKey.Rotate -> state.menu = menu.copy(nextPage = !menu.nextPage)
                                        key.modifier -> send(key, RingCommand.Tap)
                                        key != RingKey.Pad -> { send(key, RingCommand.Tap); dismiss() }
                                    }
                                },
                                onDismiss = ::dismiss,
                                send = send,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun rememberRingSend(ctx: KeyBarContext, state: RingKeyBarState): (RingKey, RingCommand) -> Unit {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val send by rememberUpdatedState<(RingKey, RingCommand) -> Unit> { key, command ->
        val c = ctx.c
        val action = key.action
        if (action is KeyBarAction.Latch) {
            val ctrl = action.modifier == KeyBarModifier.Ctrl
            val flow = if (ctrl) c.ctrlLatched else c.altLatched
            val wasLocked = if (ctrl) state.ctrlLocked else state.altLocked
            val lock = when (command) {
                RingCommand.Tap -> false
                RingCommand.Dwell -> wasLocked
                RingCommand.Hold -> !wasLocked
            }
            if (ctrl) state.ctrlLocked = lock else state.altLocked = lock
            flow.value = lock || command == RingCommand.Dwell || (command == RingCommand.Tap && !flow.value)
        } else if (action != null) {
            c.dispatchKeyBarAction(action, context, ctx.onAttachImage, ctx.toast)
            if (state.ctrlLocked) c.ctrlLatched.value = true
            if (state.altLocked) c.altLatched.value = true
        }
        haptic.performHapticFeedback(HapticFeedbackType.SegmentTick)
    }
    return remember { { key, command -> send(key, command) } }
}

private fun handlePoint(
    handle: LayoutCoordinates?,
    state: RingKeyBarState,
    local: Offset? = null,
): Offset? {
    val terminal = state.terminalCoordinates
    if (terminal?.isAttached != true || handle?.isAttached != true) return null
    val point = local ?: Offset(handle.size.width / 2f, handle.size.height / 2f)
    return terminal.localPositionOf(handle, point)
}

private data class RingTap(val position: Offset, val upAt: Long)

private fun RingTap?.matches(down: PointerInputChange, radius: Float): Boolean =
    this != null && down.uptimeMillis - upAt in 0L..300L &&
        (position - down.position).getDistanceSquared() <= radius * radius

private suspend fun AwaitPointerEventScope.observeTap(down: PointerInputChange, owned: Boolean): RingTap? {
    while (true) {
        val event = awaitPointerEvent(PointerEventPass.Initial)
        val change = event.changes.firstOrNull { it.id == down.id } ?: return null
        if (change.isConsumed) return null
        if (owned) event.changes.forEach { it.consume() }
        if (event.changes.any { it.id != down.id && it.pressed } ||
            change.uptimeMillis - down.uptimeMillis > 300L ||
            (change.position - down.position).getDistance() > viewConfiguration.touchSlop
        ) return null
        if (!change.pressed) return RingTap(change.position, change.uptimeMillis)
    }
}

private suspend fun AwaitPointerEventScope.trackRing(
    state: RingKeyBarState,
    down: PointerInputChange,
    initialLayout: RingLayout,
    heldOpen: Boolean,
    send: (RingKey, RingCommand) -> Unit,
    toTerminal: (Offset) -> Offset,
) {
    var layout = initialLayout
    var point = toTerminal(down.position)
    var padOrigin: Offset? = null
    var interval = 0L
    var fired = false
    var released = false
    var moved = !heldOpen
    var deadline = Long.MAX_VALUE

    fun aim(next: Offset, time: Long) {
        point = next
        val pad = padOrigin
        if (pad != null) {
            val delta = point - pad
            val distance = delta.getDistance()
            val direction = if (!layout.contains(point) || distance < 12.dp.toPx()) null else
                if (abs(delta.x) > abs(delta.y)) {
                    if (delta.x > 0f) RingKey.Right else RingKey.Left
                } else if (delta.y > 0f) RingKey.Down else RingKey.Up
            val speed = repeatIntervals[when {
                distance > 60.dp.toPx() -> 2
                distance > 34.dp.toPx() -> 1
                else -> 0
            }]
            if (direction != state.direction || speed != interval) {
                if (direction != null && direction != state.direction) {
                    send(direction, RingCommand.Tap)
                    fired = true
                }
                state.direction = direction
                interval = speed
                deadline = if (direction == null) Long.MAX_VALUE else time + speed
            }
            return
        }
        val target = if (moved) layout.hit(point) else null
        if (target == state.active) return
        state.active = target
        fired = false
        deadline = when {
            target == RingKey.Pad && heldOpen -> time + 180
            target == RingKey.Pad -> { padOrigin = point; Long.MAX_VALUE }
            target == RingKey.Rotate && heldOpen -> time + 240
            target?.modifier == true -> time + if (heldOpen) 200L else viewConfiguration.longPressTimeoutMillis
            target?.repeat == true -> time + 400
            else -> Long.MAX_VALUE
        }
    }

    fun rotate() {
        val menu = state.menu ?: return
        val next = menu.copy(nextPage = !menu.nextPage)
        state.menu = next
        layout = state.layout(this, layout.wide, next)
    }

    try {
        aim(point, down.uptimeMillis)
        while (state.menu != null) {
            val event = if (deadline == Long.MAX_VALUE) awaitPointerEvent(PointerEventPass.Initial)
            else withTimeoutOrNull((deadline - SystemClock.uptimeMillis()).coerceAtLeast(1L)) {
                awaitPointerEvent(PointerEventPass.Initial)
            }
            if (state.menu == null || state.terminalSize != layout.size) break
            if (event == null) {
                val target = state.active
                val direction = state.direction
                deadline = Long.MAX_VALUE
                when {
                    direction != null -> {
                        send(direction, RingCommand.Tap)
                        deadline = SystemClock.uptimeMillis() + interval
                    }
                    target == RingKey.Pad -> padOrigin = point
                    target == RingKey.Rotate -> { rotate(); fired = true }
                    target?.modifier == true -> {
                        send(target, if (heldOpen) RingCommand.Dwell else RingCommand.Hold)
                        fired = true
                    }
                    target?.repeat == true -> {
                        send(target, RingCommand.Tap)
                        fired = true
                        deadline = SystemClock.uptimeMillis() + 50
                    }
                }
                continue
            }
            val change = event.changes.firstOrNull { it.id == down.id } ?: break
            if (change.isConsumed) break
            event.changes.forEach { it.consume() }
            if (event.changes.any { it.id != down.id && it.pressed }) break
            moved = moved || (change.position - down.position).getDistance() > viewConfiguration.touchSlop
            if (change.pressed) {
                aim(toTerminal(change.position), change.uptimeMillis)
                continue
            }
            val atOrigin = heldOpen && (change.position - down.position).getDistance() <= viewConfiguration.touchSlop
            val target = if (moved && !atOrigin) layout.hit(toTerminal(change.position)) else null
            when {
                padOrigin != null -> if (fired || heldOpen) state.close()
                target == RingKey.Rotate -> if (!fired || target != state.active) rotate()
                target?.modifier == true -> if (!fired || target != state.active) send(target, RingCommand.Tap)
                target?.action != null -> {
                    if (!fired || target != state.active) send(target, RingCommand.Tap)
                    state.close()
                }
                else -> state.close()
            }
            released = true
            return
        }
    } finally {
        if (!released) state.close()
        state.active = null
        state.direction = null
    }
}

private data class RingSlot(val key: RingKey, val point: Offset)

private data class RingLayout(val slots: List<RingSlot>, val diameter: Float, val size: IntSize, val wide: Boolean) {
    fun contains(point: Offset): Boolean =
        point.x >= 0 && point.x < size.width && point.y >= 0 && point.y < size.height

    fun hit(point: Offset): RingKey? {
        if (!contains(point)) return null
        var best: RingKey? = null
        var limit = diameter * diameter / 4
        for ((key, center) in slots) {
            val distance = (point - center).getDistanceSquared()
            if (distance <= limit) {
                best = key
                limit = distance
            }
        }
        return best
    }
}

private fun RingKeyBarState.layout(density: Density, wide: Boolean, menu: RingMenu): RingLayout = with(density) {
    val entries = if (menu.nextPage) (if (wide) ringMore else ringMore.subList(0, 8))
        else if (wide) ringWide else ringCore
    val size = terminalSize
    val w = size.width.toFloat()
    val h = size.height.toFloat()
    val d = 44.dp.toPx()
    val radius = minOf((if (wide) 174 else 123).dp.toPx(), w / 2 - 26.dp.toPx(), h - 70.dp.toPx())
    if (radius > 0 && 2 * radius * sin((.47 * PI / (entries.size - 1)).toFloat()) >= d) {
        val x = menu.anchor.x.coerceIn(radius + d / 2, w - radius - d / 2)
        val y = menu.anchor.y.coerceIn(radius + d / 2, h - d / 2)
        val slots = entries.mapIndexed { index, key ->
            val angle = (PI * (1.03 + index * .94 / (entries.size - 1))).toFloat()
            RingSlot(key, Offset(x + cos(angle) * radius, y + sin(angle) * radius))
        } + listOf(
            RingSlot(RingKey.Pad, Offset(x - 28.dp.toPx(), y - 17.dp.toPx())),
            RingSlot(RingKey.Rotate, Offset(x + 28.dp.toPx(), y - 17.dp.toPx())),
        )
        return RingLayout(slots, d, size, wide)
    }

    // A short terminal cannot hold the arc without overlapping keys.
    val columns = entries.size / 2
    val diameter = minOf(d, w / columns, h / 3)
    val halfWidth = diameter * columns / 2
    val x = menu.anchor.x.coerceIn(halfWidth, (w - halfWidth).coerceAtLeast(halfWidth))
    val top = (menu.anchor.y - diameter * 3).coerceIn(0f, (h - diameter * 3).coerceAtLeast(0f))
    val slots = entries.mapIndexed { index, key ->
        RingSlot(key, Offset(x - halfWidth + (index % columns + .5f) * diameter, top + (index / columns + .5f) * diameter))
    } + listOf(
        RingSlot(RingKey.Pad, Offset(x - diameter * .64f, top + diameter * 2.5f)),
        RingSlot(RingKey.Rotate, Offset(x + diameter * .64f, top + diameter * 2.5f)),
    )
    RingLayout(slots, diameter, size, wide)
}

@Composable
private fun RingButton(
    slot: RingSlot,
    diameter: Float,
    pressed: Boolean,
    direction: RingKey?,
    latched: Boolean,
    locked: Boolean,
    modifier: Modifier,
    onActivate: () -> Unit,
    onDismiss: () -> Unit,
    send: (RingKey, RingCommand) -> Unit,
) {
    val key = slot.key
    val action = key.action
    val name = when (key) {
        RingKey.Pad -> stringResource(R.string.kbr_pad)
        RingKey.Rotate -> stringResource(R.string.kbr_next_page)
        else -> actionName(checkNotNull(action))
    }
    val status = when {
        locked -> stringResource(R.string.kbr_locked)
        latched -> stringResource(R.string.kbr_once)
        else -> null
    }
    val holdLabel = if (locked) stringResource(R.string.kbr_unlock) else stringResource(R.string.kbr_lock)
    val arrows = if (key == RingKey.Pad) ringArrows.map { arrow ->
        CustomAccessibilityAction(actionName(checkNotNull(arrow.action))) { send(arrow, RingCommand.Tap); true }
    } else emptyList()
    var focused by remember { mutableStateOf(false) }
    val density = LocalDensity.current
    Box(
        modifier.absoluteOffset {
            IntOffset((slot.point.x - diameter / 2).roundToInt(), (slot.point.y - diameter / 2).roundToInt())
        }.size(with(density) { diameter.toDp() })
            .onFocusChanged { focused = it.isFocused }
            .onPreviewKeyEvent { event ->
                when (event.key) {
                    Key.Escape -> {
                        if (event.type == KeyEventType.KeyDown) onDismiss()
                        true
                    }
                    Key.Enter, Key.NumPadEnter, Key.Spacebar -> if (key == RingKey.Pad) false else {
                        if (event.type == KeyEventType.KeyUp) onActivate()
                        true
                    }
                    else -> {
                        val arrow = if (key != RingKey.Pad) null else when (event.key) {
                            Key.DirectionUp -> RingKey.Up
                            Key.DirectionRight -> RingKey.Right
                            Key.DirectionDown -> RingKey.Down
                            Key.DirectionLeft -> RingKey.Left
                            else -> null
                        }
                        if (arrow != null && event.type == KeyEventType.KeyDown) send(arrow, RingCommand.Tap)
                        arrow != null
                    }
                }
            }
            .focusable()
            .semantics {
                role = Role.Button
                contentDescription = name
                if (status != null) stateDescription = status
                if (key != RingKey.Pad) onClick { onActivate(); true }
                if (key.modifier) onLongClick(holdLabel) { send(key, RingCommand.Hold); true }
                if (arrows.isNotEmpty()) customActions = arrows
            }
            .clip(CircleShape)
            .background(if (latched) K.accent else K.popover)
            .then(if (pressed) Modifier.background(K.fg.copy(alpha = .10f)) else Modifier)
            .border(1.dp, if (focused) K.ring else K.border, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        val tint = if (latched) K.accentFg else K.fg
        val icon = when (if (key == RingKey.Pad) direction ?: key else key) {
            RingKey.Rotate -> Icons.Default.RotateRight
            RingKey.Pad -> Icons.Default.OpenWith
            RingKey.Up -> Icons.Default.ArrowUpward
            RingKey.Down -> Icons.Default.ArrowDownward
            RingKey.Left -> Icons.Default.KeyboardArrowLeft
            RingKey.Right -> Icons.Default.KeyboardArrowRight
            RingKey.Backspace -> Icons.AutoMirrored.Filled.Backspace
            RingKey.Enter -> Icons.AutoMirrored.Filled.KeyboardReturn
            else -> null
        }
        if (icon != null) Icon(icon, null, Modifier.size(19.dp), tint = tint)
        else if (action != null) {
            Text(actionName(action, compact = true), color = tint, fontSize = 11.sp,
                maxLines = 1, textAlign = TextAlign.Center)
        }
    }
}

// Hit-test the overlay and the AndroidView together. Initial pass lets the ring consume a
// confirmed second down before pointer interop dispatches it; the observed first tap is untouched.
private data class RingTouchElement(val handler: PointerInputEventHandler) : ModifierNodeElement<RingTouchNode>() {
    override fun create() = RingTouchNode(handler)
    override fun update(node: RingTouchNode) {
        node.update(handler)
    }
}

@OptIn(ExperimentalComposeUiApi::class)
private class RingTouchNode(handler: PointerInputEventHandler) : DelegatingNode(), PointerInputModifierNode {
    private val listener = delegate(SuspendingPointerInputModifierNode(handler))

    fun update(handler: PointerInputEventHandler) {
        listener.pointerInputEventHandler = handler
    }

    override fun sharePointerInputWithSiblings() = true
    override fun onPointerEvent(pointerEvent: PointerEvent, pass: PointerEventPass, bounds: IntSize) =
        listener.onPointerEvent(pointerEvent, pass, bounds)
    override fun onCancelPointerInput() = listener.onCancelPointerInput()
}
