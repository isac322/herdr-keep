package io.github.isac322.keep.ui

import io.github.isac322.keep.core.Attention
import android.view.Window
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import io.github.isac322.keep.R
import io.github.isac322.keep.core.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.labelRes
import io.github.isac322.keep.term.TermFonts

/** Android chrome tokens, with independent terminal palettes. */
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
    val attentionWord get() = palette.attentionWord
    val done get() = palette.done
    /** Plan-ready and merged PRs (desktop keep_ui violet). */
    val violet get() = palette.violet
    val idle get() = palette.dim
    val error get() = palette.error
    val errorSurface get() = palette.errorSurface

    /** Quiet background for a row or control in the state that [color] stands for. */
    fun wash(color: Color): Color = color.copy(alpha = if (isLight) 0.08f else 0.12f)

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
    val attentionWord: Color,
    val done: Color,
    val violet: Color,
    val error: Color,
    val errorSurface: Color,
    val ansi: LongArray,
    val termBg: Int,
    val termFg: Int,
) {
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
        inverseSurface = fg,
        inverseOnSurface = canvas,
        inversePrimary = if (isLight) Color(0xFFA8CCFF) else Color(0xFF1248AB),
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
    // Material supplies the content color for each surface, including inverse snackbars.
    private val base = TextStyle.Default
    val typography = Typography(
        titleLarge = base.copy(fontSize = 20.sp, fontWeight = FontWeight.SemiBold),
        titleMedium = base.copy(fontSize = 16.sp, fontWeight = FontWeight.SemiBold),
        titleSmall = base.copy(fontSize = 14.sp, fontWeight = FontWeight.SemiBold),
        bodyLarge = base.copy(fontSize = 15.sp),
        bodyMedium = base.copy(fontSize = 14.sp),
        bodySmall = base.copy(fontSize = 12.sp),
        labelLarge = base.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium),
        labelMedium = base.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium),
        labelSmall = base.copy(fontSize = 12.sp, fontWeight = FontWeight.Medium),
    )
}

// themes/keep.json and themes/keep-light.json; error follows the desktop palette fallback.
private val DarkPalette = KeepPalette(
    isLight = false,
    canvas = Color(0xFF0B0C0F),
    chrome = Color(0xFF121317),
    popover = Color(0xFF191B20),
    raised = Color(0xFF1F2228),
    hover = Color(0xFF282B33),
    selected = Color(0xFF1A3050),
    border = Color(0xFF2B2F37),
    input = Color(0xFF1B1D23),
    fg = Color(0xFFF3F4F6),
    muted = Color(0xFFB1B6C0),
    dim = Color(0xFF9FA7B5),
    accent = Color(0xFF2461CD),
    accentText = Color(0xFFA8CCFF),
    ring = Color(0xFF80B7FF),
    working = Color(0xFFEAB308),
    blocked = Color(0xFFFF8C40),
    attentionWord = Color(0xFFFDBA74),
    done = Color(0xFF10B981),
    violet = Color(0xFFC084FC),
    error = Color(0xFFFF9295),
    errorSurface = Color(0xFF3A1518),
    termBg = 0xFF08090B.toInt(),
    termFg = 0xFFF3F4F6.toInt(),
    ansi = longArrayOf(
        0xFF1C1D24, 0xFFF87171, 0xFF34D399, 0xFFFBBF24, 0xFF60A5FA, 0xFFC084FC, 0xFF22D3EE, 0xFFD4D4D8,
        0xFF71717A, 0xFFFCA5A5, 0xFF6EE7B7, 0xFFFCD34D, 0xFF93C5FD, 0xFFD8B4FE, 0xFF67E8F9, 0xFFF4F4F5,
    ),
)

private val LightPalette = KeepPalette(
    isLight = true,
    canvas = Color(0xFFFFFFFF),
    chrome = Color(0xFFF7F8FA),
    popover = Color(0xFFFFFFFF),
    raised = Color(0xFFECEEF2),
    hover = Color(0xFFE3E6EC),
    selected = Color(0xFFDBEAFF),
    border = Color(0xFFD9DDE4),
    input = Color(0xFFFFFFFF),
    fg = Color(0xFF0E1116),
    muted = Color(0xFF4B5260),
    dim = Color(0xFF566273),
    accent = Color(0xFF225BE3),
    accentText = Color(0xFF1248AB),
    ring = Color(0xFF225BE3),
    working = Color(0xFF855000),
    blocked = Color(0xFF9A3412),
    attentionWord = Color(0xFF9A3412),
    done = Color(0xFF106531),
    violet = Color(0xFF7E22CE),
    error = Color(0xFFB91C1C),
    errorSurface = Color(0xFFF6E2E2),
    termBg = 0xFFFFFFFF.toInt(),
    termFg = 0xFF111827.toInt(),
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

@Composable
fun statusLabel(s: Session): String = stringResource(
    when {
        s.unloaded -> R.string.st_status_dormant
        s.attention != Attention.NONE -> s.attention.labelRes
        s.working -> R.string.st_status_working
        s.unread || s.completed -> R.string.st_status_done
        else -> R.string.st_status_idle
    },
)

/** Corner radii by role. A nested surface never has a larger radius than the one around it. */
object KShape {
    /** Badges, counts and small marks. */
    val mark = RoundedCornerShape(6.dp)
    /** Keys of the key bar and other dense controls. */
    val key = RoundedCornerShape(8.dp)
    /** Buttons, fields, rows and menu items. */
    val control = RoundedCornerShape(10.dp)
    /** Menus, dialogs, hints and grouped settings. */
    val panel = RoundedCornerShape(14.dp)
    /** Sheets that rise from the bottom edge. */
    val sheet = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp)
}

private val keepShapes = Shapes(
    extraSmall = KShape.key,
    small = KShape.key,
    medium = KShape.control,
    large = KShape.panel,
    extraLarge = KShape.panel,
)

@Composable
fun KeepTheme(settings: Settings, content: @Composable () -> Unit) {
    val systemDark = isSystemInDarkTheme()
    SideEffect { K.applyAppearance(settings.appearance, systemDark) }
    MaterialTheme(colorScheme = K.scheme, shapes = keepShapes, typography = K.typography) {
        CompositionLocalProvider(LocalContentColor provides K.fg, content = content)
    }
}

/** Status and navigation bar icons that contrast with the theme. A full-screen dialog has a window of its own. */
internal fun Window.matchSystemBars(light: Boolean) = WindowCompat.getInsetsController(this, decorView).run {
    isAppearanceLightStatusBars = light
    isAppearanceLightNavigationBars = light
}
