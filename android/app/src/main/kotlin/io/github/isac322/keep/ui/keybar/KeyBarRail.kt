package io.github.isac322.keep.ui.keybar

import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Backspace
import androidx.compose.material.icons.automirrored.filled.KeyboardReturn
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.DragHandle
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.KeyboardArrowLeft
import androidx.compose.material.icons.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.OpenWith
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.Mono
import io.github.isac322.keep.ui.keepClickable
import io.github.isac322.keep.ui.sidebar.LocalListGestureTarget
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.math.abs
import kotlin.math.roundToInt

private const val HoldMillis = 400L
private const val RepeatMillis = 50L

private val Escape = KeyBarAction.Named(KeyBarNamedKey.Escape)
private val ShiftTab = KeyBarAction.Named(KeyBarNamedKey.Tab, shift = true)
private val Enter = KeyBarAction.Named(KeyBarNamedKey.Enter)
private val Interrupt = KeyBarAction.Char("c", ctrl = true)
private val Keyboard = KeyBarAction.App(KeyBarAppAction.Keyboard)
private val Backspace = KeyBarAction.Named(KeyBarNamedKey.Backspace)
private val Arrows = listOf(KeyBarNamedKey.Up, KeyBarNamedKey.Right, KeyBarNamedKey.Down, KeyBarNamedKey.Left)
    .map { KeyBarAction.Named(it) }
private val CoverCaps = listOf(Escape, ShiftTab, Interrupt)
private val Shortcuts = listOf(
    Interrupt, KeyBarAction.Char("l", ctrl = true), KeyBarAction.Char("r", ctrl = true),
    KeyBarAction.Char("d", ctrl = true), KeyBarAction.Char("z", ctrl = true), KeyBarAction.Char("w", ctrl = true),
    KeyBarAction.Named(KeyBarNamedKey.Home), KeyBarAction.Named(KeyBarNamedKey.End),
    KeyBarAction.Named(KeyBarNamedKey.PageUp), KeyBarAction.Named(KeyBarNamedKey.PageDown), ShiftTab,
    KeyBarAction.Latch(KeyBarModifier.Alt), KeyBarAction.App(KeyBarAppAction.AttachImage),
)

internal object RailKeyBar : KeyBarLayoutSpec {
    @Composable
    override fun TerminalTrailing(ctx: KeyBarContext) {
        if (!ctx.wide) return
        val ctrl = rememberRailLatch(ctx.c.ctrlLatched)
        val alt = rememberRailLatch(ctx.c.altLatched)
        val send = railSender(ctx, ctrl, alt)
        val border = K.border
        BoxWithConstraints(
            Modifier.fillMaxHeight().width(56.dp).background(K.chrome).drawBehind {
                drawLine(border, Offset(0.5.dp.toPx(), 0f), Offset(0.5.dp.toPx(), size.height), 1.dp.toPx())
            },
        ) {
            val tall = maxHeight >= 500.dp
            Column(
                Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = 4.dp, vertical = 5.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                RailKey(Keyboard, send)
                RailKey(Escape, send)
                RailModifierKey(KeyBarModifier.Ctrl, ctrl)
                RailKey(ShiftTab, send)
                RailKey(Enter, send)
                RailKey(Interrupt, send)
                RailKey(KeyBarAction.Char("/"), send)
                RailModifierKey(KeyBarModifier.Alt, alt)
                RailMore(ctx, send, cover = false)
                if (tall) RailKey(Backspace, send, repeat = true)
                for (arrow in Arrows) RailKey(arrow, send, repeat = true)
            }
        }
    }

