package io.github.isac322.keep.ui.keybar

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.Crossfade
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Backspace
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.KeyboardReturn
import androidx.compose.material.icons.filled.ContentPaste
import androidx.compose.material.icons.filled.Dialpad
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.SpaceBar
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.isOutOfBounds
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.IntrinsicMeasurable
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasurePolicy
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.term.AttachState
import io.github.isac322.keep.term.TerminalController
import io.github.isac322.keep.ui.EmphasizedAccelerate
import io.github.isac322.keep.ui.EmphasizedDecelerate
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KShape
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.Mono
import io.github.isac322.keep.ui.keepClickable
import io.github.isac322.keep.ui.sidebar.LocalListGestureTarget
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull

internal val DeckRowHeight = 48.dp

/** Grows with the text, up to the scale at which a key still shows its meaning in a second line. */
internal fun deckRowHeight(fontScale: Float): Dp = maxOf(DeckRowHeight, 4.dp + 38.dp * fontScale.coerceAtMost(1.3f))
private val PadRowHeight = 50.dp
internal val DeckPadHeight = PadRowHeight * 4 + 8.dp
/** Space around the text in the input field. One line then stays under the 48 dp minimum, whatever it measures. */
internal val DeckFieldPadding = 12.dp
private const val MaxFieldLines = 6
private val KeyInset = 1.5.dp
private const val MinKeyScale = 0.92f
private const val MaxKeyScale = 1.35f
private const val HoldMillis = 400L
private const val RepeatMillis = 50L

internal data class DeckBudget(val fieldLines: Int, val pad: Boolean, val row: Boolean)

/**
 * Divides [room], the height that the terminal can spare without a keyboard.
 * The field shrinks first, then the pad goes, and the key row goes last.
 */
internal fun deckBudget(room: Dp, keyboard: Dp, padOpen: Boolean, line: Dp, rowHeight: Dp = DeckRowHeight): DeckBudget {
    val field = maxOf(48.dp, DeckFieldPadding * 2 + line)
    val pad = room >= field + rowHeight + DeckPadHeight
    val row = room - keyboard >= field + rowHeight
    val below = maxOf(keyboard, if (padOpen && pad) DeckPadHeight else 0.dp)
    val text = room - below - (if (row) rowHeight else 0.dp) - DeckFieldPadding * 2
    return DeckBudget(if (row) (text / line).toInt().coerceIn(1, MaxFieldLines) else 1, pad, row)
}

/**
 * One scale for all keys of a strip. Keys that can all fit fill the [viewport]. Otherwise the last visible
 * key is cut near its middle, which shows that more keys follow.
 */
internal fun deckStripScale(widths: IntArray, viewport: Int, min: Float = MinKeyScale): Float {
    val total = widths.sum()
    if (total == 0 || viewport <= 0) return 1f
    val fill = viewport.toFloat() / total
    if (fill >= min) return minOf(fill, MaxKeyScale)
    var best = 1f
    var distance = Float.MAX_VALUE
    var start = 0
    for (width in widths) {
        val low = maxOf(min, viewport / (start + 0.65f * width))
        val high = minOf(MaxKeyScale, viewport / (start + 0.35f * width))
        start += width
        if (low > high) continue
        val scale = 1f.coerceIn(low, high)
        if (abs(scale - 1f) < distance) {
            best = scale
            distance = abs(scale - 1f)
        }
    }
    return best
}

/** A finger that rests on Ctrl or Alt. */
private class DeckPress {
    var down by mutableStateOf(false)
    /** Another finger pressed a key meanwhile, so this press is a chord: it does not arm or lock. */
    var used = false
    var locked = false
}

private class DeckState(c: TerminalController) {
    val locks = KeyBarLocks(c)
    private val ctrl = DeckPress()
    private val alt = DeckPress()
    /** The pad was closed for a keyboard that is not up yet. */
    var awaitsKeyboard = false

    fun press(modifier: KeyBarModifier) = when (modifier) {
        KeyBarModifier.Ctrl -> ctrl
        KeyBarModifier.Alt -> alt
    }

    /** Modifiers of a key that is still down. The strip must not change under that finger. */
    private var chord by mutableStateOf(emptySet<KeyBarModifier>())

    fun applies(modifier: KeyBarModifier) = press(modifier).down || modifier in chord

    fun held(): Set<KeyBarModifier> = KeyBarModifier.entries.filterTo(HashSet()) { press(it).down }

    /** Returns the modifiers for this key, which count even if their finger lifts first. */
    fun keyDown(): Set<KeyBarModifier> {
        val held = held()
        for (modifier in held) press(modifier).used = true
        if (held.isNotEmpty()) chord = held
        return held
    }

    fun keyUp(held: Set<KeyBarModifier>) {
        if (chord === held) chord = emptySet()
    }
}

/** What the keys do now. Without a [state] they are only a picture, for the editor. */
private class DeckInput(
    val state: DeckState? = null,
    val live: Boolean = true,
    val ctrl: Boolean = false,
    val alt: Boolean = false,
    val send: (KeyBarAction, Set<KeyBarModifier>) -> Unit = { _, _ -> },
    val typeKey: () -> Unit = {},
) {
    val works get() = state != null && live
}

