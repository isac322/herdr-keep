package io.github.isac322.keep.ui

import android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationSpec
import androidx.compose.animation.core.animate
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import io.github.isac322.keep.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

private const val SheetEnterMillis = 220
private const val SheetExitMillis = 160
private const val DismissFraction = 0.3f
private val DismissVelocity = 900.dp
private val BackShift = 48.dp

/** Moves the sheet away, then runs the action. */
internal val LocalExitSheet = compositionLocalOf<(() -> Unit) -> Unit> { { it() } }

/** The height that a sheet has, without the keyboard. */
internal enum class SheetRoom {
    /** Title and footer scroll with the content. */
    Short,
    Medium,
    Tall,
}

internal val LocalSheetRoom = compositionLocalOf { SheetRoom.Tall }

/** Where a sheet is: how much of it is still hidden, and how far a finger has pulled it down. Read it while drawing. */
private class SheetPosition(hidden: Boolean, private val scope: CoroutineScope) {
    val hidden = Animatable(if (hidden) 1f else 0f)
    var pulled by mutableFloatStateOf(0f)
        private set
    var height by mutableIntStateOf(0)
    private var settling: Job? = null

    fun offset(height: Float): Float = pulled + hidden.value * (height - pulled).coerceAtLeast(0f)

    val shown: Float
        get() = if (height == 0) 0f else (1f - offset(height.toFloat()) / height).coerceIn(0f, 1f)

    fun pullTo(px: Float) {
        settling?.cancel()
        pulled = px.coerceAtLeast(0f)
    }

    /** Returns the part of [delta] that moved the sheet; it never rises above its resting place. */
    fun pullBy(delta: Float): Float {
        val before = pulled
        pullTo(before + delta)
        return pulled - before
    }

    fun springBack(velocity: Float, spec: AnimationSpec<Float>) {
        settling?.cancel()
        settling = scope.launch {
            animate(pulled, 0f, velocity, spec) { value, _ -> pulled = value.coerceAtLeast(0f) }
        }
    }
}

