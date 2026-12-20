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
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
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
    internal var handleSteering by mutableStateOf(false)
    internal var handleDirection by mutableStateOf<RingKey?>(null)
    internal var ctrlLocked by mutableStateOf(false)
    internal var altLocked by mutableStateOf(false)
    internal val handleFocus = FocusRequester()

    internal fun close() { menu = null }
}

private data class RingMenu(val anchor: Offset? = null, val nextPage: Boolean = false, val keyboard: Boolean = false)
private enum class RingCommand { Tap, Repeat, Dwell, Hold }

internal enum class RingKey(val action: KeyBarAction? = null, val repeat: Boolean = false) {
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
private object RingKeys {
    val core = listOf(
        RingKey.Escape, RingKey.Ctrl, RingKey.ShiftTab, RingKey.Up, RingKey.Down,
        RingKey.Interrupt, RingKey.Paste, RingKey.Enter,
    )
    val wide = core + listOf(RingKey.Left, RingKey.Right, RingKey.Home, RingKey.End)
    val more = listOf(
        RingKey.Tab, RingKey.Alt, RingKey.Slash, RingKey.Backspace, RingKey.PageUp,
        RingKey.PageDown, RingKey.Clear, RingKey.History, RingKey.Eof, RingKey.Suspend, RingKey.Word, RingKey.Home,
    )
    val compactMore = more.subList(0, 8)
    val arrows = listOf(RingKey.Up, RingKey.Right, RingKey.Down, RingKey.Left)
}

internal object RingKeyBar : KeyBarLayoutSpec {
    @Composable
    override fun InputLeading(ctx: KeyBarContext) {
        val state = ctx.shared.get(RingStateKey) { RingKeyBarState() }
        val sidebar = LocalListGestureTarget.current
        val send = rememberRingSend(ctx, state)
        val haptic = LocalHapticFeedback.current
        val holdFeedback by rememberUpdatedState { haptic.performHapticFeedback(HapticFeedbackType.LongPress) }
        var coordinates by remember(state) { mutableStateOf<LayoutCoordinates?>(null) }
        var focused by remember(state) { mutableStateOf(false) }
        var pressed by remember(state) { mutableStateOf(false) }
        val label = stringResource(if (state.menu == null) R.string.kbr_open else R.string.kbr_close)
        val hint = stringResource(R.string.kbr_handle_hint)
        val arrows = ringArrowActions(send) { state.hasTerminal }
        fun toggle(keyboard: Boolean): Boolean {
            if (!state.hasTerminal) return false
            if (state.menu != null) state.close()
            else state.menu = RingMenu(keyboard = keyboard)
            return true
        }

        val toggleNow by rememberUpdatedState(::toggle)
        val wide by rememberUpdatedState(ctx.wide)
        Box(
            Modifier.size(48.dp)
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
                    onClick { toggle(false) }
                    stateDescription = hint
                    customActions = arrows
                }
                .clip(RoundedCornerShape(8.dp))
                .background(when {
                    state.handleSteering -> K.accent
                    pressed -> K.fg.copy(alpha = .10f)
                    else -> K.chrome
                })
                .then(if (focused) Modifier.border(1.dp, K.ring, RoundedCornerShape(8.dp)) else Modifier)
                .pointerInput(state, sidebar) {
                    var last: RingTap? = null
                    awaitEachGesture {
                        val down = awaitFirstDown(pass = PointerEventPass.Initial)
                        val previous = last
                        last = null
                        if (!state.hasTerminal || currentEvent.changes.count { it.pressed } != 1) return@awaitEachGesture
                        val origin = handlePoint(coordinates, state, down.position)
                        down.consume()
                        sidebar?.keyBarClaimsPointer = true
                        pressed = true
                        try {
                            if (origin != null && previous.matches(down, 48.dp.toPx())) {
                                val menu = RingMenu(origin)
                                state.menu = menu
                                trackRing(state, down, state.layout(this, wide, menu), heldOpen = true, send = send) { local ->
                                    handlePoint(coordinates, state, local)
                                }
                            } else {
                                last = trackHandle(state, down, send, holdFeedback)
                                if (last != null) toggleNow(false)
                            }
                        } finally {
                            pressed = false
                            sidebar?.keyBarClaimsPointer = false
                        }
                    }
                },
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                ringKeyIcon(state.handleDirection ?: RingKey.Pad) ?: Icons.Default.OpenWith,
                contentDescription = null,
                modifier = Modifier.size(22.dp),
                tint = if (state.handleSteering) K.accentFg else K.fg,
            )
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
                        last = observeTerminalTap(down)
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
                state.handleSteering = false
                state.handleDirection = null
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
        BackHandler(enabled = menu != null || state.handleSteering) {
            state.handleSteering = false
            state.handleDirection = null
            dismiss()
        }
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
                RingCommand.Tap, RingCommand.Repeat -> false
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
        if (command != RingCommand.Repeat) haptic.performHapticFeedback(HapticFeedbackType.SegmentTick)
    }
    return remember { { key, command -> send(key, command) } }
}

