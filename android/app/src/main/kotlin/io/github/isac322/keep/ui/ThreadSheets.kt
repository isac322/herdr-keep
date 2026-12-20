package io.github.isac322.keep.ui

import android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import io.github.isac322.keep.R
import io.github.isac322.keep.diag.Diag
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val LocalExitSheet = compositionLocalOf<((() -> Unit) -> Unit)?> { null }

@Composable
internal fun ThreadSheet(
    onDismiss: () -> Unit,
    title: String? = null,
    dismissible: Boolean = true,
    menu: String? = null,
    form: Boolean = false,
    footer: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val motion = LocalKeepMotion.current
    val reduced = motion.reduced
    val light = K.isLight
    val enterMs = 300
    val exitMs = 200
    val scope = rememberCoroutineScope()
    val dismiss by rememberUpdatedState(onDismiss)
    var entered by remember { mutableStateOf(reduced) }
    var closing by remember { mutableStateOf(false) }
    val exitThen: (() -> Unit) -> Unit = { after ->
        if (!closing) {
            closing = true
            entered = false
            if (reduced) after() else scope.launch { delay(exitMs.toLong()); after() }
        }
    }
    val hide = { if (dismissible) exitThen(dismiss) }
    Dialog(onDismissRequest = hide, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val dialog = (LocalView.current.parent as? DialogWindowProvider)?.window
        SideEffect {
            dialog?.setDimAmount(0f)
            dialog?.setWindowAnimations(0)
            dialog?.setSoftInputMode(SOFT_INPUT_ADJUST_RESIZE)
            if (dialog != null) {
                WindowCompat.getInsetsController(dialog, dialog.decorView).apply {
                    isAppearanceLightStatusBars = light
                    isAppearanceLightNavigationBars = light
                }
            }
        }
        Box(Modifier.fillMaxSize()) {
            val opacity by animateFloatAsState(if (entered) 0.28f else 0f,
                if (entered) motion.timing(enterMs, EmphasizedDecelerate) else motion.timing(exitMs, EmphasizedAccelerate),
                label = "Sheet scrim")
            Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = opacity))
                .clickable(interactionSource = null, indication = null, enabled = dismissible, onClick = hide)
                .clearAndSetSemantics { hideFromAccessibility() })
            BoxWithConstraints(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.union(WindowInsets.ime))) {
                val heightLimit = if (form) maxHeight else maxHeight * 0.66f
                AnimatedVisibility(entered, Modifier.align(Alignment.BottomCenter),
                    enter = if (reduced) EnterTransition.None else fadeIn(motion.timing(enterMs, EmphasizedDecelerate)) +
                        slideInVertically(motion.timing(enterMs, EmphasizedDecelerate)) { it },
                    exit = if (reduced) ExitTransition.None else fadeOut(motion.timing(exitMs, EmphasizedAccelerate)) +
                        slideOutVertically(motion.timing(exitMs, EmphasizedAccelerate)) { it }) {
                    val shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp)
                    Column(Modifier.widthIn(max = 640.dp).fillMaxWidth().heightIn(max = heightLimit)
                        .clip(shape).background(K.popover)
                        .pointerInput(Unit) { awaitPointerEventScope { while (true) awaitPointerEvent() } }) {
                        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(bottom = 8.dp)) {
                            if (title != null) Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 4.dp),
                                verticalAlignment = Alignment.CenterVertically) {
                                Text(title, color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.weight(1f).padding(vertical = 10.dp).semantics { heading() })
                                if (dismissible) KIcon(Icons.Default.Close, stringResource(R.string.sb_dismiss), hide, target = 48.dp)
                            }
                            CompositionLocalProvider(LocalExitSheet provides exitThen) { content() }
                        }
                        if (footer != null) {
                            Divider()
                            Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) { footer() }
                        }
                    }
                }
            }
        }
        LaunchedEffect(Unit) {
            entered = true
            if (menu != null) Diag.event("menu.open", "menu" to menu)
        }
    }
}

@Composable
internal fun ThreadSheetDivider() {
    Box(Modifier.fillMaxWidth().padding(vertical = 4.dp).height(1.dp).background(K.border))
}

internal class ThreadSheetGroup(val size: Int, val content: @Composable (firstIndex: Int) -> Unit)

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
            groups[group].content(firstIndex)
        }
    }
}

internal fun threadSheetPick(menu: String, action: String, index: Int) {
    Diag.event("menu.pick", "menu" to menu, "action" to action, "index" to index)
}

@Composable
internal fun ThreadSheetRow(label: String, icon: ImageVector, enabled: Boolean = true, destructive: Boolean = false,
    closes: Boolean = true, spokenLabel: String? = null, detail: String? = null, action: () -> Unit) {
    val exitThen = LocalExitSheet.current
    val color = when {
        !enabled -> K.dim
        destructive -> K.error
        else -> K.fg
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).keepClickable(enabled = enabled, immediate = true) {
        if (closes && exitThen != null) exitThen(action) else action()
    }
        .padding(horizontal = 16.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(icon, contentDescription = null, tint = if (color == K.fg) K.muted else color, modifier = Modifier.size(18.dp))
        Column(Modifier.weight(1f)) {
            Text(label, color = color, fontSize = 14.sp, modifier = if (spokenLabel == null) Modifier
                else Modifier.clearAndSetSemantics { contentDescription = spokenLabel })
            if (detail != null) Text(detail, color = K.muted, fontSize = 13.sp)
        }
    }
}

@Composable
internal fun ThreadSheetCancel(onDismiss: () -> Unit) = ThreadSheetRow(stringResource(R.string.sb_cancel), Icons.Default.Close, action = onDismiss)
