package io.github.isac322.keep.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.Attention
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.labelRes
import io.github.isac322.keep.term.TermFonts

/** Desktop Keep tokens, shared by Compose and the terminal. */
object K {
    private val light = mutableStateOf(false)
    private val palette get() = if (isLight) LightPalette else DarkPalette

    val isLight get() = light.value
    val canvas get() = palette.canvas
    val chrome get() = palette.chrome
    val popover get() = palette.popover
    val raised get() = palette.raised
    val hover get() = palette.hover
    val selected get() = palette.selected
    val border get() = palette.border
    val input get() = palette.input
    val fg get() = palette.fg
    val muted get() = palette.muted
    val dim get() = palette.dim
    val accent get() = palette.accent
    val accentText get() = palette.accentText
    val accentFg get() = Color.White
    val ring get() = palette.ring
    val working get() = palette.working
    val blocked get() = palette.blocked
    val done get() = palette.done
    /** Plan-ready and merged PRs (desktop keep_ui violet). */
    val violet get() = palette.violet
    val idle get() = palette.dim
    val error get() = palette.error
    val errorSurface get() = palette.errorSurface

    val termBg get() = palette.termBg
    val termFg get() = palette.termFg
    val termCursor get() = palette.termFg
    val ansi get() = palette.ansi

    internal val scheme get() = palette.scheme
    internal val typography get() = palette.typography

    internal fun applyAppearance(appearance: String, systemDark: Boolean) {
        light.value = when (appearance) {
            "light" -> true
            "dark" -> false
            else -> !systemDark
        }
    }
}

private class KeepPalette(
    isLight: Boolean,
    val canvas: Color,
    val chrome: Color,
    val popover: Color,
    val raised: Color,
    val hover: Color,
    val selected: Color,
    val border: Color,
    val input: Color,
    val fg: Color,
    val muted: Color,
    val dim: Color,
    val accent: Color,
    val accentText: Color,
    val ring: Color,
    val working: Color,
    val blocked: Color,
    val done: Color,
    val violet: Color,
    val error: Color,
    val errorSurface: Color,
    val ansi: LongArray,
) {
    val termBg = canvas.toArgb()
    val termFg = fg.toArgb()
    val scheme = (if (isLight) lightColorScheme() else darkColorScheme()).copy(
        primary = accent,
        onPrimary = Color.White,
        primaryContainer = selected,
        onPrimaryContainer = fg,
        secondary = accentText,
        onSecondary = if (isLight) Color.White else canvas,
        secondaryContainer = selected,
        onSecondaryContainer = fg,
        background = canvas,
        onBackground = fg,
        surface = chrome,
        onSurface = fg,
        surfaceVariant = raised,
        onSurfaceVariant = muted,
        surfaceTint = accent,
        surfaceContainer = chrome,
        surfaceContainerHigh = popover,
        surfaceContainerHighest = raised,
        surfaceContainerLow = canvas,
        surfaceContainerLowest = canvas,
        outline = muted,
        outlineVariant = border,
        error = error,
        onError = if (isLight) Color.White else canvas,
        errorContainer = errorSurface,
        onErrorContainer = error,
    )
    private val base = TextStyle(color = fg)
    val typography = Typography(
        titleLarge = base.copy(fontSize = 20.sp, fontWeight = FontWeight.SemiBold),
        titleMedium = base.copy(fontSize = 16.sp, fontWeight = FontWeight.SemiBold),
        titleSmall = base.copy(fontSize = 14.sp, fontWeight = FontWeight.SemiBold),
        bodyLarge = base.copy(fontSize = 15.sp),
        bodyMedium = base.copy(fontSize = 14.sp),
        bodySmall = base.copy(fontSize = 12.sp, color = muted),
        labelLarge = base.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium),
        labelMedium = base.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium),
        labelSmall = base.copy(fontSize = 11.sp, fontWeight = FontWeight.Medium, color = muted),
    )
}

