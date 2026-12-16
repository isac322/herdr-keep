package io.github.isac322.keep.ui.keybar

import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardReturn
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Backspace
import androidx.compose.material.icons.filled.East
import androidx.compose.material.icons.filled.GridView
import androidx.compose.material.icons.filled.West
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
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
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import io.github.isac322.keep.R
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.Mono
import io.github.isac322.keep.ui.keepClickable
import io.github.isac322.keep.ui.sidebar.LocalListGestureTarget
import kotlin.math.abs
import kotlin.math.roundToInt

internal object GridKeyBar : KeyBarLayoutSpec {
    @Composable
    override fun AboveInput(ctx: KeyBarContext) {
        val c = ctx.c
        val context = LocalContext.current
        val haptic = LocalHapticFeedback.current
        val ctrl by c.ctrlLatched.collectAsState()
        val alt by c.altLatched.collectAsState()
        val locks = remember(c) { GridLocks() }
        val ctrlLocked = locks.ctrl
        val altLocked = locks.alt
        val visible = ctx.ime && ctx.focused && ctx.barFits
        var textPage by remember(c, visible) { mutableStateOf(false) }
        val draft = remember(c) { TextFieldState() }

        LaunchedEffect(c, ctrlLocked) {
            if (ctrlLocked) c.ctrlLatched.collect { if (locks.ctrl && !c.ctrlLatched.value) c.ctrlLatched.value = true }
        }
        LaunchedEffect(c, altLocked) {
            if (altLocked) c.altLatched.collect { if (locks.alt && !c.altLatched.value) c.altLatched.value = true }
        }
        DisposableEffect(c) {
            onDispose {
                if (locks.ctrl) c.ctrlLatched.value = false
                if (locks.alt) c.altLatched.value = false
            }
        }

        if (!visible) return
        val armLocks = {
            if (locks.ctrl) c.ctrlLatched.value = true
            if (locks.alt) c.altLatched.value = true
        }
        val send: (KeyBarAction) -> Unit = { action ->
            haptic.performHapticFeedback(HapticFeedbackType.VirtualKey)
            val modifier = (action as? KeyBarAction.Latch)?.modifier
            if (modifier != null && locks[modifier]) {
                locks[modifier] = false
                when (modifier) {
                    KeyBarModifier.Ctrl -> c.ctrlLatched.value = false
                    KeyBarModifier.Alt -> c.altLatched.value = false
                }
            } else {
                armLocks()
                c.dispatchKeyBarAction(action, context, ctx.onAttachImage, ctx.toast)
                // Re-arm synchronously for rapid key-bar presses, and via the collectors for IME input.
                armLocks()
            }
        }
        val toggleLock: (KeyBarModifier) -> Unit = { modifier ->
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            val locked = !locks[modifier]
            locks[modifier] = locked
            when (modifier) {
                KeyBarModifier.Ctrl -> c.ctrlLatched.value = locked
                KeyBarModifier.Alt -> c.altLatched.value = locked
            }
        }
        val height = if (ctx.wide) 80.dp else 40.dp
        val showText = { textPage = true }
        val closeText = {
            ctx.onRequestInputFocus()
            textPage = false
        }
        Box(Modifier.fillMaxWidth().height(height).background(K.chrome), contentAlignment = Alignment.Center) {
            if (textPage) {
                GridTextPage(draft, closeText) {
                    val text = draft.text.toString().replace('\n', ' ').replace('\r', ' ')
                    if (c.barPaste(text, enter = true)) {
                        haptic.performHapticFeedback(HapticFeedbackType.VirtualKey)
                        armLocks()
                        draft.clearText()
                        closeText()
                    } else {
                        ctx.toast(context.getString(R.string.kb_not_connected))
                    }
                }
            } else {
                Column {
                    GridRow(PrimaryGridRow, ctrl, alt, ctrlLocked, altLocked, send, toggleLock, showText)
                    if (ctx.wide) GridRow(ExtendedGridRow, ctrl, alt, ctrlLocked, altLocked, send, toggleLock, showText)
                }
            }
        }
    }
}

private class GridLocks {
    var ctrl by mutableStateOf(false)
    var alt by mutableStateOf(false)

    operator fun get(modifier: KeyBarModifier) = when (modifier) {
        KeyBarModifier.Ctrl -> ctrl
        KeyBarModifier.Alt -> alt
    }

    operator fun set(modifier: KeyBarModifier, locked: Boolean) {
        when (modifier) {
            KeyBarModifier.Ctrl -> ctrl = locked
            KeyBarModifier.Alt -> alt = locked
        }
    }
}

