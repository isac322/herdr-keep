package io.github.isac322.keep.ui

import android.os.SystemClock
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.indication
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun StatusDot(color: Color, size: Dp = 8.dp) {
    Box(Modifier.size(size).clip(CircleShape).background(color))
}

private class TouchClickGate(var cancelled: Boolean = false)

@Composable
internal fun Modifier.keepClickable(
    enabled: Boolean = true,
    bounded: Boolean = true,
    longLabel: String? = null,
    onLong: (() -> Unit)? = null,
    holdMillis: Long? = null,
    previewMillis: Long? = null,
    onPreview: ((Boolean) -> Unit)? = null,
    downHaptic: HapticFeedbackType? = null,
    immediate: Boolean = false,
    onClick: () -> Unit,
): Modifier {
    val effect = ripple(bounded = bounded, radius = if (bounded) Dp.Unspecified else 20.dp, color = K.fg)
    if (!immediate && holdMillis == null && downHaptic == null) {
        return combinedClickable(interactionSource = null, indication = effect, enabled = enabled, role = Role.Button,
            onLongClickLabel = longLabel, onLongClick = onLong, onClick = onClick)
    }

    val source = remember { MutableInteractionSource() }
    val touchClick = remember { TouchClickGate() }
    val haptic = LocalHapticFeedback.current
    val longAction by rememberUpdatedState(onLong)
    val preview by rememberUpdatedState(onPreview)
    val touch = if (!enabled) Modifier else Modifier.pointerInput(source, holdMillis, previewMillis, downHaptic) {
        awaitEachGesture {
            val down = awaitFirstDown(pass = PointerEventPass.Initial)
            val press = PressInteraction.Press(down.position)
            source.tryEmit(press)
            if (downHaptic != null) haptic.performHapticFeedback(downHaptic)
            var peeking = false
            var held = false
            var released = false
            var cancelled = false
            try {
                while (true) {
                    val deadline = when {
                        cancelled || held -> null
                        !peeking && previewMillis != null -> previewMillis
                        else -> holdMillis
                    }
                    val event = if (deadline == null) awaitPointerEvent(PointerEventPass.Initial) else
                        withTimeoutOrNull((down.uptimeMillis + deadline - SystemClock.uptimeMillis()).coerceAtLeast(1L)) {
                            awaitPointerEvent(PointerEventPass.Initial)
                        }
                    if (event == null) {
                        if (!peeking && previewMillis != null) {
                            peeking = true
                            preview?.invoke(true)
                        } else {
                            held = true
                            preview?.invoke(false)
                            source.tryEmit(PressInteraction.Cancel(press))
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            longAction?.invoke()
                        }
                        continue
                    }
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    if (held) change.consume()
                    if (!change.pressed) {
                        released = !held && !cancelled && !change.isConsumed
                        if (touchClick.cancelled) awaitPointerEvent(PointerEventPass.Final)
                        break
                    }
                    if (held || cancelled) continue
                    if (change.isConsumed || (change.position - down.position).getDistance() > viewConfiguration.touchSlop ||
                        event.changes.any { it.id != down.id && it.pressed }
                    ) {
                        cancelled = true
                    } else {
                        awaitPointerEvent(PointerEventPass.Final)
                        // Clickable itself consumes the down; only consider consumed movement.
                        cancelled = change.position != change.previousPosition && change.isConsumed
                    }
                    if (cancelled) {
                        touchClick.cancelled = true
                        preview?.invoke(false)
                        source.tryEmit(PressInteraction.Cancel(press))
                    }
                }
            } finally {
                touchClick.cancelled = false
                if (peeking) preview?.invoke(false)
                if (!held && !cancelled) source.tryEmit(
                    if (released) PressInteraction.Release(press) else PressInteraction.Cancel(press))
            }
        }
    }
    val customLong = if (holdMillis != null && enabled) Modifier.semantics {
        onLongClick(longLabel) { longAction?.invoke(); true }
    } else Modifier
    // Compose delays its own indication inside scrolling containers. Draw the same ripple
    // from Initial-pass touch events, while retaining its click/focus/keyboard semantics.
    return then(touch).indication(source, effect).then(customLong).combinedClickable(
        interactionSource = null, indication = null, role = Role.Button, enabled = enabled,
        onLongClickLabel = longLabel, onLongClick = onLong.takeIf { holdMillis == null },
        onClick = { if (!touchClick.cancelled) onClick() },
    )
}