private val RingKeyBarState.hasTerminal: Boolean
    get() = terminalCoordinates?.isAttached == true && terminalSize.width > 0 && terminalSize.height > 0

private fun handlePoint(handle: LayoutCoordinates?, state: RingKeyBarState, local: Offset): Offset? {
    val terminal = state.terminalCoordinates
    if (terminal?.isAttached != true || handle?.isAttached != true) return null
    return terminal.localPositionOf(handle, local)
}

private data class RingTap(val position: Offset, val upAt: Long)

private fun RingTap?.matches(down: PointerInputChange, radius: Float): Boolean =
    this != null && down.uptimeMillis - upAt in 0L..300L &&
        (position - down.position).getDistanceSquared() <= radius * radius

private suspend fun AwaitPointerEventScope.observeTerminalTap(down: PointerInputChange): RingTap? {
    while (true) {
        val event = awaitPointerEvent(PointerEventPass.Initial)
        val change = event.changes.firstOrNull { it.id == down.id } ?: return null
        if (change.isConsumed) return null
        if (event.changes.any { it.id != down.id && it.pressed } ||
            change.uptimeMillis - down.uptimeMillis > 300L ||
            (change.position - down.position).getDistance() > viewConfiguration.touchSlop
        ) return null
        if (!change.pressed) return RingTap(change.position, change.uptimeMillis)
    }
}

private suspend fun AwaitPointerEventScope.trackHandle(
    state: RingKeyBarState,
    down: PointerInputChange,
    send: (RingKey, RingCommand) -> Unit,
    onHold: () -> Unit,
): RingTap? {
    val size = state.terminalSize
    val holdAt = down.uptimeMillis + viewConfiguration.longPressTimeoutMillis
    val arrows = RingArrowRepeat(this)
    var steering = false
    fun startSteering() {
        steering = true
        state.close()
        state.handleSteering = true
        onHold()
    }
    try {
        while (state.hasTerminal && state.terminalSize == size && (!steering || state.handleSteering)) {
            val event = awaitRingEvent(if (steering) arrows.repeatAt else holdAt)
            if (!state.hasTerminal || state.terminalSize != size || (steering && !state.handleSteering)) return null
            if (event == null) {
                if (steering) {
                    arrows.repeat(SystemClock.uptimeMillis())?.let { send(it, RingCommand.Repeat) }
                } else startSteering()
                continue
            }
            val change = event.takeRingChange(down) ?: return null
            val delta = change.position - down.position
            if (!change.pressed) {
                return if (!steering && change.uptimeMillis < holdAt && delta.getDistance() <= viewConfiguration.touchSlop) {
                    RingTap(change.position, change.uptimeMillis)
                } else null
            }
            if (!steering) {
                if (change.uptimeMillis >= holdAt) startSteering()
                else if (delta.getDistance() > viewConfiguration.touchSlop) return null
            }
            if (steering) {
                arrows.aim(delta, change.uptimeMillis)?.let { send(it, RingCommand.Tap) }
                state.handleDirection = arrows.direction
            }
        }
        return null
    } finally {
        state.handleSteering = false
        state.handleDirection = null
    }
}

