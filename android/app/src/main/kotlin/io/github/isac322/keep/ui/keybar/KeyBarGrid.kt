package io.github.isac322.keep.ui.keybar

import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardReturn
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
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
import androidx.compose.ui.text.font.FontWeight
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
        val state = ctx.shared.get(this, ::GridState)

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
                state.textPage = false
            }
        }
        LaunchedEffect(visible) { if (!visible) state.textPage = false }

        if (!visible || state.textPage) return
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
        val showText = {
            state.textPage = true
            ctx.onRequestInputFocus()
        }
        Column(Modifier.fillMaxWidth().background(K.chrome)) {
            GridRow(PrimaryGridRow, ctrl, alt, ctrlLocked, altLocked, send, toggleLock, showText)
            if (ctx.wide) GridRow(ExtendedGridRow, ctrl, alt, ctrlLocked, altLocked, send, toggleLock, showText)
        }
    }

    @Composable
    override fun InputLeading(ctx: KeyBarContext) {
        val state = ctx.shared.get(this, ::GridState)
        if (!state.textPage || !ctx.ime || !ctx.barFits || !ctx.focused) return
        val label = stringResource(R.string.kbg_back_to_keys)
        Box(
            Modifier.size(44.dp).keepClickable(downHaptic = HapticFeedbackType.VirtualKey) {
                state.textPage = false
                ctx.onRequestInputFocus()
            }.semantics { contentDescription = label },
            contentAlignment = Alignment.Center,
        ) {
            Icon(Icons.Filled.GridView, null, tint = K.fg, modifier = Modifier.size(19.dp))
        }
    }
}

private class GridState {
    var textPage by mutableStateOf(false)
}

@Composable
internal fun GridKeyBarPreview(wide: Boolean, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth().background(K.chrome)) {
        GridRow(PrimaryGridRow)
        if (wide) GridRow(ExtendedGridRow)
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
    val alternate: GridKey? = null,
    val icon: ImageVector? = null,
    val repeat: Boolean = false,
) {
    val modifier get() = (action as? KeyBarAction.Latch)?.modifier
}

private fun gridNamed(
    label: String,
    key: KeyBarNamedKey,
    alternate: GridKey? = null,
    icon: ImageVector? = null,
    repeat: Boolean = false,
    shift: Boolean = false,
) = GridKey(label, KeyBarAction.Named(key, shift = shift), alternate, icon, repeat)

private val GridBar = GridKey("|", KeyBarAction.Char("|"))
private val GridPageUp = gridNamed("PgUp", KeyBarNamedKey.PageUp, repeat = true)
private val GridPageDown = gridNamed("PgDn", KeyBarNamedKey.PageDown, repeat = true)
private val PrimaryGridRow = listOf(
    gridNamed("Esc", KeyBarNamedKey.Escape, alternate = GridBar),
    gridNamed("Tab", KeyBarNamedKey.Tab, alternate = gridNamed("⇧Tab", KeyBarNamedKey.Tab, shift = true)),
    GridKey("Ctrl", KeyBarAction.Latch(KeyBarModifier.Ctrl)),
    GridKey("Alt", KeyBarAction.Latch(KeyBarModifier.Alt)),
    gridNamed("↑", KeyBarNamedKey.Up, alternate = GridPageUp, icon = Icons.Filled.ArrowUpward, repeat = true),
    gridNamed("↓", KeyBarNamedKey.Down, alternate = GridPageDown, icon = Icons.Filled.ArrowDownward, repeat = true),
    gridNamed("←", KeyBarNamedKey.Left, gridNamed("Home", KeyBarNamedKey.Home), Icons.Filled.West, repeat = true),
    gridNamed("→", KeyBarNamedKey.Right, gridNamed("End", KeyBarNamedKey.End), Icons.Filled.East, repeat = true),
)
private val ExtendedGridRow = listOf(
    gridNamed("⌫", KeyBarNamedKey.Backspace, alternate = gridNamed("Del", KeyBarNamedKey.Delete), icon = Icons.Filled.Backspace, repeat = true),
    GridKey("/", KeyBarAction.Char("/")),
    GridKey("-", KeyBarAction.Char("-"), alternate = GridBar),
    GridKey("^C", KeyBarAction.Char("c", ctrl = true)),
    gridNamed("Enter", KeyBarNamedKey.Enter, icon = Icons.AutoMirrored.Filled.KeyboardReturn),
    GridKey("Paste", KeyBarAction.App(KeyBarAppAction.Paste)),
    GridPageUp,
    GridPageDown,
)

private const val HoldMillis = 400L
private const val RepeatMillis = 50L

// Both rows use the same full-width columns. Hit testing uses the same boundaries as placement.
private fun gridEdge(index: Int, columns: Int, width: Int): Int = (index.toLong() * width / columns).toInt()

