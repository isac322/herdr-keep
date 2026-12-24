package io.github.isac322.keep.ui.keybar

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.animation.Crossfade
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Backspace
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.KeyboardReturn
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.DragHandle
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.SportsEsports
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.term.TerminalController
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.Mono
import io.github.isac322.keep.ui.ThreadSheet
import io.github.isac322.keep.ui.keepClickable
import io.github.isac322.keep.ui.sidebar.LocalListGestureTarget
import kotlin.math.roundToInt

private val PillShape = RoundedCornerShape(24.dp)
private val PadKeyShape = RoundedCornerShape(8.dp)
private val PillHeight = 48.dp
private val PillMin = 40.dp
private val KeyMin = 44.dp
private val KeyMax = 64.dp

private fun named(key: KeyBarNamedKey, shift: Boolean = false) = KeyBarAction.Named(key, shift = shift)
private fun chord(letter: String) = KeyBarAction.Char(letter, ctrl = true)

internal enum class PillKey(
    val action: KeyBarAction? = null,
    val icon: ImageVector? = null,
    val repeats: Boolean = false,
) {
    Ctrl(KeyBarAction.Latch(KeyBarModifier.Ctrl)),
    Escape(named(KeyBarNamedKey.Escape)),
    Tab(named(KeyBarNamedKey.Tab)),
    ShiftTab(named(KeyBarNamedKey.Tab, shift = true)),
    Enter(named(KeyBarNamedKey.Enter), Icons.AutoMirrored.Filled.KeyboardReturn),
    Interrupt(chord("c")),
    Pad(icon = Icons.Filled.SportsEsports),
    Paste(KeyBarAction.App(KeyBarAppAction.Paste)),
    More(icon = Icons.Filled.MoreHoriz),
    Keyboard(KeyBarAction.App(KeyBarAppAction.Keyboard), Icons.Filled.Keyboard),
    Left(named(KeyBarNamedKey.Left), Icons.AutoMirrored.Filled.KeyboardArrowLeft, repeats = true),
    Up(named(KeyBarNamedKey.Up), Icons.Filled.KeyboardArrowUp, repeats = true),
    Down(named(KeyBarNamedKey.Down), Icons.Filled.KeyboardArrowDown, repeats = true),
    Right(named(KeyBarNamedKey.Right), Icons.AutoMirrored.Filled.KeyboardArrowRight, repeats = true),
    Backspace(named(KeyBarNamedKey.Backspace), Icons.AutoMirrored.Filled.Backspace, repeats = true),
    Clear(chord("l")),
    History(chord("r")),
    Eof(chord("d")),
    Suspend(chord("z")),
    Word(chord("w")),
    Home(named(KeyBarNamedKey.Home)),
    End(named(KeyBarNamedKey.End)),
    PageUp(named(KeyBarNamedKey.PageUp)),
    PageDown(named(KeyBarNamedKey.PageDown)),
    Alt(KeyBarAction.Latch(KeyBarModifier.Alt)),
    Image(KeyBarAction.App(KeyBarAppAction.AttachImage), Icons.Filled.Image),
}

private val Shell = listOf(PillKey.Ctrl, PillKey.Escape, PillKey.Tab, PillKey.Pad, PillKey.Paste)
private val Approval = listOf(
    PillKey.Ctrl, PillKey.ShiftTab, PillKey.Escape, PillKey.Enter, PillKey.Interrupt, PillKey.Pad, PillKey.Paste,
)
private val WideArrows = listOf(PillKey.Left, PillKey.Up, PillKey.Down, PillKey.Right)
private val Shortcuts = listOf(
    PillKey.Interrupt, PillKey.Clear, PillKey.History, PillKey.Eof, PillKey.Suspend, PillKey.Word,
    PillKey.Home, PillKey.End, PillKey.PageUp, PillKey.PageDown, PillKey.ShiftTab, PillKey.Alt, PillKey.Image,
)
private val PadRows = listOf(
    listOf(PillKey.Backspace, PillKey.Up, PillKey.Interrupt),
    listOf(PillKey.Left, PillKey.Enter, PillKey.Right),
    listOf(null, PillKey.Down, null),
)
private val PadKeys = PadRows.flatten().filterNotNull()