/** One control zone that stays in place with and without the soft keyboard. */
internal object DeckKeyBar : KeyBarLayoutSpec {
    @Composable
    private fun alive(ctx: KeyBarContext): Boolean {
        val state by ctx.c.state.collectAsState()
        return state == AttachState.Live || state == AttachState.Connecting
    }

    @Composable
    fun rowShown(ctx: KeyBarContext): Boolean = alive(ctx) && ctx.barFits

    private fun state(ctx: KeyBarContext) = ctx.shared.get(this) { DeckState(ctx.c) }

    @Composable
    private fun input(ctx: KeyBarContext): DeckInput {
        val context = LocalContext.current
        val current by rememberUpdatedState(ctx)
        val state = state(ctx)
        val attach by ctx.c.state.collectAsState()
        val live = attach == AttachState.Live
        val ctrl by ctx.c.ctrlLatched.collectAsState()
        val alt by ctx.c.altLatched.collectAsState()
        val send: (KeyBarAction, Set<KeyBarModifier>) -> Unit = remember(state, context) {
            { action, held -> state.locks.dispatch(action, context, current.onAttachImage, current.toast, held) }
        }
        return DeckInput(
            state, live,
            ctrl = live && (ctrl || state.locks.ctrl || state.applies(KeyBarModifier.Ctrl)),
            alt = live && (alt || state.locks.alt || state.applies(KeyBarModifier.Alt)),
            send = send, typeKey = ctx.onRequestInputFocus,
        )
    }

    @Composable
    override fun AboveInput(ctx: KeyBarContext) {
        if (!rowShown(ctx)) return
        val state = state(ctx)
        state.locks.KeepArmed()
        LaunchedEffect(state) { ctx.c.state.collect { if (it != AttachState.Live) state.locks.clear() } }
        // A modifier that nobody can see must not change what is typed.
        DisposableEffect(state) { onDispose { state.locks.clear() } }
        val config = remember(ctx.settings.keyBar) { ctx.settings.keyBarConfig() }
        DeckRow(config, ctx.wide, Modifier, input(ctx))
    }

    /** Swaps the key pad and the soft keyboard. */
    @Composable
    override fun InputLeading(ctx: KeyBarContext) {
        if (!ctx.padFits) return
        val alive = alive(ctx)
        val open = ctx.padOpen
        val focus = LocalFocusManager.current
        val state = state(ctx)
        val label = stringResource(if (open) R.string.deck_open_keyboard else R.string.deck_open_pad)
        Box(
            Modifier.size(48.dp).keepClickable(enabled = alive, bounded = false, downHaptic = HapticFeedbackType.VirtualKey) {
                if (open) {
                    state.awaitsKeyboard = true
                    ctx.onPadOpen(false)
                    ctx.onRequestInputFocus()
                } else {
                    // A field that keeps the focus can bring the keyboard back over the pad.
                    focus.clearFocus(force = true)
                    ctx.c.dismissKeyboard()
                    // An armed key would silently turn the first number into another key.
                    state.locks.disarm()
                    ctx.onPadOpen(true)
                }
            }.semantics { contentDescription = label },
            contentAlignment = Alignment.Center,
        ) {
            Crossfade(open, animationSpec = LocalKeepMotion.current.timing(150, EmphasizedDecelerate), label = "Key pad") {
                Icon(
                    if (it) Icons.Default.Keyboard else Icons.Default.Dialpad, null,
                    tint = if (alive) K.muted else K.dim, modifier = Modifier.size(20.dp),
                )
            }
        }
    }

    @Composable
    override fun BelowInput(ctx: KeyBarContext) {
        val state = state(ctx)
        val open = ctx.padOpen
        val shown = open && ctx.padFits && alive(ctx)
        val motion = LocalKeepMotion.current
        val density = LocalDensity.current
        val ime = WindowInsets.ime
        val bars = WindowInsets.systemBars
        fun keyboardHeight() = (ime.getBottom(density) - bars.getBottom(density)).coerceAtLeast(0)
        val fraction = remember { Animatable(if (shown) 1f else 0f) }
        // Opening the pad takes the focus away, so a keyboard that is late or leaving does not count.
        LaunchedEffect(ctx.ime, ctx.focused) { if (ctx.ime && ctx.focused && open) ctx.onPadOpen(false) }
        LaunchedEffect(shown) {
            if (shown) {
                state.awaitsKeyboard = false
                // The leaving keyboard uncovers a pad that already has its full height.
                if (keyboardHeight() > 0) fraction.snapTo(1f) else fraction.animateTo(1f, motion.spatial())
            } else {
                // The rising keyboard covers the pad. It may never come, as with a hardware keyboard.
                if (state.awaitsKeyboard || keyboardHeight() > 0) {
                    val full = with(density) { DeckPadHeight.roundToPx() }
                    withTimeoutOrNull(600) { snapshotFlow { keyboardHeight() }.first { it >= full } }
                    state.awaitsKeyboard = false
                }
                fraction.animateTo(0f, motion.spatial())
            }
        }
        BackHandler(enabled = shown && ctx.visible && !ctx.ime) { ctx.onPadOpen(false) }
        val occlusion = ctx.c.occlusion
        DisposableEffect(occlusion) { onDispose { occlusion.bottom = 0 } }
        val present by remember { derivedStateOf { fraction.value > 0f } }
        Box(
            Modifier.fillMaxWidth().clipToBounds().layout { measurable, constraints ->
                val pad = measurable.measure(Constraints.fixed(constraints.maxWidth, DeckPadHeight.roundToPx()))
                val visible = ((pad.height * fraction.value).roundToInt() - keyboardHeight()).coerceAtLeast(0)
                // The terminal is measured after this, in the same pass.
                occlusion.bottom = visible
                layout(pad.width, visible) { pad.place(0, 0) }
            }.background(K.chrome),
        ) {
            if (shown || present) DeckPad(ctx.wide, input(ctx))
        }
    }

