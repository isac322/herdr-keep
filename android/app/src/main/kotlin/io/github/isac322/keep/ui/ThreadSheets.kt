package io.github.isac322.keep.ui

import android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import io.github.isac322.keep.R
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val sheetEasing = CubicBezierEasing(0.23f, 1f, 0.32f, 1f)
private val LocalExitSheet = compositionLocalOf<((() -> Unit) -> Unit)?> { null }

@Composable
internal fun ThreadSheet(onDismiss: () -> Unit, title: String? = null, dismissible: Boolean = true, content: @Composable ColumnScope.() -> Unit) {
    val reduced = LocalKeepMotion.current.reduced
    val light = K.isLight
    val enterMs = if (reduced) 150 else 480
    val exitMs = if (reduced) 150 else 300
    val scope = rememberCoroutineScope()
    val dismiss by rememberUpdatedState(onDismiss)
    var entered by remember { mutableStateOf(false) }
    var closing by remember { mutableStateOf(false) }
    val exitThen: (() -> Unit) -> Unit = { after ->
        if (!closing) {
            closing = true
            entered = false
            scope.launch { delay(exitMs.toLong()); after() }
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
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val heightLimit = maxHeight * 0.5f
            val safeBottom = WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal)
            val opacity by animateFloatAsState(if (entered) 0.12f else 0f,
                tween(if (entered) enterMs else exitMs, easing = sheetEasing), label = "Sheet scrim")
            Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = opacity))
                .clickable(interactionSource = null, indication = null, onClick = hide))
            val enter = fadeIn(tween<Float>(enterMs, easing = sheetEasing))
            val exit = fadeOut(tween<Float>(exitMs, easing = sheetEasing))
            AnimatedVisibility(entered, Modifier.align(Alignment.BottomCenter),
                enter = if (reduced) enter else enter + slideInVertically(tween(enterMs, easing = sheetEasing)) { it },
                exit = if (reduced) exit else exit + slideOutVertically(tween(exitMs, easing = sheetEasing)) { it }) {
                val shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp)
                Column(Modifier.fillMaxWidth().heightIn(max = heightLimit).clip(shape).background(K.popover)
                    .pointerInput(Unit) { awaitPointerEventScope { while (true) awaitPointerEvent() } }
                    .verticalScroll(rememberScrollState()).windowInsetsPadding(safeBottom).padding(bottom = 8.dp)) {
                    if (title != null) Text(title, color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 8.dp).semantics { heading() })
                    CompositionLocalProvider(LocalExitSheet provides exitThen) { content() }
                }
            }
        }
        LaunchedEffect(Unit) { entered = true }
    }
}

@Composable
internal fun ThreadSheetRow(label: String, icon: ImageVector, enabled: Boolean = true, destructive: Boolean = false,
    closes: Boolean = true, action: () -> Unit) {
    val exitThen = LocalExitSheet.current
    val color = when {
        !enabled -> K.dim
        destructive -> K.error
        else -> K.fg
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).clickable(enabled = enabled, role = Role.Button) {
        if (closes && exitThen != null) exitThen(action) else action()
    }
        .padding(horizontal = 16.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(icon, contentDescription = null, tint = if (color == K.fg) K.muted else color, modifier = Modifier.size(18.dp))
        Text(label, color = color, fontSize = 14.sp)
    }
}

@Composable
internal fun ThreadSheetCancel(onDismiss: () -> Unit) = ThreadSheetRow(stringResource(R.string.sb_cancel), Icons.Default.Close, action = onDismiss)