private val PillsCompactTrailing = listOf(PillKey.Pad, PillKey.More, PillKey.Keyboard)
private val PillsTrailing = listOf(PillKey.More, PillKey.Keyboard)

internal data class PillLayout(val scrollable: List<PillKey>, val pinned: List<PillKey>, val pasteInOverflow: Boolean)

internal fun pillLayout(availableSlots: Int, approval: Boolean, wide: Boolean): PillLayout {
    val core = if (approval) Approval else Shell
    val pasteInOverflow = availableSlots < core.size + PillsTrailing.size
    if (pasteInOverflow) {
        return PillLayout(core.dropLast(2), PillsCompactTrailing, pasteInOverflow = true)
    }
    val arrows = if (wide) WideArrows.take(availableSlots - core.size - PillsTrailing.size) else emptyList()
    return PillLayout(if (arrows.isEmpty()) core else core + arrows, PillsTrailing, pasteInOverflow = false)
}

private class PillsState {
    var padOpen by mutableStateOf(false)
    var sheetOpen by mutableStateOf(false)
    var ctrlLocked by mutableStateOf(false)
    var lastCtrlTap: Long? = null

    fun tapCtrl(c: TerminalController) {
        val now = SystemClock.uptimeMillis()
        val latched = c.ctrlLatched.value
        val wasLocked = ctrlLocked
        ctrlLocked = !wasLocked && latched && lastCtrlTap?.let { now - it < 350L } == true
        c.ctrlLatched.value = !wasLocked && (ctrlLocked || !latched)
        lastCtrlTap = now.takeIf { c.ctrlLatched.value && !ctrlLocked }
    }
}

internal object PillsKeyBar : KeyBarLayoutSpec {
    @Composable
    override fun AboveInput(ctx: KeyBarContext) {
        val c = ctx.c
        val state = ctx.shared.get(this, ::PillsState)
        if (ctx.ime && !ctx.barFits) return
        val send = rememberPillSend(ctx, state)
        val ctrl by c.ctrlLatched.collectAsState()
        val ctrlStatus = stringResource(when {
            state.ctrlLocked -> R.string.kbp_ctrl_locked
            ctrl -> R.string.kbp_ctrl_once
            else -> R.string.kbp_ctrl_off
        })

        LaunchedEffect(c, state.ctrlLocked) {
            if (state.ctrlLocked) c.ctrlLatched.collect { latched ->
                if (!latched && state.ctrlLocked) c.ctrlLatched.value = true
            }
        }
        DisposableEffect(c) {
            onDispose {
                if (state.ctrlLocked || state.lastCtrlTap != null) c.ctrlLatched.value = false
                state.ctrlLocked = false
                state.lastCtrlTap = null
                state.sheetOpen = false
                state.padOpen = false
            }
        }

        val keyboard = LocalSoftwareKeyboardController.current
        val openShortcuts = { state.padOpen = false; state.sheetOpen = true }
        BackHandler(enabled = state.padOpen && !ctx.ime) { state.padOpen = false }
        PillsStrip(
            approval = ctx.approval, wide = ctx.wide, ctrl = ctrl || state.ctrlLocked,
            ctrlLocked = state.ctrlLocked, ctrlStatus = ctrlStatus, padOpen = state.padOpen, ime = ctx.ime,
            onCtrlLong = openShortcuts,
            onPress = { key ->
                when (key) {
                    PillKey.Ctrl -> state.tapCtrl(c)
                    PillKey.Pad -> state.padOpen = !state.padOpen
                    PillKey.More -> openShortcuts()
                    PillKey.Keyboard -> if (ctx.ime) keyboard?.hide() else ctx.onRequestInputFocus()
                    else -> send(checkNotNull(key.action))
                }
            },
            shortcuts = { pasteInOverflow ->
                if (state.sheetOpen) {
                    PillsShortcutSheet(pasteInOverflow, onClose = { state.sheetOpen = false }, send = send)
                }
            },
        )
    }