    /** The Enter key beside the field. It fills while the field holds text to submit. */
    @Composable
    fun Enter(ctx: KeyBarContext, filled: Boolean, onEnter: ((ctrl: Boolean, alt: Boolean) -> Unit)?) {
        val motion = LocalKeepMotion.current
        val enabled = onEnter != null
        val fill by animateColorAsState(if (filled) K.accent else K.raised, motion.snappy(), label = "Enter")
        val ink by animateColorAsState(if (filled) K.accentFg else if (enabled) K.fg else K.dim, motion.snappy(), label = "Enter icon")
        val label = stringResource(R.string.kb_key_enter)
        val state = state(ctx)
        // The modifiers held when the finger came down count, even if they are let go before it lifts.
        val pressed = remember(state) { arrayOfNulls<Set<KeyBarModifier>>(1) }
        Box(
            Modifier.size(48.dp)
                .pointerInput(state) {
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        val held = state.keyDown()
                        pressed[0] = held
                        try {
                            do {
                                val event = awaitPointerEvent(PointerEventPass.Final)
                            } while (event.changes.any { it.pressed })
                        } finally {
                            pressed[0] = null
                            state.keyUp(held)
                        }
                    }
                }
                .keepClickable(enabled = enabled, bounded = false, downHaptic = HapticFeedbackType.VirtualKey) {
                    val held = pressed[0] ?: state.held()
                    onEnter?.invoke(KeyBarModifier.Ctrl in held, KeyBarModifier.Alt in held)
                }
                .semantics { contentDescription = label }
                .padding(2.dp).clip(KShape.control).background(fill),
            contentAlignment = Alignment.Center,
        ) { DeckIcon(Icons.AutoMirrored.Filled.KeyboardReturn, ink, 20.dp) }
    }
}

@Composable
internal fun DeckKeyBarPreview(config: KeyBarConfig, wide: Boolean, modifier: Modifier = Modifier) =
    DeckRow(config, wide, modifier, remember { DeckInput() })

/** Keys stand for fixed directions, so their icons do not mirror in right-to-left languages. */
@Composable
private fun DeckIcon(icon: ImageVector, ink: Color, size: Dp) {
    CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
        Icon(icon, null, tint = ink, modifier = Modifier.size(size))
    }
}

private enum class DeckTone { Plain, Strong, Strongest }

private class DeckCap(
    val action: KeyBarAction,
    /** The user's own name for the key. */
    val label: String? = null,
    /** Short text on the key when the action name repeats what is already armed. */
    val face: String? = null,
    @StringRes val meaning: Int? = null,
    val tone: DeckTone = DeckTone.Plain,
)

private fun named(key: KeyBarNamedKey, tone: DeckTone = DeckTone.Plain, shift: Boolean = false) =
    DeckCap(KeyBarAction.Named(key, shift = shift), tone = tone)

private fun char(value: String) = DeckCap(KeyBarAction.Char(value))

private fun ctrl(letter: String, @StringRes meaning: Int? = null) =
    DeckCap(KeyBarAction.Char(letter, ctrl = true), meaning = meaning)

private val UpKey = named(KeyBarNamedKey.Up)
private val DownKey = named(KeyBarNamedKey.Down)
private val LeftKey = named(KeyBarNamedKey.Left)
private val RightKey = named(KeyBarNamedKey.Right)
private val CompactArrows = listOf(UpKey, DownKey)
private val WideArrows = listOf(LeftKey, UpKey, DownKey, RightKey)

private val CtrlLetters = listOf(
    "c" to R.string.deck_interrupt, "d" to R.string.deck_end_input, "r" to R.string.deck_search_history,
    "l" to R.string.deck_redraw, "j" to R.string.deck_newline, "a" to R.string.deck_line_start,
    "e" to R.string.deck_line_end, "w" to R.string.deck_delete_word, "u" to R.string.deck_delete_line,
    "k" to R.string.deck_delete_to_end, "z" to R.string.deck_suspend,
    "o" to null, "t" to null, "g" to null, "b" to null, "v" to null, "x" to null,
)

private fun altChord(value: String, @StringRes meaning: Int? = null) =
    DeckCap(KeyBarAction.Char(value, alt = true), face = value.uppercase(), meaning = meaning)