internal enum class GridSwipe { None, Alternate, TextPage }

internal fun gridSwipe(
    x: Float, y: Float, dx: Float, dy: Float,
    left: Int, right: Int, density: Float, hasAlternate: Boolean,
): GridSwipe = when {
    dx < -42f * density && -dx > abs(dy) -> GridSwipe.TextPage
    hasAlternate && dy < -12f * density && y <= 4f * density && x >= left && x < right -> GridSwipe.Alternate
    else -> GridSwipe.None
}

private data class GridPreview(val key: GridKey, val center: Int, val rowWidth: Int)

@Composable
private fun GridRow(
    keys: List<GridKey>,
    ctrl: Boolean = false,
    alt: Boolean = false,
    ctrlLocked: Boolean = false,
    altLocked: Boolean = false,
    send: ((KeyBarAction) -> Unit)? = null,
    toggleLock: ((KeyBarModifier) -> Unit)? = null,
    showText: (() -> Unit)? = null,
) {
    val fire by rememberUpdatedState(send)
    val lock by rememberUpdatedState(toggleLock)
    val page by rememberUpdatedState(showText)
    val sidebar = LocalListGestureTarget.current
    val haptic = LocalHapticFeedback.current
    var pressed by remember { mutableIntStateOf(-1) }
    var preview by remember { mutableStateOf<GridPreview?>(null) }
    Box(Modifier.fillMaxWidth().height(40.dp).zIndex(if (preview != null) 1f else 0f)) {
        val gestures = if (send == null) Modifier else Modifier.pointerInput(keys, sidebar, haptic) {
            val slop = 8.dp.toPx()
            awaitEachGesture {
                val down = awaitFirstDown()
                val index = keys.indices.firstOrNull { index ->
                    down.position.x >= gridEdge(index, keys.size, size.width) &&
                        down.position.x < gridEdge(index + 1, keys.size, size.width)
                } ?: return@awaitEachGesture
                down.consume()
                val left = gridEdge(index, keys.size, size.width)
                val right = gridEdge(index + 1, keys.size, size.width)
                val key = keys[index]
                val modifier = key.modifier
                val alternate = key.alternate
                var deadline = if (modifier != null || key.repeat) down.uptimeMillis + HoldMillis else null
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
                            if (modifier != null) lock?.invoke(modifier) else fire?.invoke(key.action)
                            deadline = if (key.repeat) SystemClock.uptimeMillis() + RepeatMillis else null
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
                        val swipe = if (held) GridSwipe.None else gridSwipe(
                            finger.x, finger.y, delta.x, delta.y, left, right, density, alternate != null,
                        )
                        if (swipe == GridSwipe.TextPage) switching = true
                        val armed = !switching && swipe == GridSwipe.Alternate
                        if (armed && change.pressed && alternate != null) {
                            if (preview == null) {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                preview = GridPreview(alternate, (left + right) / 2, size.width)
                            }
                        } else preview = null
                        change.consume()
                        if (!change.pressed) {
                            when {
                                switching -> page?.invoke()
                                armed && alternate != null -> fire?.invoke(alternate.action)
                                !held && !moved -> fire?.invoke(key.action)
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
        }
        Layout(
            modifier = Modifier.fillMaxSize().then(gestures),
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
            val width = constraints.maxWidth
            val tiles = measurables.mapIndexed { index, tile ->
                val pitch = gridEdge(index + 1, keys.size, width) - gridEdge(index, keys.size, width)
                tile.measure(Constraints.fixed(pitch, constraints.maxHeight))
            }
            layout(width, constraints.maxHeight) {
                tiles.forEachIndexed { index, tile -> tile.place(gridEdge(index, keys.size, width), 0) }
            }
        }
        preview?.let { popup ->
            val shape = RoundedCornerShape(5.dp)
            Box(
                Modifier.width(52.dp).height(36.dp).offset {
                    val width = 52.dp.roundToPx()
                    IntOffset(
                        (popup.center - width / 2).coerceIn(0, (popup.rowWidth - width).coerceAtLeast(0)),
                        -38.dp.roundToPx(),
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
    send: ((KeyBarAction) -> Unit)?,
    toggleLock: ((KeyBarModifier) -> Unit)?,
    showText: (() -> Unit)?,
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
            if (send != null) {
                role = Role.Button
                if (latchState != null) stateDescription = latchState
                onClick { send(key.action); true }
                key.modifier?.let { modifier ->
                    if (toggleLock != null) onLongClick(lockLabel) { toggleLock(modifier); true }
                }
                customActions = buildList {
                    if (alternate != null && alternateName != null) {
                        add(CustomAccessibilityAction(alternateName) { send(alternate.action); true })
                    }
                    if (showText != null) add(CustomAccessibilityAction(openText) { showText(); true })
                }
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