/** Shrinks a control slightly while a finger is on it. It only watches the touch and never consumes it. */
@Composable
internal fun Modifier.pressScale(enabled: Boolean = true, pressedScale: Float = 0.97f): Modifier {
    if (!enabled) return this
    var pressed by remember { mutableStateOf(false) }
    val motion = LocalKeepMotion.current
    val scale by animateFloatAsState(
        if (pressed) pressedScale else 1f, motion.timing(if (pressed) 60 else 180, EmphasizedDecelerate), label = "Press",
    )
    return pointerInput(Unit) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            pressed = true
            try {
                // The control consumes the down itself; only a consumed move means that a scroll took over.
                do { val event = awaitPointerEvent(PointerEventPass.Final) }
                while (event.changes.any { it.pressed } && event.changes.none { it.isConsumed && it.position != it.previousPosition })
            } finally {
                pressed = false
            }
        }
    }.graphicsLayer { scaleX = scale; scaleY = scale }
}

/** Square icon button, with an optional indicator for attention outside the current view. */
@Composable
fun KIcon(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit,
    tint: Color = K.muted,
    enabled: Boolean = true,
    target: Dp = 48.dp,
    indicator: Color? = null,
) {
    Box(
        Modifier
            .size(target)
            .keepClickable(enabled = enabled, bounded = false, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = null, tint = if (enabled) tint else K.border, modifier = Modifier.size(20.dp))
        if (indicator != null) {
            Box(Modifier.align(Alignment.TopEnd).padding(8.dp).size(6.dp).clip(CircleShape).background(indicator))
        }
    }
}

enum class Tone { Primary, Neutral, Danger, Quiet }

@Composable
fun KButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tone: Tone = Tone.Neutral,
    enabled: Boolean = true,
    icon: ImageVector? = null,
) {
    val (bg, fg) = when (tone) {
        Tone.Primary -> K.accent to K.accentFg
        Tone.Neutral -> K.raised to K.fg
        Tone.Danger -> K.errorSurface to K.error
        Tone.Quiet -> Color.Transparent to K.accentText
    }
    Row(
        modifier
            .heightIn(min = 48.dp)
            .pressScale(enabled)
            .clip(KShape.control)
            .background(if (enabled || tone == Tone.Quiet) bg else K.raised)
            .keepClickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        if (icon != null) {
            Icon(icon, null, tint = if (enabled) fg else K.muted, modifier = Modifier.size(18.dp))
            Box(Modifier.size(8.dp))
        }
        Text(text, color = if (enabled) fg else K.muted, fontSize = 14.sp, fontWeight = FontWeight.Medium)
    }
}

@Composable
fun Pill(text: String, color: Color = K.muted, bg: Color = K.raised) {
    Text(
        text,
        color = color,
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
        modifier = Modifier
            .clip(KShape.mark)
            .background(bg)
            .padding(horizontal = 6.dp, vertical = 2.dp),
        maxLines = 1,
    )
}

@Composable
fun SectionHeader(text: String, count: Int? = null, trailing: @Composable RowScope.() -> Unit = {}) {
    Row(
        Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 20.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, color = K.muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        if (count != null) {
            Box(Modifier.size(6.dp))
            Text("$count", color = K.dim, fontSize = 13.sp)
        }
        Box(Modifier.weight(1f))
        trailing()
    }
}

/** Input on the Keep input background with a label. Without [showLabel] only a screen reader names it. */
@Composable
fun KField(
    state: TextFieldState,
    label: String,
    modifier: Modifier = Modifier,
    placeholder: String = "",
    keyboard: KeyboardType = KeyboardType.Text,
    mono: Boolean = false,
    invalid: Boolean = false,
    showLabel: Boolean = true,
    leading: ImageVector? = null,
    inputTransformation: InputTransformation? = null,
) {
    var focused by remember { mutableStateOf(false) }
    androidx.compose.foundation.layout.Column(modifier) {
        if (showLabel) Text(label, color = if (focused) K.accentText else K.muted, fontSize = 13.sp, modifier = Modifier.padding(bottom = 4.dp))
        BasicTextField(
            state = state,
            lineLimits = TextFieldLineLimits.SingleLine,
            inputTransformation = inputTransformation,
            keyboardOptions = KeyboardOptions(keyboardType = keyboard, autoCorrectEnabled = false),
            textStyle = TextStyle(color = K.fg, fontSize = 15.sp, fontFamily = if (mono) Mono else null),
            cursorBrush = SolidColor(K.ring),
            modifier = Modifier
                .fillMaxWidth()
                .background(K.input, KShape.control)
                .onFocusChanged { focused = it.isFocused }
                .border(if (focused) 2.dp else 1.dp, if (invalid) K.error else if (focused) K.ring else K.dim, KShape.control)
                .sizeIn(minHeight = 48.dp)
                .padding(horizontal = 12.dp, vertical = 12.dp)
                .semantics { contentDescription = label },
            decorator = { inner ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (leading != null) Icon(leading, null, tint = K.muted, modifier = Modifier.size(20.dp))
                    Box(Modifier.weight(1f)) {
                        if (state.text.isEmpty()) Text(placeholder, color = K.dim, fontSize = 15.sp)
                        inner()
                    }
                }
            },
        )
    }
}

@Composable
fun Divider() = Box(Modifier.fillMaxWidth().height(1.dp).background(K.border))