private fun ctrlChords(alt: Boolean) = CtrlLetters.map { (letter, meaning) ->
    DeckCap(KeyBarAction.Char(letter, ctrl = true, alt = alt), face = letter.uppercase(), meaning = meaning.takeUnless { alt })
}

private val CtrlChords = ctrlChords(alt = false)
private val CtrlAltChords = ctrlChords(alt = true)
private val AltChords = listOf(
    DeckCap(KeyBarAction.Named(KeyBarNamedKey.Enter, alt = true), meaning = R.string.deck_newline),
    altChord("b", R.string.deck_previous_word), altChord("f", R.string.deck_next_word), altChord("d", R.string.deck_delete_word),
    DeckCap(KeyBarAction.Named(KeyBarNamedKey.Backspace, alt = true), meaning = R.string.deck_delete_previous_word),
    altChord("p"), altChord("t"), altChord("v"), altChord("."),
)

private val NumberBlock = listOf(
    listOf(char("1"), char("2"), char("3")),
    listOf(char("4"), char("5"), char("6")),
    listOf(char("7"), char("8"), char("9")),
    listOf(char("y"), char("0"), char("n")),
)

private val MoveBlock = listOf(
    listOf(named(KeyBarNamedKey.Home), named(KeyBarNamedKey.Up, DeckTone.Strong), named(KeyBarNamedKey.PageUp)),
    listOf(
        named(KeyBarNamedKey.Left, DeckTone.Strong), named(KeyBarNamedKey.Enter, DeckTone.Strongest),
        named(KeyBarNamedKey.Right, DeckTone.Strong),
    ),
    listOf(named(KeyBarNamedKey.End), named(KeyBarNamedKey.Down, DeckTone.Strong), named(KeyBarNamedKey.PageDown)),
    listOf(char(" "), named(KeyBarNamedKey.Backspace), ctrl("c", R.string.deck_interrupt)),
)

private val ControlBlock = listOf(
    listOf(named(KeyBarNamedKey.Escape), named(KeyBarNamedKey.Tab, shift = true), named(KeyBarNamedKey.Tab), char("/")),
    listOf(ctrl("d"), ctrl("r"), ctrl("l"), ctrl("z")),
    listOf(ctrl("a"), ctrl("e"), ctrl("u"), ctrl("w")),
    listOf(ctrl("o"), ctrl("t"), ctrl("j", R.string.deck_newline), DeckCap(KeyBarAction.App(KeyBarAppAction.Paste))),
)

/** Deck shows these itself, so a copy among the user's keys is left out. */
internal fun KeyBarAction.fixedOnDeck(wide: Boolean): Boolean =
    this is KeyBarAction.Latch || (if (wide) WideArrows else CompactArrows).any { it.action == this }

/** The key as the strip draws it, without touch. */
@Composable
internal fun DeckKeyCap(key: KeyBarKey, modifier: Modifier = Modifier) =
    DeckKey(DeckCap(key.action, key.label), modifier, remember { DeckInput() }, inStrip = true)

private data class DeckChord(val ctrl: Boolean, val alt: Boolean)

@Composable
private fun DeckRow(
    config: KeyBarConfig,
    wide: Boolean,
    modifier: Modifier,
    input: DeckInput,
) {
    val arrows = if (wide) WideArrows else CompactArrows
    val keys = remember(config, wide) { config.keys.filterNot { it.action.fixedOnDeck(wide) } }
    val pitches = remember(keys) { keys.map { it.size.pitchDp } }
    val keysScroll = rememberScrollState()
    val motion = LocalKeepMotion.current
    val height = deckRowHeight(LocalDensity.current.fontScale)
    Row(modifier.fillMaxWidth().height(height).background(K.chrome).claimsPointer().padding(horizontal = 2.5.dp)) {
        DeckModifierKey(KeyBarModifier.Ctrl, input.ctrl, Modifier.width(50.dp).fillMaxHeight(), input)
        DeckModifierKey(KeyBarModifier.Alt, input.alt, Modifier.width(46.dp).fillMaxHeight(), input)
        AnimatedContent(
            targetState = DeckChord(input.ctrl, input.alt),
            modifier = Modifier.weight(1f).fillMaxHeight().clipToBounds(),
            transitionSpec = {
                motion.route(
                    fadeIn(motion.timing(150, EmphasizedDecelerate)) +
                        slideInVertically(motion.timing(150, EmphasizedDecelerate)) { it / 4 },
                    fadeOut(motion.timing(120, EmphasizedAccelerate)),
                )
            },
            label = "Key strip",
        ) { chord ->
            if (!chord.ctrl && !chord.alt) {
                DeckStrip(keysScroll, pitches) {
                    for (item in keys) key(item.id) {
                        DeckKey(DeckCap(item.action, item.label), Modifier, input, scroll = keysScroll)
                    }
                }
            } else {
                val scroll = rememberScrollState()
                DeckStrip(scroll, pitches = null) {
                    val chords = if (!chord.ctrl) AltChords else if (chord.alt) CtrlAltChords else CtrlChords
                    for (cap in chords) DeckKey(cap, Modifier, input, scroll = scroll, wrap = true, inset = 2.dp)
                    DeckButton(
                        stringResource(R.string.deck_type_key), Modifier, K.raised, input, onFire = { input.typeKey() },
                        scroll = scroll, inset = 2.dp,
                    ) { DeckIcon(Icons.Default.Keyboard, K.fg, 20.dp) }
                }
            }
        }
        CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
            Row(Modifier.fillMaxHeight()) {
                for (cap in arrows) DeckKey(cap, Modifier.width(44.dp).fillMaxHeight(), input, ctrl = input.ctrl, alt = input.alt)
            }
        }
    }
}