private data class GridKey(
    val label: String,
    val action: KeyBarAction,
    val width: KeyBarSize = KeyBarSize.S,
    val alternate: GridKey? = null,
    val icon: ImageVector? = null,
    val repeat: Boolean = false,
) {
    val modifier get() = (action as? KeyBarAction.Latch)?.modifier
}

private fun gridNamed(
    label: String,
    key: KeyBarNamedKey,
    width: KeyBarSize = KeyBarSize.S,
    alternate: GridKey? = null,
    icon: ImageVector? = null,
    repeat: Boolean = false,
    shift: Boolean = false,
) = GridKey(label, KeyBarAction.Named(key, shift = shift), width, alternate, icon, repeat)

private val GridBar = GridKey("|", KeyBarAction.Char("|"))
private val GridPageUp = gridNamed("PgUp", KeyBarNamedKey.PageUp, KeyBarSize.M, repeat = true)
private val GridPageDown = gridNamed("PgDn", KeyBarNamedKey.PageDown, KeyBarSize.M, repeat = true)
private val PrimaryGridRow = listOf(
    gridNamed("Esc", KeyBarNamedKey.Escape, alternate = GridBar),
    gridNamed("Tab", KeyBarNamedKey.Tab, alternate = gridNamed("⇧Tab", KeyBarNamedKey.Tab, KeyBarSize.M, shift = true)),
    GridKey("Ctrl", KeyBarAction.Latch(KeyBarModifier.Ctrl)),
    GridKey("Alt", KeyBarAction.Latch(KeyBarModifier.Alt)),
    gridNamed("↑", KeyBarNamedKey.Up, alternate = GridPageUp, icon = Icons.Filled.ArrowUpward, repeat = true),
    gridNamed("↓", KeyBarNamedKey.Down, alternate = GridPageDown, icon = Icons.Filled.ArrowDownward, repeat = true),
    gridNamed("←", KeyBarNamedKey.Left, KeyBarSize.XS, gridNamed("Home", KeyBarNamedKey.Home, KeyBarSize.M), Icons.Filled.West, repeat = true),
    gridNamed("→", KeyBarNamedKey.Right, KeyBarSize.XS, gridNamed("End", KeyBarNamedKey.End), Icons.Filled.East, repeat = true),
)
private val ExtendedGridRow = listOf(
    gridNamed("⌫", KeyBarNamedKey.Backspace, alternate = gridNamed("Del", KeyBarNamedKey.Delete), icon = Icons.Filled.Backspace, repeat = true),
    GridKey("/", KeyBarAction.Char("/")),
    GridKey("-", KeyBarAction.Char("-"), alternate = GridBar),
    GridKey("^C", KeyBarAction.Char("c", ctrl = true)),
    gridNamed("Enter", KeyBarNamedKey.Enter, icon = Icons.AutoMirrored.Filled.KeyboardReturn),
    GridKey("Paste", KeyBarAction.App(KeyBarAppAction.Paste), KeyBarSize.M),
    GridPageUp,
    GridPageDown,
)

private const val HoldMillis = 400L
private const val RepeatMillis = 50L

// Share the pitch calculation between placement and hit testing; no key is dropped on tight covers.
private class GridPitch(
    keys: List<GridKey>,
    room: Int,
    private val compact: Int,
    private val density: Float,
) {
    private val desired = keys.sumOf { (it.width.pitchDp * density).roundToInt() }
    private val fits = desired <= room
    private val total = if (fits) desired else keys.size * compact
    private val width = minOf(room, total)
    val start = (room - width) / 2

    fun pitch(key: GridKey) = if (fits) (key.width.pitchDp * density).roundToInt() else compact
    fun edge(sum: Int) = start + (sum.toFloat() * width / total).roundToInt()
}

private data class GridPreview(val key: GridKey, val finger: Offset, val rowWidth: Int)