    @Composable
    override fun BoxScope.TerminalOverlay(ctx: KeyBarContext) {
        if (ctx.wide) return
        val state = ctx.shared.get(RailKeyBar) { RailOverlayState() }
        var corner by state.corner
        val ctrl = rememberRailLatch(ctx.c.ctrlLatched)
        val send = railSender(ctx, ctrl)
        val density = LocalDensity.current
        val gestureTarget = LocalListGestureTarget.current
        BoxWithConstraints(Modifier.matchParentSize().clipToBounds(), contentAlignment = AbsoluteAlignment.TopLeft) {
            val compact = maxHeight < 124.dp && maxWidth >= 322.dp
            val panelWidth = if (compact) 311.dp else 158.dp
            val panelHeight = if (compact) 56.dp else 107.dp
            val paddingX = minOf(10.dp, ((maxWidth - panelWidth) / 2).coerceAtLeast(0.dp))
            val paddingY = minOf(7.dp, ((maxHeight - panelHeight) / 2).coerceAtLeast(0.dp))
            val low = with(density) { Offset(paddingX.toPx(), paddingY.toPx()) }
            val high = with(density) {
                Offset((maxWidth - panelWidth - paddingX).coerceAtLeast(paddingX).toPx(),
                    (maxHeight - panelHeight - paddingY).coerceAtLeast(paddingY).toPx())
            }
            val resting = Offset(if (corner.right) high.x else low.x, if (corner.bottom) high.y else low.y)
            var drag by remember { mutableStateOf<Offset?>(null) }
            val position = drag ?: resting
            val currentPosition by rememberUpdatedState(position)
            val modifier = Modifier.absoluteOffset { IntOffset(position.x.roundToInt(), position.y.roundToInt()) }
            var gripping by remember { mutableStateOf(false) }
            val grip = Modifier.pointerInput(low, high, gestureTarget, state) {
                awaitEachGesture {
                    val down = awaitFirstDown()
                    if (gestureTarget?.keyBarClaimsPointer == true) return@awaitEachGesture
                    down.consume()
                    gestureTarget?.keyBarClaimsPointer = true
                    gripping = true
                    try {
                        while (true) {
                            val event = awaitPointerEvent()
                            val change = event.changes.firstOrNull { it.id == down.id } ?: break
                            if (change.isConsumed || event.changes.any { it.id != down.id && it.pressed }) break
                            val delta = change.positionChange()
                            change.consume()
                            if (delta != Offset.Zero) {
                                val next = (drag ?: currentPosition) + delta
                                drag = Offset(next.x.coerceIn(low.x, high.x), next.y.coerceIn(low.y, high.y))
                            }
                            if (!change.pressed) {
                                val end = drag ?: break
                                val right = if (low.x == high.x) corner.right else end.x >= (low.x + high.x) / 2
                                val bottom = if (low.y == high.y) corner.bottom else end.y >= (low.y + high.y) / 2
                                corner = RailCorner.entries.first { it.right == right && it.bottom == bottom }
                                break
                            }
                        }
                    } finally {
                        drag = null
                        gripping = false
                        gestureTarget?.keyBarClaimsPointer = false
                    }
                }
            }
            val caps: @Composable () -> Unit = {
                for (action in CoverCaps) RailKey(action, send, cover = true)
            }
            val stick: @Composable () -> Unit = {
                RailMore(ctx, send, cover = true)
                RailGrip(corner, gripping, grip) { corner = it }
                RailJoystick(ctrl, send)
            }
            if (compact) {
                Row(modifier, Arrangement.spacedBy(3.dp), Alignment.Bottom) { caps(); stick() }
            } else {
                Column(modifier, Arrangement.spacedBy(3.dp), Alignment.End) {
                    Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) { caps() }
                    Row(horizontalArrangement = Arrangement.spacedBy(3.dp), verticalAlignment = Alignment.Bottom) { stick() }
                }
            }
        }
    }
}

private enum class RailCorner(val right: Boolean, val bottom: Boolean, val label: Int) {
    TopLeft(false, false, R.string.kbd_top_left),
    TopRight(true, false, R.string.kbd_top_right),
    BottomLeft(false, true, R.string.kbd_bottom_left),
    BottomRight(true, true, R.string.kbd_bottom_right),
}