/**
 * Keys in one scrolling line. Null [pitches] take the width each key needs.
 * All keys change their width together, see [deckStripScale].
 */
@Composable
private fun DeckStrip(scroll: ScrollState, pitches: List<Int>?, content: @Composable () -> Unit) {
    val ground = K.chrome
    // The end of every key, from the start side.
    var ends by remember { mutableStateOf(emptyList<Int>()) }
    Layout(
        content,
        Modifier.fillMaxWidth().drawWithCache {
            val limit = 12.dp.toPx()
            val colors = listOf(ground, ground.copy(alpha = 0f))
            val leftFade = Brush.horizontalGradient(colors, 0f, limit)
            val rightFade = Brush.horizontalGradient(colors, size.width, size.width - limit)
            // Only a key that is cut off fades, so that every whole key stays fully legible.
            fun ContentDrawScope.fade(cut: Int, atStart: Boolean) {
                val next = ends.indexOfFirst { it >= cut }
                if (next < 0 || ends[next] == cut) return
                val shown = if (atStart) ends[next] - cut else cut - (if (next == 0) 0 else ends[next - 1])
                val width = minOf(limit, shown.toFloat())
                val left = atStart == (layoutDirection == LayoutDirection.Ltr)
                drawRect(
                    if (left) leftFade else rightFade,
                    topLeft = Offset(if (left) 0f else size.width - width, 0f), size = Size(width, size.height),
                )
            }
            onDrawWithContent {
                drawContent()
                if (scroll.canScrollBackward) fade(scroll.value, atStart = true)
                if (scroll.canScrollForward) fade(scroll.value + size.width.roundToInt(), atStart = false)
            }
        }.horizontalScroll(scroll),
    ) { measurables, constraints ->
        // The scroll container keeps its own width as the minimum.
        val viewport = constraints.minWidth
        val height = constraints.maxHeight
        val widths = IntArray(measurables.size) { i ->
            pitches?.get(i)?.dp?.roundToPx() ?: maxOf(44.dp.roundToPx(), measurables[i].maxIntrinsicWidth(height))
        }
        // A key that is as wide as its text has nothing to give up.
        val scale = deckStripScale(widths, viewport, min = if (pitches == null) 1f else MinKeyScale)
        var used = 0
        var left = 0
        val keys = measurables.mapIndexed { i, key ->
            used += widths[i]
            val right = (used * scale).roundToInt()
            key.measure(Constraints.fixed(right - left, height)).also { left = right }
        }
        var end = 0
        ends = keys.map { key -> end += key.width; end }
        layout(maxOf(left, viewport), height) {
            var x = 0
            for (key in keys) {
                key.placeRelative(x, 0)
                x += key.width
            }
        }
    }
}

@Composable
private fun DeckPad(wide: Boolean, input: DeckInput) = CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
    Row(
        Modifier.fillMaxSize().claimsPointer().padding(horizontal = 2.5.dp, vertical = 4.dp),
        horizontalArrangement = if (wide) Arrangement.SpaceBetween else Arrangement.spacedBy(8.dp),
    ) {
        if (wide) {
            DeckBlock(NumberBlock, Modifier.weight(3f, fill = false).widthIn(max = 72.dp * 3), input)
            DeckBlock(ControlBlock, Modifier.weight(4f, fill = false).widthIn(max = 72.dp * 4).padding(horizontal = 8.dp), input)
            DeckBlock(MoveBlock, Modifier.weight(3f, fill = false).widthIn(max = 72.dp * 3), input)
        } else {
            DeckBlock(NumberBlock, Modifier.weight(1f), input)
            DeckBlock(MoveBlock, Modifier.weight(1f), input)
        }
    }
}

@Composable
private fun DeckBlock(rows: List<List<DeckCap>>, modifier: Modifier, input: DeckInput) {
    Column(modifier.fillMaxWidth()) {
        for (row in rows) Row(Modifier.fillMaxWidth().height(PadRowHeight)) {
            for (cap in row) DeckKey(
                cap, Modifier.weight(1f).fillMaxHeight(), input, inset = KeyInset, fontSize = 16.sp,
                ctrl = input.ctrl, alt = input.alt,
            )
        }
    }
}

private fun KeyBarAction.with(ctrl: Boolean, alt: Boolean): KeyBarAction = when (this) {
    is KeyBarAction.Named -> copy(ctrl = this.ctrl || ctrl, alt = this.alt || alt)
    is KeyBarAction.Char -> copy(ctrl = this.ctrl || ctrl, alt = this.alt || alt)
    else -> this
}

