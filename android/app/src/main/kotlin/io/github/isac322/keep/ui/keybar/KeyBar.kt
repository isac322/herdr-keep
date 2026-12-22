package io.github.isac322.keep.ui.keybar

import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.expandIn
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkOut
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.KeyboardReturn
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.ViewConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import io.github.isac322.keep.R
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.term.TerminalController
import io.github.isac322.keep.ui.EmphasizedAccelerate
import io.github.isac322.keep.ui.EmphasizedDecelerate
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KButton
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.Mono
import io.github.isac322.keep.ui.Tone
import io.github.isac322.keep.ui.keepClickable

@Composable
fun KeyBar(c: TerminalController, settings: Settings, onAttachImage: () -> Unit, onEdit: () -> Unit, toast: (String) -> Unit) {
    val config = remember(settings.keyBar) { KeyBarConfig.decode(settings.keyBar) }
    val ctrl by c.ctrlLatched.collectAsState()
    val alt by c.altLatched.collectAsState()
    val context = LocalContext.current
    key(c) {
        KeyBarStrip(config, ctrl = ctrl, alt = alt, onEdit = onEdit) { action ->
            c.dispatchKeyBarAction(action, context, onAttachImage, toast)
        }
    }
}

internal fun TerminalController.dispatchKeyBarAction(
    action: KeyBarAction,
    context: Context,
    onAttachImage: () -> Unit,
    toast: (String) -> Unit,
) {
    when (action) {
        is KeyBarAction.Named -> barKey(action.key.toTermKey(), action.ctrl, action.alt, action.shift)
        is KeyBarAction.Char -> barCharacter(action.value, action.ctrl, action.alt)
        is KeyBarAction.Text -> {
            if (!barPaste(action.value, enter = action.enter)) toast(context.getString(R.string.kb_not_connected))
        }
        is KeyBarAction.Latch -> {
            val latch = when (action.modifier) {
                KeyBarModifier.Ctrl -> ctrlLatched
                KeyBarModifier.Alt -> altLatched
            }
            latch.value = !latch.value
        }
        is KeyBarAction.App -> when (action.operation) {
            KeyBarAppAction.Paste -> {
                val clip = context.getSystemService(ClipboardManager::class.java)?.primaryClip
                val text = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()
                if (text.isNullOrEmpty()) toast(context.getString(R.string.kb_clipboard_empty))
                else if (!barPaste(text)) toast(context.getString(R.string.kb_not_connected))
            }
            KeyBarAppAction.AttachImage -> onAttachImage()
            KeyBarAppAction.Keyboard -> toggleKeyboard()
        }
    }
}

/** The editor uses the same measurement, with no terminal action callback. */
@Composable
internal fun KeyBarStrip(
    config: KeyBarConfig,
    modifier: Modifier = Modifier,
    ctrl: Boolean = false,
    alt: Boolean = false,
    onEdit: (() -> Unit)? = null,
    onKey: ((KeyBarAction) -> Unit)? = null,
) {
    var expanded by remember { mutableStateOf(false) }
    val density = LocalDensity.current
    val defaultViewConfiguration = LocalViewConfiguration.current
    // The configured pitch is the entire hit region, including its visual inset.
    val exactTargets = remember(defaultViewConfiguration) {
        object : ViewConfiguration by defaultViewConfiguration {
            override val minimumTouchTargetSize = DpSize.Zero
        }
    }
    BackHandler(enabled = expanded) { expanded = false }
    BoxWithConstraints(modifier.fillMaxWidth().background(K.chrome)) {
        val width = constraints.maxWidth
        val layout = remember(config, width, density) {
            KeyBarLayout.fit(config, width) { dp -> with(density) { dp.dp.roundToPx() } }
        }
        val onKeyPress: ((KeyBarAction) -> Unit)? = onKey?.let { send ->
            { action ->
                if (action !is KeyBarAction.Latch) expanded = false
                send(action)
            }
        }
        CompositionLocalProvider(LocalViewConfiguration provides exactTargets) {
            Column(Modifier.fillMaxWidth()) {
                for (row in layout.rows) {
                    Row(Modifier.fillMaxWidth().height(44.dp)) {
                        for (slot in row.keys) key(slot.key.id) {
                            ShortcutTile(slot.key, Modifier.width(with(density) { slot.width.toDp() }), ctrl, alt, onKeyPress)
                        }
                        row.moreWidth?.let { more ->
                            if (row.keys.isEmpty()) Spacer(Modifier.weight(1f))
                            KeyTile(
                                label = "",
                                description = stringResource(if (expanded) R.string.kb_close_more else R.string.kb_more_keys),
                                icon = Icons.Default.MoreHoriz,
                                modifier = Modifier.width(with(density) { more.toDp() }),
                                active = expanded,
                                onClick = { expanded = !expanded },
                                onLongClick = onEdit?.let { edit -> { expanded = false; edit() } },
                            )
                        }
                    }
                }
            }
        }
        KeyBarOverflow(
            expanded, layout.overflow, minOf(maxWidth, 420.dp), ctrl, alt, onKeyPress,
            onEdit = onEdit?.let { edit -> { expanded = false; edit() } },
            onClose = { expanded = false },
        )
    }
}

