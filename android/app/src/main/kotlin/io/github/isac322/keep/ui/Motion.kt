package io.github.isac322.keep.ui

import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.lazy.LazyItemScope
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.IntOffset

internal const val EnterMillis = 400
internal const val ExitMillis = 200
internal const val StandardMillis = 300
internal const val FadeThroughOutMillis = 90
internal const val FadeThroughInMillis = 210
internal val EmphasizedDecelerate = CubicBezierEasing(0.05f, 0.7f, 0.1f, 1f)
internal val EmphasizedAccelerate = CubicBezierEasing(0.3f, 0f, 0.8f, 0.15f)
internal val StandardEasing = CubicBezierEasing(0.2f, 0f, 0f, 1f)

internal class KeepMotion(val reduced: Boolean) {
    fun <T> timing(duration: Int, easing: Easing = StandardEasing, delay: Int = 0): FiniteAnimationSpec<T> =
        if (reduced) snap() else tween(durationMillis = duration, delayMillis = delay, easing = easing)

    private val itemEnter = timing<Float>(150, EmphasizedDecelerate)
    private val itemExit = timing<Float>(150, EmphasizedAccelerate)
    val exitAlpha = timing<Float>(ExitMillis, EmphasizedAccelerate)
    val standardColor = timing<Color>(StandardMillis)
    val placement: FiniteAnimationSpec<IntOffset> = spatial()
    fun <T> spatial(): FiniteAnimationSpec<T> =
        if (reduced) snap() else spring(dampingRatio = 1f, stiffness = 700f)

    /** For small controls that answer a finger: arrives fast, with a barely visible overshoot. */
    fun <T> snappy(): FiniteAnimationSpec<T> = if (reduced) snap() else spring(dampingRatio = 0.82f, stiffness = 900f)

    fun item(scope: LazyItemScope): Modifier = with(scope) {
        Modifier.animateItem(fadeInSpec = itemEnter, placementSpec = placement, fadeOutSpec = itemExit)
    }

    val fadeThroughEnter = fadeIn(timing(FadeThroughInMillis, EmphasizedDecelerate, FadeThroughOutMillis))
    val fadeThroughExit = fadeOut(timing(FadeThroughOutMillis, EmphasizedAccelerate))

    fun fadeThrough(): ContentTransform = route(fadeThroughEnter, fadeThroughExit)

    fun axisEnter(offset: Int): EnterTransition =
        fadeIn(timing(EnterMillis, EmphasizedDecelerate)) +
            slideInHorizontally(timing(EnterMillis, EmphasizedDecelerate)) { offset }

    fun axisExit(offset: Int): ExitTransition =
        fadeOut(exitAlpha) + slideOutHorizontally(timing(ExitMillis, EmphasizedAccelerate)) { offset }

    fun sharedAxis(offset: Int): ContentTransform = route(axisEnter(offset), axisExit(-offset))

    fun route(enter: EnterTransition, exit: ExitTransition): ContentTransform =
        if (reduced) ContentTransform(EnterTransition.None, ExitTransition.None, sizeTransform = null)
        else ContentTransform(enter, exit, sizeTransform = null)
}

private val StandardKeepMotion = KeepMotion(reduced = false)
private val ReducedKeepMotion = KeepMotion(reduced = true)
internal val LocalKeepMotion = compositionLocalOf { StandardKeepMotion }

@Composable
internal fun rememberKeepMotion(): KeepMotion {
    val resolver = LocalContext.current.contentResolver
    val scales = remember {
        listOf(Settings.Global.ANIMATOR_DURATION_SCALE, Settings.Global.TRANSITION_ANIMATION_SCALE,
            Settings.Global.WINDOW_ANIMATION_SCALE)
    }
    fun reduced() = scales.any { Settings.Global.getFloat(resolver, it, 1f) == 0f }
    var reduceMotion by remember(resolver) { mutableStateOf(reduced()) }
    DisposableEffect(resolver) {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) { reduceMotion = reduced() }
        }
        for (scale in scales) resolver.registerContentObserver(Settings.Global.getUriFor(scale), false, observer)
        reduceMotion = reduced()
        onDispose { resolver.unregisterContentObserver(observer) }
    }
    return if (reduceMotion) ReducedKeepMotion else StandardKeepMotion
}

/** Keep the last payload available while its visibility transition exits. */
@Composable
internal fun <T : Any> retainWhileExiting(value: T?): T? {
    var last by remember { mutableStateOf<T?>(null) }
    if (value != null) SideEffect { last = value }
    return value ?: last
}