// themes/keep.json and themes/keep-light.json; error follows the desktop palette fallback.
private val DarkPalette = KeepPalette(
    isLight = false,
    canvas = Color(0xFF08090B),
    chrome = Color(0xFF0E1016),
    popover = Color(0xFF141821),
    raised = Color(0xFF1A202D),
    hover = Color(0xFF212838),
    selected = Color(0xFF24314A),
    border = Color(0xFF1C212C),
    input = Color(0xFF1A202D),
    fg = Color(0xFFF3F4F6),
    muted = Color(0xFF9CA3AF),
    dim = Color(0xFF9AA3B2),
    accent = Color(0xFF2563EB),
    accentText = Color(0xFF60A5FA),
    ring = Color(0xFF3B82F6),
    working = Color(0xFF38BDF8),
    blocked = Color(0xFFF59E0B),
    done = Color(0xFF34D399),
    violet = Color(0xFFC084FC),
    error = Color(0xFFF87171),
    errorSurface = Color(0xFF3A1518),
    ansi = longArrayOf(
        0xFF1C1D24, 0xFFF87171, 0xFF34D399, 0xFFFBBF24, 0xFF60A5FA, 0xFFC084FC, 0xFF22D3EE, 0xFFD4D4D8,
        0xFF71717A, 0xFFFCA5A5, 0xFF6EE7B7, 0xFFFCD34D, 0xFF93C5FD, 0xFFD8B4FE, 0xFF67E8F9, 0xFFF4F4F5,
    ),
)

private val LightPalette = KeepPalette(
    isLight = true,
    canvas = Color(0xFFFFFFFF),
    chrome = Color(0xFFF2F4F8),
    popover = Color(0xFFFFFFFF),
    raised = Color(0xFFE6EAF1),
    hover = Color(0xFFDDE3ED),
    selected = Color(0xFFD5E2F7),
    border = Color(0xFFDDE2EC),
    input = Color(0xFFE6EAF1),
    fg = Color(0xFF111827),
    muted = Color(0xFF4B5563),
    dim = Color(0xFF525965),
    accent = Color(0xFF1D4ED8),
    accentText = Color(0xFF1D4ED8),
    ring = Color(0xFF1D4ED8),
    working = Color(0xFF0369A1),
    blocked = Color(0xFF92400E),
    done = Color(0xFF065F46),
    violet = Color(0xFF7E22CE),
    error = Color(0xFFB91C1C),
    errorSurface = Color(0xFFF6E2E2),
    ansi = longArrayOf(
        0xFF18181B, 0xFFDC2626, 0xFF15803D, 0xFFB45309, 0xFF2563EB, 0xFF7C3AED, 0xFF0891B2, 0xFF52525B,
        0xFF71717A, 0xFFEF4444, 0xFF16A34A, 0xFFD97706, 0xFF3B82F6, 0xFF8B5CF6, 0xFF06B6D4, 0xFF18181B,
    ),
)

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
    s.attention == Attention.PlanReady -> K.violet
    s.attention.needsYou -> K.blocked
    s.working -> K.working
    s.activity == "completed" -> K.done
    else -> K.idle
}

@Composable
fun statusLabel(s: Session): String = stringResource(
    when {
        s.unloaded -> R.string.st_status_dormant
        s.attention.needsYou -> s.attention.labelRes
        s.working -> R.string.st_status_working
        s.unread || s.activity == "completed" -> R.string.st_status_done
        else -> R.string.st_status_idle
    },
)

private val square = RoundedCornerShape(0.dp)
private val keepShapes = Shapes(
    extraSmall = square,
    small = square,
    medium = square,
    large = square,
    extraLarge = square,
)

@Composable
fun KeepTheme(settings: Settings, content: @Composable () -> Unit) {
    val systemDark = isSystemInDarkTheme()
    SideEffect { K.applyAppearance(settings.appearance, systemDark) }
    MaterialTheme(colorScheme = K.scheme, shapes = keepShapes, typography = K.typography, content = content)
}