/** [fill]: the sheet takes the whole height, and [content] scrolls by itself unless [LocalSheetRoom] is short. */
@Composable
internal fun ThreadSheet(
    onDismiss: () -> Unit,
    title: String? = null,
    dismissible: Boolean = true,
    form: Boolean = false,
    fill: Boolean = false,
    footer: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val motion = LocalKeepMotion.current
    val reduced = motion.reduced
    val light = K.isLight
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val dismiss by rememberUpdatedState(onDismiss)
    val position = remember { SheetPosition(hidden = !reduced, scope) }
    var closing by remember { mutableStateOf(false) }
    val exitThen: (() -> Unit) -> Unit = { after ->
        if (!closing) {
            closing = true
            if (reduced) after() else {
                // A sheet that is already moving down keeps its speed instead of starting again from rest.
                val easing = if (position.pulled > 0f) EmphasizedDecelerate else EmphasizedAccelerate
                scope.launch {
                    position.hidden.animateTo(1f, motion.timing(SheetExitMillis, easing))
                    after()
                }
            }
        }
    }
    val hide = { if (dismissible) exitThen(dismiss) }
    val pullable = dismissible && !closing
    val release: (Float) -> Unit = { velocity ->
        val fling = with(density) { DismissVelocity.toPx() }
        val far = position.pulled > position.height * DismissFraction
        if (!closing) {
            if (dismissible && (velocity > fling || far && velocity > -fling)) hide()
            else position.springBack(velocity, motion.spatial())
        }
    }
    Dialog(onDismissRequest = hide, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val dialog = (LocalView.current.parent as? DialogWindowProvider)?.window
        SideEffect {
            dialog?.setDimAmount(0f)
            dialog?.setWindowAnimations(0)
            dialog?.setSoftInputMode(SOFT_INPUT_ADJUST_RESIZE)
            dialog?.matchSystemBars(light)
        }
        LaunchedEffect(position) { position.hidden.animateTo(0f, motion.timing(SheetEnterMillis, EmphasizedDecelerate)) }
        // The sheet can stop being dismissible under the finger, for example when a request starts.
        LaunchedEffect(dismissible) { if (!dismissible) position.springBack(0f, motion.spatial()) }
        PredictiveBackHandler(enabled = dismissible) { events ->
            try {
                events.collect { if (!reduced) position.pullTo(with(density) { BackShift.toPx() } * it.progress) }
                hide()
            } catch (cancelled: CancellationException) {
                position.springBack(0f, motion.spatial())
                throw cancelled
            }
        }
        Box(Modifier.fillMaxSize()) {
            val scrim = if (light) 0.30f else 0.45f
            Box(Modifier.matchParentSize().drawBehind { drawRect(Color.Black, alpha = scrim * position.shown) }
                .clickable(interactionSource = null, indication = null, enabled = dismissible, onClick = hide)
                .clearAndSetSemantics { hideFromAccessibility() })
            BoxWithConstraints(Modifier.fillMaxSize()
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Top))) {
                val room = maxHeight
                val covered = WindowInsets.safeDrawing
                // On a short screen a pinned title and footer would leave no room for the text between them.
                val sheetRoom by remember(room, density, covered, fill) {
                    derivedStateOf {
                        val free = room - with(density) { covered.getBottom(density).toDp() }
                        when {
                            free < (if (fill) 420.dp else 360.dp) -> SheetRoom.Short
                            free < 600.dp -> SheetRoom.Medium
                            else -> SheetRoom.Tall
                        }
                    }
                }
                val pinned = sheetRoom != SheetRoom.Short
                val header: @Composable () -> Unit = {
                    // As tall as the close button, which leaves while a request runs.
                    if (title != null) Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, bottom = 4.dp).heightIn(min = 48.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Text(title, color = K.fg, fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.SemiBold,
                            maxLines = 3, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f).padding(vertical = 8.dp).semantics { heading() })
                        if (dismissible) KIcon(Icons.Default.Close, stringResource(R.string.sb_dismiss), hide, target = 48.dp)
                    }
                }
                val touch = remember { SheetTouch() }
                val pullableNow by rememberUpdatedState(pullable)
                val releaseNow by rememberUpdatedState(release)
                val pullFromContent = remember(position) {
                    object : NestedScrollConnection {
                        override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset =
                            if (source == NestedScrollSource.UserInput && available.y < 0f && position.pulled > 0f && pullableNow)
                                Offset(0f, position.pullBy(available.y))
                            else Offset.Zero

                        override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset =
                            if (source == NestedScrollSource.UserInput && available.y > 0f && touch.down && pullableNow)
                                Offset(0f, position.pullBy(available.y))
                            else Offset.Zero

                        override suspend fun onPreFling(available: Velocity): Velocity {
                            if (position.pulled == 0f || !pullableNow) return Velocity.Zero
                            releaseNow(available.y)
                            return available
                        }
                    }
                }
                val scroll = rememberScrollState()
                Column(Modifier.align(Alignment.BottomCenter).widthIn(max = 640.dp).fillMaxWidth()
                    .heightIn(max = room - 8.dp)
                    .onSizeChanged { position.height = it.height }
                    .graphicsLayer { translationY = position.offset(size.height) }
                    .clip(KShape.sheet).background(K.popover)
                    // Touches between the controls stay in the sheet instead of reaching the scrim.
                    .pointerInput(touch) {
                        awaitPointerEventScope {
                            while (true) touch.down = awaitPointerEvent(PointerEventPass.Initial).changes.any { it.pressed }
                        }
                    }
                    .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom))
                    .then(if (form) Modifier else Modifier.heightIn(max = room * 0.8f))) {
                    Column(Modifier.fillMaxWidth().draggable(
                        rememberDraggableState { position.pullBy(it) }, Orientation.Vertical, enabled = pullable,
                        onDragStopped = { velocity -> releaseNow(velocity) },
                    )) {
                        Box(Modifier.fillMaxWidth().height(20.dp).clearAndSetSemantics { hideFromAccessibility() },
                            contentAlignment = Alignment.Center) {
                            if (dismissible) Box(Modifier.size(32.dp, 4.dp).background(K.muted.copy(alpha = 0.4f), KShape.mark))
                        }
                        if (pinned) header()
                    }
                    CompositionLocalProvider(LocalExitSheet provides exitThen, LocalSheetRoom provides sheetRoom) {
                        val ownScroll = fill && pinned
                        Column(Modifier.weight(1f, fill = ownScroll).nestedScroll(pullFromContent)
                            .then(if (ownScroll) Modifier else Modifier.verticalScroll(scroll).padding(bottom = 8.dp))) {
                            if (!pinned) header()
                            content()
                            if (footer != null && !pinned) {
                                Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) { footer() }
                            }
                        }
                        if (footer != null && pinned) {
                            val line = K.border
                            Box(Modifier.fillMaxWidth().drawBehind {
                                if (ownScroll || scroll.canScrollForward) drawRect(line, size = size.copy(height = 1.dp.toPx()))
                            }.padding(horizontal = 16.dp, vertical = 8.dp)) { footer() }
                        }
                    }
                }
            }
        }
    }
}