private class RailOverlayState {
    val corner = mutableStateOf(RailCorner.BottomRight)
}

private class RailLatch(val flow: MutableStateFlow<Boolean>) {
    var locked by mutableStateOf(false)
        private set

    fun toggle() {
        if (locked) unlock() else flow.value = !flow.value
    }

    fun hold(oneShotFirst: Boolean) {
        if (locked) {
            unlock()
        } else {
            locked = !oneShotFirst || flow.value
            flow.value = true
        }
    }

    fun unlock() {
        if (locked) {
            locked = false
            flow.value = false
        }
    }

    fun rearm() {
        if (locked) flow.value = true
    }
}

@Composable
private fun rememberRailLatch(flow: MutableStateFlow<Boolean>): RailLatch {
    val latch = remember(flow) { RailLatch(flow) }
    LaunchedEffect(latch) { flow.collect { if (!it) latch.rearm() } }
    DisposableEffect(latch) { onDispose { latch.unlock() } }
    return latch
}

@Composable
private fun railSender(ctx: KeyBarContext, ctrl: RailLatch, alt: RailLatch? = null): (KeyBarAction) -> Unit {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    return { action ->
        haptic.performHapticFeedback(HapticFeedbackType.VirtualKey)
        if (alt != null && action is KeyBarAction.Latch && action.modifier == KeyBarModifier.Alt) alt.toggle()
        else ctx.c.dispatchKeyBarAction(action, context, ctx.onAttachImage, ctx.toast)
        ctrl.rearm()
        alt?.rearm()
    }
}

@Composable
private fun RailModifierKey(modifier: KeyBarModifier, latch: RailLatch) {
    val haptic = LocalHapticFeedback.current
    val action = KeyBarAction.Latch(modifier)
    val active by latch.flow.collectAsState()
    val hold = { latch.hold(oneShotFirst = false); haptic.performHapticFeedback(HapticFeedbackType.LongPress) }
    RailTile(
        label = actionName(action, compact = true),
        description = actionName(action),
        status = latchStatus(active, latch.locked),
        active = active,
        locked = latch.locked,
        onLong = hold,
        onTap = { latch.toggle(); haptic.performHapticFeedback(HapticFeedbackType.VirtualKey) },
    )
}

@Composable
private fun latchStatus(active: Boolean, locked: Boolean): String = stringResource(
    when {
        locked -> R.string.kbd_locked
        active -> R.string.kb_latched
        else -> R.string.kb_unlatched
    },
)

@Composable
private fun RailKey(action: KeyBarAction, send: (KeyBarAction) -> Unit, cover: Boolean = false, repeat: Boolean = false) {
    RailTile(
        label = actionName(action, compact = true),
        description = actionName(action),
        icon = when (action) {
            Keyboard -> Icons.Default.Keyboard
            Enter -> Icons.AutoMirrored.Filled.KeyboardReturn
            Backspace -> Icons.AutoMirrored.Filled.Backspace
            else -> directionIcon((action as? KeyBarAction.Named)?.key)
        },
        cover = cover,
        repeat = repeat,
        onTap = { send(action) },
    )
}

@Composable
private fun RailMore(ctx: KeyBarContext, send: (KeyBarAction) -> Unit, cover: Boolean) {
    var open by remember { mutableStateOf(false) }
    Box {
        RailTile(
            label = "",
            description = stringResource(R.string.kb_more_keys),
            icon = Icons.Default.MoreHoriz,
            cover = cover,
            onTap = { open = true },
        )
        DropdownMenu(expanded = open, onDismissRequest = { open = false }, containerColor = K.popover) {
            if (cover) {
                DropdownMenuItem(text = { Text(actionName(Keyboard)) }, onClick = { open = false; send(Keyboard) })
            }
            for (action in Shortcuts) {
                DropdownMenuItem(text = { Text(actionName(action)) }, onClick = { open = false; send(action) })
            }
            DropdownMenuItem(text = { Text(stringResource(R.string.kb_edit)) }, onClick = { open = false; ctx.onEdit() })
        }
    }
}

