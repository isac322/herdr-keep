package io.github.isac322.keep.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun StatusDot(color: Color, pulse: Boolean = false, size: Dp = 8.dp) {
    val a = if (pulse) {
        val t = rememberInfiniteTransition(label = "pulse")
        val v by t.animateFloat(0.35f, 1f, infiniteRepeatable(tween(900), RepeatMode.Reverse), label = "a")
        v
    } else 1f
    Box(Modifier.size(size).alpha(a).clip(CircleShape).background(color))
}

/** Square icon button with a 44dp touch target. */
@Composable
fun KIcon(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit,
    tint: Color = K.muted,
    enabled: Boolean = true,
) {
    Box(
        Modifier
            .size(44.dp)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, contentDescription = null, tint = if (enabled) tint else K.border, modifier = Modifier.size(20.dp))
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
        Tone.Primary -> K.accent to Color.White
        Tone.Neutral -> K.raised to K.fg
        Tone.Danger -> Color(0xFF3A1518) to K.error
        Tone.Quiet -> Color.Transparent to K.accentText
    }
    Row(
        modifier
            .heightIn(min = 44.dp)
            .background(if (enabled) bg else K.raised)
            .clickable(enabled = enabled, onClick = onClick)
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
        fontSize = 11.sp,
        fontWeight = FontWeight.Medium,
        modifier = Modifier
            .clip(RoundedCornerShape(2.dp))
            .background(bg)
            .padding(horizontal = 6.dp, vertical = 2.dp),
        maxLines = 1,
    )
}

@Composable
fun SectionHeader(text: String, count: Int? = null, trailing: @Composable RowScope.() -> Unit = {}) {
    Row(
        Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 14.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text.uppercase(), color = K.dim, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.8.sp)
        if (count != null) {
            Box(Modifier.size(6.dp))
            Text("$count", color = K.dim, fontSize = 11.sp)
        }
        Box(Modifier.weight(1f))
        trailing()
    }
}

/** Input on the Keep input background with a label. */
@Composable
fun KField(
    state: TextFieldState,
    label: String,
    modifier: Modifier = Modifier,
    placeholder: String = "",
    keyboard: KeyboardType = KeyboardType.Text,
    mono: Boolean = false,
    invalid: Boolean = false,
    inputTransformation: InputTransformation? = null,
) {
    androidx.compose.foundation.layout.Column(modifier) {
        Text(label, color = K.muted, fontSize = 12.sp, modifier = Modifier.padding(bottom = 4.dp))
        BasicTextField(
            state = state,
            lineLimits = TextFieldLineLimits.SingleLine,
            inputTransformation = inputTransformation,
            keyboardOptions = KeyboardOptions(keyboardType = keyboard, autoCorrectEnabled = false),
            textStyle = TextStyle(color = K.fg, fontSize = 15.sp, fontFamily = if (mono) Mono else null),
            cursorBrush = SolidColor(K.ring),
            modifier = Modifier
                .fillMaxWidth()
                .background(K.input)
                .border(1.dp, if (invalid) K.error else K.border)
                .sizeIn(minHeight = 44.dp)
                .padding(horizontal = 12.dp, vertical = 12.dp)
                .semantics { contentDescription = label },
            decorator = { inner ->
                Box {
                    if (state.text.isEmpty()) Text(placeholder, color = K.dim.copy(alpha = 0.6f), fontSize = 15.sp)
                    inner()
                }
            },
        )
    }
}

@Composable
fun Divider() = Box(Modifier.fillMaxWidth().height(1.dp).background(K.border))

fun ago(ms: Long, now: Long = System.currentTimeMillis()): String {
    if (ms <= 0) return ""
    val s = (now - ms) / 1000
    return when {
        s < 45 -> "now"
        s < 3600 -> "${s / 60}m"
        s < 86400 -> "${s / 3600}h"
        s < 7 * 86400 -> "${s / 86400}d"
        else -> "${s / (7 * 86400)}w"
    }
}