private fun KeyBarAction.hasCtrl() = this is KeyBarAction.Named && ctrl || this is KeyBarAction.Char && ctrl
private fun KeyBarAction.hasAlt() = this is KeyBarAction.Named && alt || this is KeyBarAction.Char && alt
private fun KeyBarAction.interrupts() = this is KeyBarAction.Char && ctrl && !alt && value.equals("c", ignoreCase = true)

private fun KeyBarAction.repeats() = this is KeyBarAction.Named && when (key) {
    KeyBarNamedKey.Up, KeyBarNamedKey.Down, KeyBarNamedKey.Left, KeyBarNamedKey.Right,
    KeyBarNamedKey.Backspace, KeyBarNamedKey.PageUp, KeyBarNamedKey.PageDown -> true
    else -> false
}

private fun DeckCap.icon(inStrip: Boolean): ImageVector? = when (val a = action) {
    // An Alt chord shows its key alone: the armed Alt key is right beside it.
    is KeyBarAction.Named -> if (a.ctrl || a.shift || (a.alt && meaning == null)) null else when (a.key) {
        KeyBarNamedKey.Up -> Icons.Default.KeyboardArrowUp
        KeyBarNamedKey.Down -> Icons.Default.KeyboardArrowDown
        KeyBarNamedKey.Left -> Icons.AutoMirrored.Filled.KeyboardArrowLeft
        KeyBarNamedKey.Right -> Icons.AutoMirrored.Filled.KeyboardArrowRight
        KeyBarNamedKey.Enter -> Icons.AutoMirrored.Filled.KeyboardReturn
        KeyBarNamedKey.Backspace -> Icons.AutoMirrored.Filled.Backspace
        else -> null
    }
    is KeyBarAction.Char -> Icons.Default.SpaceBar.takeIf { a.value == " " && !a.ctrl && !a.alt }
    is KeyBarAction.App -> when (a.operation) {
        KeyBarAppAction.Keyboard -> Icons.Default.Keyboard
        // The word does not fit there in every language.
        KeyBarAppAction.Paste -> Icons.Default.ContentPaste.takeIf { inStrip }
        else -> null
    }
    else -> null
}

/**
 * @param wrap The key is as wide as its text, instead of the text fitting the key.
 * @param ctrl The key will be sent with Ctrl, which its face must show. The same for [alt].
 */
@Composable
private fun DeckKey(
    cap: DeckCap,
    modifier: Modifier,
    input: DeckInput,
    scroll: ScrollState? = null,
    inStrip: Boolean = scroll != null,
    wrap: Boolean = false,
    inset: Dp = 4.dp,
    fontSize: TextUnit = 14.sp,
    ctrl: Boolean = false,
    alt: Boolean = false,
) {
    val action = cap.action.with(ctrl, alt)
    val addsCtrl = action.hasCtrl() && !cap.action.hasCtrl()
    val addsAlt = action.hasAlt() && !cap.action.hasAlt()
    val name = actionName(action)
    val label = cap.label ?: cap.face ?: actionName(cap.action, compact = true)
    val meaning = cap.meaning?.takeIf { action == cap.action }?.let { stringResource(it) }
    val description = when {
        cap.label != null || cap.action is KeyBarAction.Text -> stringResource(R.string.kb_labeled_action, label, name)
        meaning != null -> stringResource(R.string.kb_labeled_action, name, meaning)
        else -> name
    }
    val fill = when (cap.tone) {
        DeckTone.Plain -> K.raised
        DeckTone.Strong -> K.hover
        DeckTone.Strongest -> lerp(K.hover, K.fg, 0.18f)
    }
    val ink = when {
        input.state != null && !input.live -> K.dim
        addsCtrl || addsAlt -> K.accentText
        action.interrupts() -> K.error
        else -> K.fg
    }
    val small = if (addsAlt) stringResource(R.string.kb_alt) else meaning
    DeckButton(
        description, modifier, fill, input, onFire = { held -> input.send(cap.action, held) },
        repeats = cap.action.repeats(), scroll = scroll, inset = inset,
    ) {
        val icon = if (cap.label == null) cap.icon(inStrip) else null
        DeckLegend(
            Modifier.padding(horizontal = if (wrap) 8.dp else 1.dp), smallAbove = addsAlt,
            small = small?.let { text ->
                {
                    Text(text, color = if (ink == K.fg) K.muted else ink, fontSize = 12.sp, lineHeight = 14.sp,
                        style = tightLine(), maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                }
            },
        ) {
            if (icon == null) {
                DeckLabel(if (addsCtrl) "^$label" else label, ink, fontSize, fit = !wrap)
            } else {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (addsCtrl) DeckLabel("^", ink, fontSize, fit = false)
                    DeckIcon(icon, ink, if (small != null) 16.dp else 20.dp)
                }
            }
        }
    }
}

/** Centers text in its line. A font that is taller than the line, as for Korean, still gets its full height. */
@Composable
private fun tightLine() = LocalTextStyle.current.copy(
    lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
)