    @Composable
    override fun BoxScope.TerminalOverlay(ctx: KeyBarContext) {
        val state = ctx.shared.get(this@PillsKeyBar, ::PillsState)
        // SessionScreen's saveable-state scope is keyed by session, independently of the terminal tab.
        var x by rememberSaveable { mutableFloatStateOf(-1f) }
        var y by rememberSaveable { mutableFloatStateOf(-1f) }
        if (state.padOpen) {
            DirectionPad(
                Modifier.matchParentSize(), x, y,
                move = { nextX, nextY -> x = nextX; y = nextY },
                reset = { x = -1f; y = -1f },
                send = rememberPillSend(ctx, state),
            )
        }
    }
}

@Composable
internal fun PillsKeyBarPreview(wide: Boolean, modifier: Modifier = Modifier) {
    PillsStrip(modifier, wide = wide)
}

@Composable
private fun PillsStrip(
    modifier: Modifier = Modifier,
    approval: Boolean = false,
    wide: Boolean = false,
    ctrl: Boolean = false,
    ctrlLocked: Boolean = false,
    ctrlStatus: String? = null,
    padOpen: Boolean = false,
    ime: Boolean = false,
    onCtrlLong: (() -> Unit)? = null,
    onPress: ((PillKey) -> Unit)? = null,
    shortcuts: @Composable (Boolean) -> Unit = {},
) {
    val motion = LocalKeepMotion.current
    BoxWithConstraints(
        modifier.fillMaxWidth().height(PillHeight).background(K.chrome).padding(horizontal = 6.dp)
            .clip(PillShape).background(K.raised).border(1.dp, K.border, PillShape).padding(horizontal = 4.dp),
    ) {
        val availableSlots = (maxWidth / PillMin).toInt()
        val layout = remember(availableSlots, approval, wide) { pillLayout(availableSlots, approval, wide) }
        val rowKeys = layout.scrollable
        val trailing = layout.pinned
        val width = (maxWidth / (rowKeys.size + trailing.size)).coerceIn(PillMin, KeyMax)
        val padLabel = stringResource(if (padOpen) R.string.kbp_hide_pad else R.string.kbp_show_pad)
        Row(Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically) {
            Crossfade(rowKeys, Modifier.weight(1f).fillMaxHeight(), motion.timing(150), label = "Pill key set") { keys ->
                val active = keys == rowKeys
                Row(
                    Modifier.fillMaxSize().horizontalScroll(rememberScrollState(), enabled = active),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    keys.forEach { key ->
                        PillButton(
                            key, Modifier.width(width).fillMaxHeight(), enabled = active && onPress != null,
                            active = (key == PillKey.Ctrl && ctrl) || (key == PillKey.Pad && padOpen),
                            status = ctrlStatus.takeIf { key == PillKey.Ctrl },
                            locked = key == PillKey.Ctrl && ctrlLocked, onLong = onCtrlLong.takeIf { key == PillKey.Ctrl },
                            description = padLabel.takeIf { key == PillKey.Pad },
                        ) { onPress?.invoke(key) }
                    }
                }
            }
            for (key in trailing) {
                val description = when (key) {
                    PillKey.Pad -> padLabel
                    PillKey.Keyboard -> stringResource(if (ime) R.string.kbp_close_input else R.string.kbp_open_input)
                    else -> null
                }
                PillButton(
                    key, Modifier.width(minOf(width, this@BoxWithConstraints.maxWidth / trailing.size)).fillMaxHeight(),
                    enabled = onPress != null, active = key == PillKey.Pad && padOpen, description = description,
                ) { onPress?.invoke(key) }
            }
        }
        shortcuts(layout.pasteInOverflow)
    }
}