/** A mouse wheel scrolls without a release, so only a touch may pull the sheet. */
private class SheetTouch(var down: Boolean = false)

@Composable
internal fun ThreadSheetDivider() {
    Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).height(1.dp).background(K.border))
}

internal class ThreadSheetGroup(val size: Int, val content: @Composable () -> Unit)

internal inline fun forEachThreadSheetGroup(groupCount: Int, sizeAt: (Int) -> Int, show: (group: Int, firstIndex: Int) -> Unit) {
    var firstIndex = 0
    for (group in 0 until groupCount) {
        val size = sizeAt(group)
        if (size == 0) continue
        show(group, firstIndex)
        firstIndex += size
    }
}

@Composable
internal fun ThreadSheetGroups(vararg groups: ThreadSheetGroup) {
    forEachThreadSheetGroup(groups.size, { groups[it].size }) { group, firstIndex ->
        key(group) {
            if (firstIndex > 0) ThreadSheetDivider()
            groups[group].content()
        }
    }
}

@Composable
internal fun ThreadSheetRow(label: String, icon: ImageVector, enabled: Boolean = true, destructive: Boolean = false,
    closes: Boolean = true, spokenLabel: String? = null, detail: String? = null, trailing: String? = null, action: () -> Unit) {
    val exitThen = LocalExitSheet.current
    val narrow = LocalConfiguration.current.screenWidthDp < 360 || LocalDensity.current.fontScale >= 1.2f
    val trailingText: @Composable () -> Unit = {
        if (trailing != null) Text(trailing, color = K.muted, fontSize = 13.sp, style = TextStyle(fontFeatureSettings = "tnum"))
    }
    val color = when {
        !enabled -> K.dim
        destructive -> K.error
        else -> K.fg
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).keepClickable(enabled = enabled, immediate = true) {
        if (closes) exitThen(action) else action()
    }.padding(horizontal = 16.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(icon, contentDescription = null, tint = if (color == K.fg) K.muted else color, modifier = Modifier.size(20.dp))
        Column(Modifier.weight(1f)) {
            Text(label, color = color, fontSize = 15.sp, modifier = if (spokenLabel == null) Modifier
                else Modifier.clearAndSetSemantics { contentDescription = spokenLabel })
            if (detail != null) Text(detail, color = K.muted, fontSize = 13.sp)
            if (narrow) trailingText()
        }
        if (!narrow) trailingText()
    }
}

/** The main action of a form. While it is not available yet, it keeps a quiet accent so that its place stays clear. */
@Composable
internal fun SheetPrimaryButton(label: String, enabled: Boolean, icon: ImageVector? = null, onClick: () -> Unit) {
    KButton(label, onClick, enabled = enabled, icon = icon, tone = if (enabled) Tone.Primary else Tone.Quiet,
        modifier = Modifier.fillMaxWidth().background(if (enabled) Color.Transparent else K.selected, KShape.control))
}

/** A full-width choice at the end of a dialog. The sheet leaves before [action] runs. */
@Composable
internal fun ThreadSheetButton(label: String, modifier: Modifier = Modifier, tone: Tone = Tone.Neutral, icon: ImageVector? = null,
    action: () -> Unit) {
    val exitThen = LocalExitSheet.current
    KButton(label, { exitThen(action) }, modifier = modifier.fillMaxWidth(), tone = tone, icon = icon)
}