private suspend fun AwaitPointerEventScope.awaitRingEvent(deadline: Long): PointerEvent? =
    if (deadline == Long.MAX_VALUE) awaitPointerEvent(PointerEventPass.Initial)
    else withTimeoutOrNull((deadline - SystemClock.uptimeMillis()).coerceAtLeast(1L)) {
        awaitPointerEvent(PointerEventPass.Initial)
    }

private fun PointerEvent.takeRingChange(down: PointerInputChange): PointerInputChange? {
    val change = changes.firstOrNull { it.id == down.id } ?: return null
    if (change.isConsumed) return null
    changes.forEach { it.consume() }
    return change.takeUnless { changes.any { other -> other.id != down.id && other.pressed } }
}

internal class RingArrowRepeat(density: Density) {
    private val deadZone = with(density) { 12.dp.toPx() }
    private val medium = with(density) { 34.dp.toPx() }
    private val fast = with(density) { 60.dp.toPx() }
    private var interval = 0L
    var direction: RingKey? = null
        private set
    var repeatAt = Long.MAX_VALUE
        private set

    fun aim(delta: Offset, now: Long): RingKey? {
        val distance = delta.getDistance()
        val next = when {
            !distance.isFinite() || distance < deadZone -> null
            abs(delta.x) > abs(delta.y) -> if (delta.x > 0) RingKey.Right else RingKey.Left
            else -> if (delta.y > 0) RingKey.Down else RingKey.Up
        }
        val speed = when {
            distance > fast -> 45L
            distance > medium -> 70L
            else -> 125L
        }
        val changed = next != direction
        if (changed || speed != interval) {
            // Moving farther can bring the next repeat forward, never postpone one on acceleration.
            val nextRepeat = now + speed
            repeatAt = when {
                next == null -> Long.MAX_VALUE
                !changed && speed < interval -> minOf(repeatAt, nextRepeat)
                else -> nextRepeat
            }
            direction = next
            interval = speed
        }
        return if (changed) next else null
    }

    fun repeat(now: Long): RingKey? {
        val key = direction ?: return null
        if (now < repeatAt) return null
        repeatAt = now + interval
        return key
    }
}