@Composable
private fun DeckLabel(text: String, ink: Color, size: TextUnit, fit: Boolean) {
    Text(
        text, color = ink, fontFamily = Mono, fontSize = size, lineHeight = 16.sp, style = tightLine(),
        autoSize = if (fit) TextAutoSize.StepBased(minFontSize = 12.sp, maxFontSize = size, stepSize = 0.5.sp) else null,
        maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis, textAlign = TextAlign.Center,
    )
}

/**
 * The face of a key: one main element, and a [small] one that is left out where it does not fit.
 * Screen readers use the description of the key instead.
 */
@Composable
private fun DeckLegend(
    modifier: Modifier = Modifier,
    smallAbove: Boolean,
    small: (@Composable () -> Unit)?,
    main: @Composable () -> Unit,
) {
    Layout(
        content = { main(); small?.invoke() },
        modifier = modifier.clearAndSetSemantics {},
        measurePolicy = if (smallAbove) SmallAbove else SmallBelow,
    )
}

private val SmallAbove = LegendPolicy(smallAbove = true)
private val SmallBelow = LegendPolicy(smallAbove = false)

private class LegendPolicy(private val smallAbove: Boolean) : MeasurePolicy {
    override fun MeasureScope.measure(measurables: List<Measurable>, constraints: Constraints): MeasureResult {
        val room = constraints.copy(minWidth = 0, minHeight = 0)
        val main = measurables[0].measure(room)
        val small = measurables.getOrNull(1)?.takeIf { it.maxIntrinsicWidth(room.maxHeight) <= room.maxWidth }
            ?.measure(room)?.takeIf { main.height + it.height <= room.maxHeight }
        val width = maxOf(main.width, small?.width ?: 0)
        return layout(width, main.height + (small?.height ?: 0)) {
            small?.place((width - small.width) / 2, if (smallAbove) 0 else main.height)
            main.place((width - main.width) / 2, if (smallAbove) small?.height ?: 0 else 0)
        }
    }

    // The default would measure with a made-up height, in which the small line never fits.
    override fun IntrinsicMeasureScope.maxIntrinsicWidth(measurables: List<IntrinsicMeasurable>, height: Int): Int =
        measurables.maxOf { it.maxIntrinsicWidth(height) }
}

@Composable
private fun DeckModifierKey(
    modifier: KeyBarModifier,
    armed: Boolean,
    size: Modifier,
    input: DeckInput,
) {
    val action = remember(modifier) { KeyBarAction.Latch(modifier) }
    val locks = input.state?.locks
    val press = input.state?.press(modifier)
    val locked = input.live && locks?.get(modifier) == true
    val motion = LocalKeepMotion.current
    val fill by animateColorAsState(
        if (locked) K.accent else if (armed) K.selected else K.raised, motion.snappy(), label = "Modifier",
    )
    val ink = when {
        input.state != null && !input.live -> K.dim
        locked -> K.accentFg
        armed -> K.accentText
        else -> K.fg
    }
    DeckButton(
        actionName(action), size, fill, input, onFire = { held -> input.send(action, held) },
        outline = K.ring.takeIf { armed && !locked },
        status = stringResource(if (locked) R.string.kbg_locked else if (armed) R.string.kb_latched else R.string.kb_unlatched),
        holdLabel = stringResource(if (locked) R.string.kbg_unlock else R.string.kbg_lock),
        onHold = {
            locks?.toggle(modifier)
            press?.locked = locks?.get(modifier) == true
        },
        press = press,
        onLift = {
            // A long hold locked it before the other finger made this a chord.
            if (press != null && locks != null && press.used && press.locked && locks[modifier]) locks.toggle(modifier)
        },
    ) {
        DeckLegend(
            Modifier.padding(horizontal = 1.dp), smallAbove = true,
            small = if (locked) ({ DeckIcon(Icons.Default.Lock, ink, 12.dp) }) else null,
        ) { DeckLabel(actionName(action, compact = true), ink, 14.sp, fit = true) }
    }
}

/**
 * A key cap. The whole area given by [modifier] takes the touch; [inset] separates the visible caps.
 * @param onFire Gets the modifiers that other fingers hold.
 * @param press Set for a modifier key, which other fingers can combine with while it is down.
 */