@Composable
private fun GridRow(
    keys: List<GridKey>,
    ctrl: Boolean,
    alt: Boolean,
    ctrlLocked: Boolean,
    altLocked: Boolean,
    send: (KeyBarAction) -> Unit,
    toggleLock: (KeyBarModifier) -> Unit,
    showText: () -> Unit,
) {
    val fire by rememberUpdatedState(send)
    val lock by rememberUpdatedState(toggleLock)
    val page by rememberUpdatedState(showText)
    val sidebar = LocalListGestureTarget.current
    var pressed by remember { mutableIntStateOf(-1) }
    var preview by remember { mutableStateOf<GridPreview?>(null) }
    Box(Modifier.fillMaxWidth().height(40.dp).zIndex(if (preview != null) 1f else 0f)) {
        Layout(
            modifier = Modifier.fillMaxSize().pointerInput(keys, sidebar) {
                val compact = 36.dp.roundToPx()
                val swipe = 42.dp.toPx()
                val slop = 8.dp.toPx()
                val rise = 12.dp.toPx()
                val edgeSlop = 4.dp.toPx()
                awaitEachGesture {
                    val down = awaitFirstDown()
                    down.consume()
                    val pitch = GridPitch(keys, size.width, compact, density)
                    var sum = 0
                    var left = pitch.start
                    var right = left
                    val index = keys.indexOfFirst { key ->
                        left = right
                        sum += pitch.pitch(key)
                        right = pitch.edge(sum)
                        down.position.x >= left && down.position.x < right
                    }
                    val key = keys.getOrNull(index)
                    val modifier = key?.modifier
                    val alternate = key?.alternate
                    var deadline = if (modifier != null || key?.repeat == true) down.uptimeMillis + HoldMillis else null
                    var held = false
                    var moved = false
                    var switching = false
                    pressed = index
                    sidebar?.keyBarClaimsPointer = true
                    try {
                        while (true) {
                            val time = deadline
                            val event = if (time == null) awaitPointerEvent() else {
                                withTimeoutOrNull((time - SystemClock.uptimeMillis()).coerceAtLeast(1)) { awaitPointerEvent() }
                            }
                            if (event == null) {
                                held = true
                                if (modifier != null) lock(modifier) else if (key != null) fire(key.action)
                                deadline = if (key?.repeat == true) SystemClock.uptimeMillis() + RepeatMillis else null
                                continue
                            }
                            val change = event.changes.firstOrNull { it.id == down.id } ?: break
                            if (change.isConsumed || event.changes.any { it.id != down.id && it.pressed }) break
                            val finger = change.position
                            val delta = finger - down.position
                            if (delta.getDistanceSquared() > slop * slop) {
                                moved = true
                                pressed = -1
                                deadline = null
                            }
                            if (!held && delta.x < -swipe && abs(delta.x) > abs(delta.y)) switching = true
                            val armed = !held && !switching && alternate != null && delta.y < -rise &&
                                finger.y <= edgeSlop && finger.y >= -size.height - edgeSlop &&
                                finger.x >= left && finger.x < right
                            preview = if (armed && change.pressed && alternate != null) GridPreview(alternate, finger, size.width) else null
                            change.consume()
                            if (!change.pressed) {
                                when {
                                    switching -> page()
                                    armed && alternate != null -> fire(alternate.action)
                                    !held && !moved && key != null -> fire(key.action)
                                }
                                break
                            }
                        }
                    } finally {
                        sidebar?.keyBarClaimsPointer = false
                        pressed = -1
                        preview = null
                    }
                }
            },
            content = {
                keys.forEachIndexed { index, key ->
                    val active = when (key.modifier) {
                        KeyBarModifier.Ctrl -> ctrl
                        KeyBarModifier.Alt -> alt
                        null -> false
                    }
                    val locked = when (key.modifier) {
                        KeyBarModifier.Ctrl -> ctrlLocked
                        KeyBarModifier.Alt -> altLocked
                        null -> false
                    }
                    GridTile(key, pressed == index, active, locked, send, toggleLock, showText)
                }
            },
        ) { measurables, constraints ->
            val pitch = GridPitch(keys, constraints.maxWidth, 36.dp.roundToPx(), density)
            var sum = 0
            val tiles = measurables.mapIndexed { index, tile ->
                val start = pitch.edge(sum)
                sum += pitch.pitch(keys[index])
                tile.measure(Constraints.fixed(pitch.edge(sum) - start, constraints.maxHeight))
            }
            layout(constraints.maxWidth, constraints.maxHeight) {
                var x = pitch.start
                tiles.forEach { tile ->
                    tile.place(x, 0)
                    x += tile.width
                }
            }
        }
        preview?.let { popup ->
            val shape = RoundedCornerShape(5.dp)
            Box(
                Modifier.width(52.dp).height(36.dp).offset {
                    val width = 52.dp.roundToPx()
                    IntOffset(
                        (popup.finger.x.roundToInt() - width / 2).coerceIn(0, (popup.rowWidth - width).coerceAtLeast(0)),
                        popup.finger.y.roundToInt() - 42.dp.roundToPx(),
                    )
                }.background(K.selected, shape).clearAndSetSemantics {},
                contentAlignment = Alignment.Center,
            ) {
                Text(popup.key.label, color = K.accentText, fontSize = 13.sp, maxLines = 1)
            }
        }
    }
}