private suspend fun AwaitPointerEventScope.trackRing(
    state: RingKeyBarState,
    down: PointerInputChange,
    initialLayout: RingLayout,
    heldOpen: Boolean,
    send: (RingKey, RingCommand) -> Unit,
    toTerminal: (Offset) -> Offset?,
) {
    var layout = initialLayout
    var point = toTerminal(down.position) ?: run {
        state.close()
        return
    }
    var padOrigin: Offset? = null
    val arrows = RingArrowRepeat(this)
    var fired = false
    var released = false
    var moved = !heldOpen
    var deadline = Long.MAX_VALUE

    fun aim(next: Offset, time: Long) {
        point = next
        val pad = padOrigin
        if (pad != null) {
            // The origin owns this pointer until release, even outside the overlay.
            arrows.aim(point - pad, time)?.let {
                send(it, RingCommand.Tap)
                fired = true
            }
            state.direction = arrows.direction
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
            val event = awaitRingEvent(minOf(deadline, arrows.repeatAt))
            val current = state.menu ?: break
            if (!state.hasTerminal || state.terminalSize.width != layout.size.width) break
            if (state.terminalSize.height != layout.size.height) {
                // The first tap can animate the IME during the second press.
                layout = state.layout(this, layout.wide, current)
                if (padOrigin == null) {
                    state.active = null
                    deadline = Long.MAX_VALUE
                    if (event == null) continue
                }
            }
            if (event == null) {
                val target = state.active
                deadline = Long.MAX_VALUE
                when {
                    padOrigin != null -> arrows.repeat(SystemClock.uptimeMillis())?.let { send(it, RingCommand.Repeat) }
                    target == RingKey.Pad -> padOrigin = point
                    target == RingKey.Rotate -> { rotate(); fired = true }
                    target?.modifier == true -> {
                        send(target, if (heldOpen) RingCommand.Dwell else RingCommand.Hold)
                        fired = true
                    }
                    target?.repeat == true -> {
                        send(target, if (fired) RingCommand.Repeat else RingCommand.Tap)
                        fired = true
                        deadline = SystemClock.uptimeMillis() + 50
                    }
                }
                continue
            }
            val change = event.takeRingChange(down) ?: break
            val terminalPoint = toTerminal(change.position) ?: break
            val pastSlop = (change.position - down.position).getDistance() > viewConfiguration.touchSlop
            moved = moved || pastSlop
            if (change.pressed) {
                aim(terminalPoint, change.uptimeMillis)
                continue
            }
            val target = if (moved && (!heldOpen || pastSlop)) layout.hit(terminalPoint) else null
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

internal data class RingSlot(val key: RingKey, val point: Offset)

internal data class RingLayout(val slots: List<RingSlot>, val diameter: Float, val size: IntSize, val wide: Boolean) {
    fun hit(point: Offset): RingKey? {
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

private fun RingKeyBarState.layout(density: Density, wide: Boolean, menu: RingMenu): RingLayout =
    ringLayout(density, terminalSize, wide, menu.nextPage, menu.anchor)

internal fun ringLayout(
    density: Density,
    size: IntSize,
    wide: Boolean,
    nextPage: Boolean = false,
    anchor: Offset? = null,
): RingLayout = with(density) {
    if (size.width <= 0 || size.height <= 0) return RingLayout(emptyList(), 0f, size, wide)
    val entries = if (nextPage) (if (wide) RingKeys.more else RingKeys.compactMore)
        else if (wide) RingKeys.wide else RingKeys.core
    val w = size.width.toFloat()
    val h = size.height.toFloat()
    val margin = minOf(4.dp.toPx(), w / 4, h / 4)
    val d = 48.dp.toPx()
    val half = d / 2
    val padX = 28.dp.toPx()
    val padY = 17.dp.toPx()
    val radius = minOf((if (wide) 210 else 136).dp.toPx(), w / 2 - half - margin, h - d - 2 * margin)
    val angleStep = (.94 * PI / (entries.size - 1)).toFloat()
    if (radius > 0 && 2 * radius * sin(angleStep / 2) >= d) {
        val xExtent = maxOf(radius * cos((.03 * PI).toFloat()), padX) + half
        val above = radius * cos(angleStep / 2) + half
        val below = half - minOf(radius * sin((.03 * PI).toFloat()), padY)
        val x = (anchor?.x ?: w / 2).coerceIn(margin + xExtent, w - margin - xExtent)
        val y = (anchor?.y ?: (h + above - below) / 2).coerceIn(margin + above, h - margin - below)
        val slots = entries.mapIndexed { index, key ->
            val angle = (1.03 * PI).toFloat() + index * angleStep
            RingSlot(key, Offset(x + cos(angle) * radius, y + sin(angle) * radius))
        } + listOf(
            RingSlot(RingKey.Pad, Offset(x - padX, y - padY)),
            RingSlot(RingKey.Rotate, Offset(x + padX, y - padY)),
        )
        return RingLayout(slots, d, size, wide)
    }

    // Keep every key reachable on short or narrow terminal surfaces.
    val columns = entries.size / 2
    val gap = minOf(4.dp.toPx(), (w - 2 * margin) / (columns * 8), (h - 2 * margin) / 24)
    val diameter = minOf(d, (w - 2 * margin - (columns - 1) * gap) / columns, (h - 2 * margin - 2 * gap) / 3)
    val pitch = diameter + gap
    val halfWidth = (columns * pitch - gap) / 2
    val height = 3 * pitch - gap
    val left = margin + halfWidth
    val x = (anchor?.x ?: w / 2).coerceIn(left, (w - left).coerceAtLeast(left))
    val top = (anchor?.let { it.y - height } ?: (h - height) / 2)
        .coerceIn(margin, (h - height - margin).coerceAtLeast(margin))
    val slots = entries.mapIndexed { index, key ->
        RingSlot(key, Offset(x - halfWidth + (index % columns) * pitch + diameter / 2, top + (index / columns) * pitch + diameter / 2))
    } + listOf(
        RingSlot(RingKey.Pad, Offset(x - pitch / 2, top + 2 * pitch + diameter / 2)),
        RingSlot(RingKey.Rotate, Offset(x + pitch / 2, top + 2 * pitch + diameter / 2)),
    )
    RingLayout(slots, diameter, size, wide)
}

@Composable
internal fun KeyBarRingPreview(wide: Boolean, modifier: Modifier = Modifier) {
    val density = LocalDensity.current
    BoxWithConstraints(modifier.fillMaxWidth().height(if (wide) 266.dp else 192.dp)) {
        val size = IntSize(constraints.maxWidth, constraints.maxHeight)
        val layout = remember(density, size, wide) { ringLayout(density, size, wide) }
        for (slot in layout.slots) {
            RingKeyFace(slot.key, modifier = Modifier.ringSlot(slot, layout.diameter, density))
        }
    }
}

private fun Modifier.ringSlot(slot: RingSlot, diameter: Float, density: Density): Modifier =
    absoluteOffset {
        IntOffset((slot.point.x - diameter / 2).roundToInt(), (slot.point.y - diameter / 2).roundToInt())
    }.size(with(density) { diameter.toDp() })

@Composable
private fun ringArrowActions(
    send: (RingKey, RingCommand) -> Unit,
    enabled: () -> Boolean = { true },
): List<CustomAccessibilityAction> = RingKeys.arrows.map { arrow ->
    CustomAccessibilityAction(actionName(checkNotNull(arrow.action))) {
        if (!enabled()) false else {
            send(arrow, RingCommand.Tap)
            true
        }
    }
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
    val arrows = if (key == RingKey.Pad) ringArrowActions(send) else emptyList()
    var focused by remember { mutableStateOf(false) }
    val density = LocalDensity.current
    RingKeyFace(
        key = key,
        modifier = modifier.ringSlot(slot, diameter, density)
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
            },
        direction = direction,
        latched = latched,
        focused = focused,
        pressed = pressed,
    )
}

@Composable
private fun RingKeyFace(
    key: RingKey,
    modifier: Modifier,
    direction: RingKey? = null,
    latched: Boolean = false,
    focused: Boolean = false,
    pressed: Boolean = false,
) {
    Box(
        modifier.clip(CircleShape)
            .background(if (latched) K.accent else K.popover)
            .then(if (pressed) Modifier.background(K.fg.copy(alpha = .10f)) else Modifier)
            .border(1.dp, if (focused) K.ring else K.border, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        val tint = if (latched) K.accentFg else K.fg
        val icon = ringKeyIcon(if (key == RingKey.Pad) direction ?: key else key)
        if (icon != null) Icon(icon, null, Modifier.size(19.dp), tint = tint)
        else key.action?.let { action ->
            Text(actionName(action, compact = true), color = tint, fontSize = 11.sp,
                maxLines = 1, textAlign = TextAlign.Center)
        }
    }
}

private fun ringKeyIcon(key: RingKey) = when (key) {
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
