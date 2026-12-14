package io.github.isac322.keep.ui

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.Attention
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.term.TermFonts

/** Desktop Keep dark theme tokens (themes/keep.json). */
object K {
    val canvas = Color(0xFF08090B)
    val chrome = Color(0xFF0E1016)
    val popover = Color(0xFF141821)
    val raised = Color(0xFF1A202D)
    val hover = Color(0xFF212838)
    val selected = Color(0xFF24314A)
    val border = Color(0xFF1C212C)
    val input = Color(0xFF1A202D)
    val fg = Color(0xFFF3F4F6)
    val muted = Color(0xFF9CA3AF)
    val dim = Color(0xFF9AA3B2)
    val accent = Color(0xFF2563EB)
    val accentText = Color(0xFF60A5FA)
    val ring = Color(0xFF3B82F6)
    val working = Color(0xFF38BDF8)
    val blocked = Color(0xFFF59E0B)
    val done = Color(0xFF34D399)
    val idle = Color(0xFF9AA3B2)
    val error = Color(0xFFF87171)

    val termBg = 0xFF08090B.toInt()
    val termFg = 0xFFF3F4F6.toInt()
    val termCursor = 0xFFF3F4F6.toInt()
    val ansi = longArrayOf(
        0xFF1C1D24, 0xFFF87171, 0xFF34D399, 0xFFFBBF24, 0xFF60A5FA, 0xFFC084FC, 0xFF22D3EE, 0xFFD4D4D8,
        0xFF71717A, 0xFFFCA5A5, 0xFF6EE7B7, 0xFFFCD34D, 0xFF93C5FD, 0xFFD8B4FE, 0xFF67E8F9, 0xFFF4F4F5,
    )
}

/** Monospace UI text (keys, paths). */
val Mono = FontFamily(
    Font(R.font.jbmono_regular, FontWeight.Normal),
    Font(R.font.jbmono_bold, FontWeight.Bold),
)

/** Terminal output shown in Compose (preview, copy sheet): same fallback chain as the canvas. */
val TermMono: FontFamily by lazy { FontFamily(androidx.compose.ui.text.font.Typeface(TermFonts.regular)) }

/** Status color for a session row, matching the desktop sidebar. */
fun statusColor(s: Session): Color = when {
    s.attention == Attention.Failed -> K.error
    s.attention.needsYou && s.attention != Attention.PlanReady -> K.blocked
    s.attention == Attention.PlanReady -> K.blocked
    s.working -> K.working
    s.activity == "completed" -> K.done
    else -> K.idle
}

fun statusLabel(s: Session): String = when {
    s.unloaded -> "Dormant"
    s.attention.needsYou -> s.attention.label
    s.working -> "Working"
    s.unread -> "Done"
    s.activity == "completed" -> "Done"
    else -> "Idle"
}

@Composable
fun KeepTheme(content: @Composable () -> Unit) {
    val scheme = darkColorScheme(
        primary = K.accent,
        onPrimary = Color.White,
        secondary = K.accentText,
        background = K.canvas,
        onBackground = K.fg,
        surface = K.chrome,
        onSurface = K.fg,
        surfaceVariant = K.raised,
        onSurfaceVariant = K.muted,
        surfaceContainer = K.chrome,
        surfaceContainerHigh = K.popover,
        surfaceContainerHighest = K.raised,
        surfaceContainerLow = K.canvas,
        outline = K.border,
        outlineVariant = K.border,
        error = K.error,
    )
    val square = RoundedCornerShape(0.dp)
    val base = TextStyle(color = K.fg)
    MaterialTheme(
        colorScheme = scheme,
        shapes = Shapes(
            extraSmall = RoundedCornerShape(2.dp),
            small = square,
            medium = square,
            large = square,
            extraLarge = square,
        ),
        typography = Typography(
            titleLarge = base.copy(fontSize = 20.sp, fontWeight = FontWeight.SemiBold),
            titleMedium = base.copy(fontSize = 16.sp, fontWeight = FontWeight.SemiBold),
            titleSmall = base.copy(fontSize = 14.sp, fontWeight = FontWeight.SemiBold),
            bodyLarge = base.copy(fontSize = 15.sp),
            bodyMedium = base.copy(fontSize = 14.sp),
            bodySmall = base.copy(fontSize = 12.sp, color = K.muted),
            labelLarge = base.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium),
            labelMedium = base.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium),
            labelSmall = base.copy(fontSize = 11.sp, fontWeight = FontWeight.Medium, color = K.muted),
        ),
        content = content,
    )
}