@Composable
private fun KeyBarOverflow(
    expanded: Boolean,
    keys: List<KeyBarKey>,
    width: Dp,
    ctrl: Boolean,
    alt: Boolean,
    onKey: ((KeyBarAction) -> Unit)?,
    onEdit: (() -> Unit)?,
    onClose: () -> Unit,
) {
    val visibility = remember { MutableTransitionState(false) }
    visibility.targetState = expanded
    if (!visibility.currentState && !visibility.targetState && visibility.isIdle) return

    val motion = LocalKeepMotion.current
    // Non-modal so opening shortcuts won't steal an active terminal/composer IME.
    Popup(KeyBarPopupPosition, properties = PopupProperties(focusable = false, dismissOnClickOutside = false)) {
        AnimatedVisibility(
            visibleState = visibility,
            enter = fadeIn(motion.timing(200, EmphasizedDecelerate)) +
                expandIn(motion.timing(200, EmphasizedDecelerate), expandFrom = Alignment.BottomEnd),
            exit = fadeOut(motion.timing(150, EmphasizedAccelerate)) +
                shrinkOut(motion.timing(150, EmphasizedAccelerate), shrinkTowards = Alignment.BottomEnd),
        ) {
            Column(Modifier.width(width).heightIn(max = 320.dp).background(K.popover).border(1.dp, K.border)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        stringResource(R.string.kb_more_keys),
                        color = K.fg,
                        style = MaterialTheme.typography.titleSmall,
                        modifier = Modifier.weight(1f).padding(start = 12.dp),
                    )
                    val close = stringResource(R.string.kb_close_more)
                    Box(
                        Modifier.size(48.dp).keepClickable(enabled = expanded, bounded = false, onClick = onClose)
                            .semantics { contentDescription = close },
                        contentAlignment = Alignment.Center,
                    ) { Icon(Icons.Default.Close, null, tint = K.muted, modifier = Modifier.size(20.dp)) }
                }
                if (keys.isEmpty()) {
                    Text(
                        stringResource(R.string.kb_no_overflow),
                        color = K.muted,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.padding(start = 12.dp, end = 12.dp, bottom = 12.dp),
                    )
                } else {
                    val tileWidth = 112.dp * LocalDensity.current.fontScale.coerceAtLeast(1f)
                    val columns = ((width - 8.dp) / tileWidth).toInt().coerceIn(1, 3)
                    val send = onKey.takeIf { expanded }
                    Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(horizontal = 4.dp)) {
                        for (start in keys.indices step columns) {
                            Row(Modifier.fillMaxWidth()) {
                                for (column in 0 until columns) {
                                    val i = start + column
                                    if (i < keys.size) key(keys[i].id) {
                                        ShortcutTile(keys[i], Modifier.weight(1f), ctrl, alt, send, inOverflow = true)
                                    } else Spacer(Modifier.weight(1f))
                                }
                            }
                        }
                    }
                }
                if (onEdit != null) {
                    KButton(stringResource(R.string.kb_edit), onEdit, Modifier.fillMaxWidth().heightIn(min = 48.dp),
                        Tone.Quiet, enabled = expanded)
                }
            }
        }
    }
}

private object KeyBarPopupPosition : PopupPositionProvider {
    override fun calculatePosition(
        anchorBounds: IntRect,
        windowSize: IntSize,
        layoutDirection: LayoutDirection,
        popupContentSize: IntSize,
    ): IntOffset {
        val above = anchorBounds.top - popupContentSize.height
        val below = anchorBounds.bottom
        val maxY = (windowSize.height - popupContentSize.height).coerceAtLeast(0)
        val y = if (above >= 0 || below > maxY) above else below
        val x = if (layoutDirection == LayoutDirection.Ltr) anchorBounds.right - popupContentSize.width else anchorBounds.left
        return IntOffset(x.coerceIn(0, (windowSize.width - popupContentSize.width).coerceAtLeast(0)), y.coerceIn(0, maxY))
    }
}