@Composable
private fun GridTile(
    key: GridKey,
    pressed: Boolean,
    active: Boolean,
    locked: Boolean,
    send: (KeyBarAction) -> Unit,
    toggleLock: (KeyBarModifier) -> Unit,
    showText: () -> Unit,
) {
    val name = actionName(key.action)
    val alternate = key.alternate
    val alternateName = alternate?.let { stringResource(R.string.kbg_alternate, actionName(it.action)) }
    val openText = stringResource(R.string.kbg_open_text)
    val lockLabel = stringResource(if (locked) R.string.kbg_unlock else R.string.kbg_lock)
    val latchState = when {
        locked -> stringResource(R.string.kbg_locked)
        active -> stringResource(R.string.kb_latched)
        key.modifier != null -> stringResource(R.string.kb_unlatched)
        else -> null
    }
    val ink = if (active || locked) K.accentText else K.fg
    val face = when {
        pressed -> K.fg.copy(alpha = 0.10f)
        locked -> K.selected
        else -> K.chrome
    }
    Box(
        Modifier.fillMaxSize().background(face, RoundedCornerShape(5.dp)).semantics(mergeDescendants = true) {
            contentDescription = name
            role = Role.Button
            if (latchState != null) stateDescription = latchState
            onClick { send(key.action); true }
            key.modifier?.let { modifier -> onLongClick(lockLabel) { toggleLock(modifier); true } }
            customActions = buildList {
                if (alternate != null && alternateName != null) {
                    add(CustomAccessibilityAction(alternateName) { send(alternate.action); true })
                }
                add(CustomAccessibilityAction(openText) { showText(); true })
            }
        },
    ) {
        if (key.icon != null) {
            Icon(key.icon, null, tint = ink, modifier = Modifier.align(Alignment.Center).size(18.dp))
        } else {
            Text(
                key.label,
                color = ink,
                fontFamily = Mono,
                fontWeight = if (locked) FontWeight.Bold else FontWeight.Normal,
                fontSize = 13.sp,
                maxLines = 1,
                modifier = Modifier.align(Alignment.Center).clearAndSetSemantics {},
            )
        }
        if (alternate != null) {
            Text(
                alternate.label, color = K.muted, fontSize = 8.sp, maxLines = 1,
                modifier = Modifier.align(Alignment.TopEnd).padding(end = 2.dp).clearAndSetSemantics {},
            )
        }
    }
}

@Composable
private fun GridTextPage(draft: TextFieldState, close: () -> Unit, submit: () -> Unit) {
    val focus = remember { FocusRequester() }
    val ime = LocalSoftwareKeyboardController.current
    val goBack by rememberUpdatedState(close)
    val sidebar = LocalListGestureTarget.current
    val description = stringResource(R.string.kbg_text)
    LaunchedEffect(focus) {
        focus.requestFocus()
        ime?.show()
    }
    Row(
        Modifier.fillMaxWidth().height(40.dp).pointerInput(sidebar) {
            val swipe = 42.dp.toPx()
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                var switching = false
                sidebar?.keyBarClaimsPointer = true
                try {
                    while (true) {
                        val event = awaitPointerEvent(PointerEventPass.Initial)
                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                        if (change.isConsumed || event.changes.any { it.id != down.id && it.pressed }) break
                        val delta = change.position - down.position
                        if (!switching && change.uptimeMillis - down.uptimeMillis <= HoldMillis &&
                            delta.x > swipe && delta.x > abs(delta.y)
                        ) switching = true
                        if (switching) change.consume()
                        if (!change.pressed) {
                            if (switching) goBack()
                            break
                        }
                    }
                } finally {
                    sidebar?.keyBarClaimsPointer = false
                }
            }
        },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        GridTextButton(Icons.Filled.GridView, stringResource(R.string.kbg_back_to_keys), close)
        BasicTextField(
            state = draft,
            textStyle = TextStyle(color = K.fg, fontSize = 14.sp),
            cursorBrush = SolidColor(K.ring),
            lineLimits = TextFieldLineLimits.SingleLine,
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Send),
            onKeyboardAction = { submit() },
            modifier = Modifier.weight(1f).focusRequester(focus).background(K.input)
                .padding(horizontal = 8.dp, vertical = 6.dp)
                .semantics { contentDescription = description },
            decorator = { field ->
                Box(contentAlignment = Alignment.CenterStart) {
                    if (draft.text.isEmpty()) {
                        Text(
                            stringResource(R.string.kbg_text_hint), color = K.muted, fontSize = 14.sp, maxLines = 1,
                            modifier = Modifier.clearAndSetSemantics {},
                        )
                    }
                    field()
                }
            },
        )
        GridTextButton(Icons.AutoMirrored.Filled.Send, stringResource(R.string.kbg_send), submit)
    }
}

@Composable
private fun GridTextButton(icon: ImageVector, label: String, click: () -> Unit) {
    Box(
        Modifier.size(48.dp, 40.dp).keepClickable(downHaptic = HapticFeedbackType.VirtualKey, onClick = click)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, null, tint = K.fg, modifier = Modifier.size(19.dp))
    }
}