@Composable
private fun RailGrip(corner: RailCorner, pressed: Boolean, drag: Modifier, onMove: (RailCorner) -> Unit) {
    val description = stringResource(R.string.kbd_grip)
    val location = stringResource(corner.label)
    val moves = RailCorner.entries.filter { it != corner }.map { target ->
        CustomAccessibilityAction(stringResource(target.label)) { onMove(target); true }
    }
    Box(
        Modifier.size(48.dp).railFace(CircleShape, cover = true, pressed = pressed).then(drag).semantics {
            contentDescription = description
            stateDescription = location
            customActions = moves
        },
        contentAlignment = Alignment.Center,
    ) {
        Icon(Icons.Default.DragHandle, null, tint = K.muted, modifier = Modifier.size(18.dp))
    }
}

@Composable
private fun RailTile(
    label: String,
    description: String,
    icon: ImageVector? = null,
    cover: Boolean = false,
    repeat: Boolean = false,
    active: Boolean = false,
    locked: Boolean = false,
    status: String? = null,
    onLong: (() -> Unit)? = null,
    onTap: () -> Unit,
) {
    var pressed by remember { mutableStateOf(false) }
    val tap by rememberUpdatedState(onTap)
    val face = if (cover) CircleShape else RoundedCornerShape(11.dp)
    val size = if (cover) Modifier.size(48.dp) else Modifier.fillMaxWidth().height(48.dp)
    val longLabel = if (onLong != null) stringResource(R.string.kbd_hold_modifier) else null
    val interaction = if (repeat) {
        Modifier.semantics {
            role = Role.Button
            onClick { tap(); true }
        }.pointerInput(Unit) {
            awaitEachGesture {
                awaitFirstDown()
                pressed = true
                try {
                    var delay = HoldMillis
                    var repeated = false
                    while (true) {
                        var ended = false
                        val up = withTimeoutOrNull(delay) {
                            waitForUpOrCancellation().also { ended = true }
                        }
                        if (ended) {
                            if (up != null) {
                                up.consume()
                                if (!repeated) tap()
                            }
                            break
                        }
                        tap()
                        repeated = true
                        delay = RepeatMillis
                    }
                } finally {
                    pressed = false
                }
            }
        }
    } else Modifier.keepClickable(longLabel = longLabel, onLong = onLong, onClick = onTap)
    Box(
        size.railFace(face, cover, pressed, active, locked).then(interaction).semantics {
            contentDescription = description
            if (status != null) stateDescription = status
        },
        contentAlignment = Alignment.Center,
    ) {
        val color = if (locked) K.canvas else if (active) K.accentText else K.fg
        if (icon != null) Icon(icon, null, Modifier.size(20.dp), tint = color)
        else Text(label, Modifier.clearAndSetSemantics {}, color = color, fontFamily = Mono, fontSize = 13.sp,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (locked) LockMark(color)
    }
}

@Composable
private fun RailJoystick(ctrl: RailLatch, send: (KeyBarAction) -> Unit) {
    val active by ctrl.flow.collectAsState()
    val gestureTarget = LocalListGestureTarget.current
    val status = latchStatus(active, ctrl.locked)
    val description = stringResource(R.string.kbd_joystick)
    val holdLabel = stringResource(R.string.kbd_hold_ctrl)
    val haptic = LocalHapticFeedback.current
    val fire by rememberUpdatedState(send)
    val hold = { ctrl.hold(oneShotFirst = true); haptic.performHapticFeedback(HapticFeedbackType.LongPress) }
    val holdCtrl by rememberUpdatedState(hold)
    val arrows = Arrows.map { arrow ->
        CustomAccessibilityAction(actionName(arrow)) { send(arrow); true }
    }
    var pressed by remember { mutableStateOf(false) }
    var direction by remember { mutableStateOf<KeyBarAction.Named?>(null) }
    Box(
        Modifier.size(56.dp).railFace(CircleShape, cover = true, pressed = pressed, active = active, locked = ctrl.locked)
            .semantics {
                role = Role.Button
                contentDescription = description
                stateDescription = status
                onClick { send(Enter); true }
                onLongClick(holdLabel) { hold(); true }
                customActions = arrows
            }
            .pointerInput(ctrl, gestureTarget) {
                val threshold = 13.dp.toPx()
                awaitEachGesture {
                    val down = awaitFirstDown()
                    if (gestureTarget?.keyBarClaimsPointer == true) return@awaitEachGesture
                    down.consume()
                    gestureTarget?.keyBarClaimsPointer = true
                    pressed = true
                    var deadline: Long? = down.uptimeMillis + HoldMillis
                    var moved = false
                    var held = false
                    var repeated = false
                    try {
                        while (true) {
                            val at = deadline
                            val event = if (at == null) awaitPointerEvent() else {
                                withTimeoutOrNull((at - SystemClock.uptimeMillis()).coerceAtLeast(1)) {
                                    awaitPointerEvent()
                                }
                            }
                            if (event == null) {
                                val key = direction
                                if (key == null) {
                                    holdCtrl()
                                    held = true
                                    deadline = null
                                } else {
                                    fire(key)
                                    repeated = true
                                    deadline = SystemClock.uptimeMillis() + RepeatMillis
                                }
                                continue
                            }
                            val change = event.changes.firstOrNull { it.id == down.id } ?: break
                            if (change.isConsumed || event.changes.any { it.id != down.id && it.pressed }) break
                            change.consume()
                            val delta = change.position - down.position
                            val next = if (delta.getDistance() >= threshold) {
                                Arrows[if (abs(delta.x) > abs(delta.y)) {
                                    if (delta.x > 0) 1 else 3
                                } else if (delta.y > 0) 2 else 0]
                            } else null
                            if (direction != next) {
                                moved = true
                                direction = next
                                repeated = false
                                deadline = next?.let { change.uptimeMillis + HoldMillis }
                            }
                            if (!change.pressed) {
                                if (next != null && !repeated) fire(next)
                                else if (!moved && !held) fire(Enter)
                                break
                            }
                        }
                    } finally {
                        pressed = false
                        direction = null
                        gestureTarget?.keyBarClaimsPointer = false
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        val color = if (ctrl.locked) K.canvas else if (active) K.accentText else K.fg
        Icon(directionIcon(direction?.key) ?: Icons.Default.OpenWith, null, Modifier.size(22.dp), tint = color)
        if (ctrl.locked) LockMark(color)
    }
}

private fun directionIcon(key: KeyBarNamedKey?): ImageVector? = when (key) {
    KeyBarNamedKey.Up -> Icons.Default.ArrowUpward
    KeyBarNamedKey.Right -> Icons.Default.KeyboardArrowRight
    KeyBarNamedKey.Down -> Icons.Default.ArrowDownward
    KeyBarNamedKey.Left -> Icons.Default.KeyboardArrowLeft
    else -> null
}

@Composable
private fun BoxScope.LockMark(color: Color) {
    Box(Modifier.align(Alignment.BottomCenter).padding(bottom = 5.dp).size(12.dp, 2.dp).background(color, CircleShape))
}

@Composable
private fun Modifier.railFace(
    shape: Shape,
    cover: Boolean,
    pressed: Boolean = false,
    active: Boolean = false,
    locked: Boolean = false,
): Modifier {
    val surface = if (locked) K.fg else if (cover) K.chrome else K.raised
    val overlay = if (locked) K.canvas else K.fg
    val face = clip(shape).background(surface).drawBehind {
        if (pressed) drawRect(overlay.copy(alpha = 0.10f))
    }
    return if (cover || active) face.border(1.dp, if (active) K.ring else K.border, shape) else face
}