@Composable
private fun ShortcutTile(
    key: KeyBarKey,
    modifier: Modifier,
    ctrl: Boolean,
    alt: Boolean,
    onKey: ((KeyBarAction) -> Unit)?,
    inOverflow: Boolean = false,
) {
    val action = key.action
    val active = when ((action as? KeyBarAction.Latch)?.modifier) {
        KeyBarModifier.Ctrl -> ctrl
        KeyBarModifier.Alt -> alt
        null -> null
    }
    val description = actionName(action)
    val label = key.label ?: if (inOverflow && action !is KeyBarAction.Text) description else actionName(action, compact = true)
    KeyTile(
        label = label,
        description = if (key.label != null || action is KeyBarAction.Text) {
            stringResource(R.string.kb_labeled_action, label, description)
        } else description,
        icon = if (key.label == null && !inOverflow) action.icon() else null,
        modifier = modifier,
        active = active == true,
        status = active?.let { stringResource(if (it) R.string.kb_latched else R.string.kb_unlatched) },
        onClick = onKey?.let { send -> { send(action) } },
        wrapLabel = inOverflow,
    )
}

@Composable
private fun KeyTile(
    label: String,
    description: String,
    icon: ImageVector?,
    modifier: Modifier,
    active: Boolean = false,
    status: String? = null,
    onClick: (() -> Unit)?,
    onLongClick: (() -> Unit)? = null,
    wrapLabel: Boolean = false,
) {
    val interaction = if (onClick == null) Modifier else Modifier.keepClickable(
        onClick = onClick, onLong = onLongClick, downHaptic = HapticFeedbackType.VirtualKey,
        longLabel = stringResource(R.string.kb_edit),
    )
    Box(modifier.then(interaction).semantics {
        contentDescription = description
        if (status != null) stateDescription = status
    }) {
        val shape = RoundedCornerShape(8.dp)
        var face = Modifier.padding(2.dp).background(if (active) K.selected else K.raised, shape)
        if (active) face = face.border(1.dp, K.ring, shape)
        val faceSize = if (wrapLabel) {
            Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(horizontal = 6.dp, vertical = 8.dp)
        } else Modifier.fillMaxSize()
        Box(face.then(faceSize).clipToBounds(), contentAlignment = Alignment.Center) {
            if (icon != null) {
                Icon(icon, null, tint = K.fg, modifier = Modifier.size(20.dp))
            } else {
                Text(
                    label,
                    color = if (active) K.accentText else K.fg,
                    fontFamily = Mono,
                    fontSize = 14.sp,
                    autoSize = if (wrapLabel) null else androidx.compose.foundation.text.TextAutoSize.StepBased(
                        minFontSize = 8.sp, maxFontSize = 14.sp, stepSize = 0.5.sp,
                    ),
                    maxLines = if (wrapLabel) Int.MAX_VALUE else 1,
                    overflow = if (wrapLabel) TextOverflow.Clip else TextOverflow.Ellipsis,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.clearAndSetSemantics {},
                )
            }
        }
    }
}

private fun KeyBarAction.icon(): ImageVector? {
    if (this !is KeyBarAction.Named || ctrl || alt || shift) return null
    return when (key) {
        KeyBarNamedKey.Up -> Icons.Default.KeyboardArrowUp
        KeyBarNamedKey.Down -> Icons.Default.KeyboardArrowDown
        KeyBarNamedKey.Left -> Icons.AutoMirrored.Filled.KeyboardArrowLeft
        KeyBarNamedKey.Right -> Icons.AutoMirrored.Filled.KeyboardArrowRight
        KeyBarNamedKey.Enter -> Icons.AutoMirrored.Filled.KeyboardReturn
        else -> null
    }
}

@Composable
internal fun actionName(action: KeyBarAction, compact: Boolean = false): String = when (action) {
    is KeyBarAction.Named -> if (compact && action.key == KeyBarNamedKey.Tab && action.shift && !action.ctrl && !action.alt) {
        stringResource(R.string.kb_shift_tab)
    } else {
        chordName(stringResource(action.key.nameResource(compact)), action.ctrl, action.alt, action.shift, compact)
    }
    is KeyBarAction.Char -> {
        val asciiLetter = action.value.singleOrNull()?.let { it in 'a'..'z' || it in 'A'..'Z' } == true
        if (compact && action.ctrl && !action.alt && asciiLetter) {
            "^${action.value.uppercase()}"
        } else {
            val base = when {
                action.value == " " -> stringResource(R.string.kb_key_space)
                action.value == "/" && !compact -> stringResource(R.string.kb_key_slash)
                asciiLetter && (action.ctrl || action.alt) -> action.value.uppercase()
                else -> action.value
            }
            chordName(base, action.ctrl, action.alt, shift = false, compact = compact)
        }
    }
    is KeyBarAction.Text -> if (compact) {
        action.shortLabel() ?: stringResource(R.string.kb_text_short)
    } else {
        stringResource(if (action.enter) R.string.kb_text_with_enter else R.string.kb_text_paste)
    }
    is KeyBarAction.Latch -> stringResource(action.modifier.nameResource(compact))
    is KeyBarAction.App -> stringResource(action.operation.nameResource(compact))
}