@Composable
private fun rememberPillSend(ctx: KeyBarContext, state: PillsState): (KeyBarAction) -> Unit {
    val context = LocalContext.current
    val current by rememberUpdatedState(ctx)
    return remember(context, state) {
        { action ->
            val c = current.c
            if (state.ctrlLocked) c.ctrlLatched.value = true
            c.dispatchKeyBarAction(action, context, current.onAttachImage, current.toast)
            if (state.ctrlLocked) c.ctrlLatched.value = true
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PillsShortcutSheet(pasteInOverflow: Boolean, onClose: () -> Unit, send: (KeyBarAction) -> Unit) {
    ThreadSheet(onDismiss = onClose) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.kbp_shortcuts), color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f).semantics { heading() })
            val close = stringResource(R.string.kbp_close_shortcuts)
            Box(Modifier.size(48.dp).clip(PillShape).keepClickable(onClick = onClose).semantics {
                contentDescription = close
            }, contentAlignment = Alignment.Center) {
                Icon(Icons.Default.Close, null, tint = K.fg)
            }
        }
        FlowRow(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            for (key in if (pasteInOverflow) listOf(PillKey.Paste) + Shortcuts else Shortcuts) {
                PillButton(key, Modifier.size(width = 76.dp, height = 48.dp), filled = true) {
                    onClose()
                    send(checkNotNull(key.action))
                }
            }
        }
    }
}