@Composable
private fun DeckButton(
    description: String,
    modifier: Modifier,
    fill: Color,
    input: DeckInput,
    onFire: (Set<KeyBarModifier>) -> Unit,
    repeats: Boolean = false,
    scroll: ScrollState? = null,
    inset: Dp = 4.dp,
    outline: Color? = null,
    status: String? = null,
    holdLabel: String? = null,
    onHold: (() -> Unit)? = null,
    press: DeckPress? = null,
    onLift: () -> Unit = {},
    content: @Composable BoxScope.() -> Unit,
) {
    var pressed by remember { mutableStateOf(false) }
    var focused by remember { mutableStateOf(false) }
    val haptic = LocalHapticFeedback.current
    val fire by rememberUpdatedState({ again: Boolean, held: Set<KeyBarModifier> ->
        haptic.performHapticFeedback(if (again) HapticFeedbackType.SegmentTick else HapticFeedbackType.VirtualKey)
        onFire(held)
    })
    val lift by rememberUpdatedState(onLift)
    val hold by rememberUpdatedState({
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        onHold?.invoke()
    })
    val holds = onHold != null
    val state = input.state
    val touch = if (!input.works) Modifier else Modifier.pointerInput(repeats, holds, scroll, state, press) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            pressed = true
            var modifiers = emptySet<KeyBarModifier>()
            if (press == null) modifiers = state?.keyDown() ?: modifiers else {
                press.used = false
                press.locked = false
                press.down = true
            }
            try {
                val scrolls = scroll != null && scroll.maxValue > 0
                // A touch that stops a fling belongs to the strip.
                if (scrolls && awaitPointerEvent(PointerEventPass.Final).changes.any { it.id == down.id && it.isConsumed }) {
                    return@awaitEachGesture
                }
                var fired = false
                var held = false
                var deadline: Long? = null
                if (repeats && !scrolls) {
                    fire(false, modifiers)
                    fired = true
                }
                if (repeats || holds) deadline = SystemClock.uptimeMillis() + HoldMillis
                while (true) {
                    val due = deadline
                    val event = if (due == null) awaitPointerEvent() else {
                        withTimeoutOrNull((due - SystemClock.uptimeMillis()).coerceAtLeast(1)) { awaitPointerEvent() }
                    }
                    if (event == null) {
                        if (!repeats) {
                            held = true
                            deadline = null
                            if (press?.used != true) hold()
                        } else {
                            fire(fired, if (fired) state?.held() ?: modifiers else modifiers)
                            deadline = SystemClock.uptimeMillis() + RepeatMillis
                            fired = true
                        }
                        continue
                    }
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    if (change.isConsumed || change.isOutOfBounds(size, Size.Zero)) break
                    if (!change.pressed) {
                        if (!fired && !held && press?.used != true) fire(false, modifiers)
                        break
                    }
                    // Only a finger that rests may start repeating in a strip that scrolls.
                    if (scrolls && !fired && (change.position - down.position).getDistance() > viewConfiguration.touchSlop) {
                        deadline = null
                    }
                    // The strip takes over a scroll after this key has seen the move.
                    if (scrolls && awaitPointerEvent(PointerEventPass.Final).changes.any { it.id == down.id && it.isConsumed }) break
                }
            } finally {
                pressed = false
                state?.keyUp(modifiers)
                if (press != null) {
                    lift()
                    press.down = false
                }
            }
        }
    }
    val inputMode = LocalInputModeManager.current
    val keyDown = remember { BooleanArray(1) }
    val keyboard = if (!input.works) Modifier else Modifier
        .onFocusChanged {
            focused = it.isFocused
            if (!focused) keyDown[0] = false
        }
        // A touch must leave the focus, and with it the soft keyboard, on the text field.
        .focusProperties { canFocus = inputMode.inputMode != InputMode.Touch }
        .onKeyEvent { event ->
            when (event.key) {
                Key.Enter, Key.NumPadEnter, Key.Spacebar, Key.DirectionCenter -> {
                    val down = event.type == KeyEventType.KeyDown
                    // Holding the hardware key repeats its down event.
                    if (if (repeats) down else !down && keyDown[0]) fire(repeats && keyDown[0], state?.held().orEmpty())
                    keyDown[0] = down
                    true
                }
                else -> false
            }
        }
        .focusable()
    val motion = LocalKeepMotion.current
    val sink = animateFloatAsState(
        if (pressed) 1f else 0f, motion.timing(if (pressed) 50 else 180, EmphasizedDecelerate), label = "Key press",
    )
    val shade = K.fg.copy(alpha = 0.12f)
    Box(
        modifier.then(touch).semantics(mergeDescendants = true) {
            contentDescription = description
            if (status != null) stateDescription = status
            if (state != null) role = Role.Button
            if (input.works) {
                onClick { fire(false, state?.held().orEmpty()); true }
                if (holds) onLongClick(holdLabel) { hold(); true }
            } else if (state != null) disabled()
        }.then(keyboard)
            // Around the cap, because a locked key can have the color of the ring.
            .then(if (focused && input.works) Modifier.border(2.dp, K.ring, KShape.key) else Modifier)
            .padding(horizontal = KeyInset, vertical = inset)
            .graphicsLayer {
                scaleX = 1f - 0.05f * sink.value
                scaleY = scaleX
            }
            .clip(KShape.key).background(fill)
            .then(if (outline != null) Modifier.border(1.5.dp, outline, KShape.key) else Modifier)
            .drawWithContent {
                drawContent()
                if (pressed) drawRect(shade)
            },
        contentAlignment = Alignment.Center,
        content = content,
    )
}

/** A finger that starts on the keys never opens the sidebar. */
@Composable
private fun Modifier.claimsPointer(): Modifier {
    val target = LocalListGestureTarget.current ?: return this
    return pointerInput(target) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            target.keyBarClaimsPointer = true
            try {
                do { val event = awaitPointerEvent(PointerEventPass.Initial) } while (event.changes.any { it.pressed })
            } finally {
                target.keyBarClaimsPointer = false
            }
        }
    }
}