private fun KeyBarAction.Text.shortLabel(): String? {
    val start = value.indexOfFirst { !it.isWhitespace() }
    if (start < 0) return null
    var end = minOf(value.length, start + KeyBarConfig.MAX_LABEL_LENGTH)
    if (end < value.length && value[end - 1].isHighSurrogate()) end--
    return value.substring(start, end)
}

@Composable
private fun chordName(base: String, ctrl: Boolean, alt: Boolean, shift: Boolean, compact: Boolean): String {
    if (!ctrl && !alt && !shift) return base
    val control = if (ctrl) stringResource(KeyBarModifier.Ctrl.nameResource(compact)) else null
    val alternate = if (alt) stringResource(KeyBarModifier.Alt.nameResource(compact)) else null
    val shifted = if (shift) stringResource(if (compact) R.string.kb_shift_short else R.string.kb_shift) else null
    return buildString {
        if (control != null) append(control).append('+')
        if (alternate != null) append(alternate).append('+')
        if (shifted != null) append(shifted).append('+')
        append(base)
    }
}

@StringRes
internal fun KeyBarNamedKey.nameResource(compact: Boolean = false): Int = when (this) {
    KeyBarNamedKey.Enter -> R.string.kb_key_enter
    KeyBarNamedKey.Tab -> R.string.kb_key_tab
    KeyBarNamedKey.Backspace -> if (compact) R.string.kb_key_backspace_short else R.string.kb_key_backspace
    KeyBarNamedKey.Escape -> if (compact) R.string.kb_key_escape_short else R.string.kb_key_escape
    KeyBarNamedKey.Up -> if (compact) R.string.kb_key_up_short else R.string.kb_key_up
    KeyBarNamedKey.Down -> if (compact) R.string.kb_key_down_short else R.string.kb_key_down
    KeyBarNamedKey.Left -> if (compact) R.string.kb_key_left_short else R.string.kb_key_left
    KeyBarNamedKey.Right -> if (compact) R.string.kb_key_right_short else R.string.kb_key_right
    KeyBarNamedKey.Home -> R.string.kb_key_home
    KeyBarNamedKey.End -> R.string.kb_key_end
    KeyBarNamedKey.PageUp -> if (compact) R.string.kb_key_page_up_short else R.string.kb_key_page_up
    KeyBarNamedKey.PageDown -> if (compact) R.string.kb_key_page_down_short else R.string.kb_key_page_down
    KeyBarNamedKey.Delete -> if (compact) R.string.kb_key_delete_short else R.string.kb_key_delete
    KeyBarNamedKey.Insert -> if (compact) R.string.kb_key_insert_short else R.string.kb_key_insert
}

@StringRes
internal fun KeyBarModifier.nameResource(compact: Boolean = false): Int = when (this) {
    KeyBarModifier.Ctrl -> if (compact) R.string.kb_ctrl else R.string.kb_control
    KeyBarModifier.Alt -> R.string.kb_alt
}

@StringRes
internal fun KeyBarAppAction.nameResource(compact: Boolean = false): Int = when (this) {
    KeyBarAppAction.Paste -> if (compact) R.string.kb_paste else R.string.kb_paste_clipboard
    KeyBarAppAction.AttachImage -> if (compact) R.string.kb_image else R.string.kb_attach_image
    KeyBarAppAction.Keyboard -> if (compact) R.string.kb_keyboard else R.string.kb_toggle_keyboard
}

private fun KeyBarNamedKey.toTermKey(): TermKey = when (this) {
    KeyBarNamedKey.Enter -> TermKey.ENTER
    KeyBarNamedKey.Tab -> TermKey.TAB
    KeyBarNamedKey.Backspace -> TermKey.BACKSPACE
    KeyBarNamedKey.Escape -> TermKey.ESCAPE
    KeyBarNamedKey.Up -> TermKey.UP
    KeyBarNamedKey.Down -> TermKey.DOWN
    KeyBarNamedKey.Left -> TermKey.LEFT
    KeyBarNamedKey.Right -> TermKey.RIGHT
    KeyBarNamedKey.Home -> TermKey.HOME
    KeyBarNamedKey.End -> TermKey.END
    KeyBarNamedKey.PageUp -> TermKey.PAGE_UP
    KeyBarNamedKey.PageDown -> TermKey.PAGE_DOWN
    KeyBarNamedKey.Delete -> TermKey.DELETE
    KeyBarNamedKey.Insert -> TermKey.INSERT
}