@Composable
private fun DirectionPad(
    modifier: Modifier,
    x: Float,
    y: Float,
    move: (Float, Float) -> Unit,
    reset: () -> Unit,
    send: (KeyBarAction) -> Unit,
) {
    BoxWithConstraints(modifier) {
        val width = 144.dp
        val gripHeight = 44.dp
        val height = minOf(188.dp, maxHeight)
        if (maxWidth < width || height < 188.dp) {
            // The terminal can become very short above the IME. Keep every pad action
            // reachable there without covering the pills or the live input underneath.
            Row(
                Modifier.align(Alignment.BottomEnd).clip(PadKeyShape).background(K.chrome)
                    .horizontalScroll(rememberScrollState()).padding(2.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                for (key in PadKeys) {
                    PillButton(key, Modifier.size(KeyMin, minOf(KeyMin, height)).claimPadKey(), shape = PadKeyShape, filled = true) {
                        send(checkNotNull(key.action))
                    }
                }
            }
            return@BoxWithConstraints
        }
        val spanX = maxWidth - width
        val spanY = maxHeight - height
        val left = if (x < 0f) (spanX - 13.dp).coerceAtLeast(0.dp) else spanX * x
        val top = if (y < 0f) (spanY - 12.dp).coerceAtLeast(0.dp) else spanY * y
        val density = LocalDensity.current
        val maxX = with(density) { spanX.toPx() }
        val maxY = with(density) { spanY.toPx() }
        val latestLeft by rememberUpdatedState(with(density) { left.toPx() })
        val latestTop by rememberUpdatedState(with(density) { top.toPx() })
        val moveTo by rememberUpdatedState(move)
        val shape = RoundedCornerShape(12.dp)
        val sidebar = LocalListGestureTarget.current
        var gripping by remember { mutableStateOf(false) }
        Column(
            Modifier.absoluteOffset { IntOffset(latestLeft.roundToInt(), latestTop.roundToInt()) }
                .size(width, height).clip(shape).background(K.chrome).border(1.dp, K.border, shape),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            val grip = stringResource(R.string.kbp_move_pad)
            val resetPosition = stringResource(R.string.kbp_reset_pad)
            Box(
                Modifier.fillMaxWidth().height(gripHeight)
                    .background(if (gripping) K.selected else K.chrome)
                    .pointerInput(maxX, maxY, sidebar) {
                        awaitEachGesture {
                            val down = awaitFirstDown(pass = PointerEventPass.Initial)
                            var dragX = latestLeft
                            var dragY = latestTop
                            sidebar?.keyBarClaimsPointer = true
                            gripping = true
                            try {
                                down.consume()
                                while (true) {
                                    val change = awaitPointerEvent(PointerEventPass.Main).changes
                                        .firstOrNull { it.id == down.id } ?: break
                                    val delta = change.positionChange()
                                    change.consume()
                                    if (!change.pressed) break
                                    if (delta.x == 0f && delta.y == 0f) continue
                                    dragX = (dragX + delta.x).coerceIn(0f, maxX)
                                    dragY = (dragY + delta.y).coerceIn(0f, maxY)
                                    moveTo(if (maxX == 0f) 0f else dragX / maxX, if (maxY == 0f) 0f else dragY / maxY)
                                }
                            } finally {
                                sidebar?.keyBarClaimsPointer = false
                                gripping = false
                            }
                        }
                    }.semantics {
                        contentDescription = grip
                        onClick(label = resetPosition) { reset(); true }
                    }, contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Filled.DragHandle, null, tint = K.muted, modifier = Modifier.size(20.dp))
            }
            // The pad's arrows are physical directions, independent of reading order.
            CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
                Column(
                    Modifier.padding(bottom = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    for (row in PadRows) {
                        Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                            for (key in row) {
                                if (key == null) Spacer(Modifier.size(KeyMin))
                                else PillButton(key, Modifier.size(KeyMin).claimPadKey(), shape = PadKeyShape, filled = true) {
                                    send(checkNotNull(key.action))
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PillButton(
    key: PillKey,
    modifier: Modifier,
    enabled: Boolean = true,
    active: Boolean = false,
    status: String? = null,
    locked: Boolean = false,
    description: String? = null,
    shape: Shape = PillShape,
    filled: Boolean = false,
    onLong: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    val label = description ?: when (key) {
        PillKey.Pad -> stringResource(R.string.kbp_pad)
        PillKey.More -> stringResource(R.string.kbp_shortcuts)
        else -> actionName(checkNotNull(key.action))
    }
    val haptic = LocalHapticFeedback.current
    val press = {
        haptic.performHapticFeedback(HapticFeedbackType.VirtualKey)
        onClick()
    }
    val repeat = if (enabled && key.repeats) Modifier.repeatPill(press) else Modifier
    val click = if (enabled) {
        Modifier.keepClickable(
            onClick = press, onLong = onLong,
            longLabel = if (onLong != null) stringResource(R.string.kbp_shortcuts) else null,
        ).semantics {
            contentDescription = label
            if (status != null) stateDescription = status
        }
    } else Modifier
    val ink = if (active) K.accentText else K.fg
    Box(modifier.then(repeat).clip(shape)
        .then(when {
            active -> Modifier.background(K.selected).border(1.dp, K.ring, shape)
            filled -> Modifier.background(K.raised)
            else -> Modifier
        }).then(click),
        contentAlignment = Alignment.Center,
    ) {
        if (key.icon != null) {
            CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
                Icon(key.icon, null, tint = ink, modifier = Modifier.size(20.dp))
            }
        } else {
            Text(actionName(checkNotNull(key.action), compact = true), color = ink, fontFamily = Mono, fontSize = 12.sp,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.clearAndSetSemantics {})
        }
        if (locked) Box(Modifier.align(Alignment.TopEnd).padding(7.dp).size(4.dp).background(ink, CircleShape))
    }
}

@Composable
internal fun Modifier.claimPadKey(): Modifier {
    val sidebar = LocalListGestureTarget.current ?: return this
    return pointerInput(sidebar) {
        awaitEachGesture {
            awaitFirstDown(pass = PointerEventPass.Initial)
            sidebar.keyBarClaimsPointer = true
            try {
                while (awaitPointerEvent(PointerEventPass.Final).changes.any { it.pressed }) Unit
            } finally {
                sidebar.keyBarClaimsPointer = false
            }
        }
    }
}

@Composable
private fun Modifier.repeatPill(onRepeat: () -> Unit): Modifier {
    val fire by rememberUpdatedState(onRepeat)
    return pointerInput(Unit) {
        awaitEachGesture {
            awaitFirstDown(pass = PointerEventPass.Initial)
            val released = withTimeoutOrNull(400L) {
                waitForUpOrCancellation(PointerEventPass.Initial)
                true
            }
            if (released == null) {
                do {
                    fire()
                    val ended = withTimeoutOrNull(50L) {
                        // Suppress the ordinary click only after this press has already sent a key.
                        waitForUpOrCancellation(PointerEventPass.Initial)?.consume()
                        true
                    }
                } while (ended == null)
            }
        }
    }
}
