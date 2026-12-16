package io.github.isac322.keep.ui.sidebar

import android.os.SystemClock
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.*
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import io.github.isac322.keep.R
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.LocalKeepMotion
import kotlin.math.abs

@Composable
internal fun ChromeButton(
    icon: ImageVector, label: String, action: (() -> Unit)?, modifier: Modifier = Modifier,
    tint: Color = K.muted, width: Dp = 44.dp, height: Dp = 44.dp, ink: Dp = 18.dp,
) {
    val interactions = remember { MutableInteractionSource() }
    val pressed by interactions.collectIsPressedAsState()
    val opacity by animateFloatAsState(if (pressed) 0.7f else 1f,
        LocalKeepMotion.current.timing(100), label = "Chrome press")
    Box(modifier.size(width, height).clickable(interactionSource = interactions, indication = null,
        enabled = action != null, role = Role.Button) { action?.invoke() }, contentAlignment = Alignment.Center) {
        Icon(icon, label, tint = if (action == null) K.dim else tint, modifier = Modifier.size(ink).graphicsLayer { alpha = opacity })
    }
}

@Composable
internal fun ThreadCount(count: Int, attention: Boolean, onClick: () -> Unit, onSearch: () -> Unit) {
    val label = stringResource(R.string.j_thread_count, count)
    Box(Modifier.size(44.dp).combinedClickable(role = Role.Button, onClick = onClick,
        onLongClickLabel = stringResource(R.string.j_search_threads), onLongClick = onSearch)
        .semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
        Box(Modifier.size(22.dp).border(1.dp, K.border, RoundedCornerShape(4.dp)), contentAlignment = Alignment.Center) {
            Text(if (count > 99) "99+" else count.toString(), color = if (attention) K.attentionWord else K.muted,
                fontSize = 11.sp, lineHeight = 12.sp, fontWeight = FontWeight.Bold, style = androidx.compose.ui.text.TextStyle(fontFeatureSettings = "tnum"),
                textAlign = TextAlign.Center, maxLines = 1, softWrap = false)
        }
    }
}

@Composable
internal fun ThreadRail(
    rows: List<SidebarRow>, selectedKey: String?, available: Set<String>, assets: SidebarAssets, ime: Boolean,
    onList: () -> Unit, onSearch: () -> Unit, onOpen: (Session) -> Unit, onActions: (Session) -> Unit,
    onSettings: () -> Unit, onNew: () -> Unit,
) {
    Box(Modifier.fillMaxSize().background(K.chrome)) {
        Column(Modifier.fillMaxHeight().align(Alignment.CenterEnd).width(44.dp).clipToBounds()) {
            ThreadCount(rows.size, rows.any { threadMark(it.session).needsYou }, onList, onSearch)
            LazyColumn(Modifier.weight(1f)) {
                for (group in ThreadGroup.entries) {
                    val entries = rows.filter { threadMark(it.session).group == group }
                    if (entries.isEmpty()) continue
                    if (entries.first() != rows.firstOrNull()) item(key = "separator:$group") {
                        Box(Modifier.fillMaxWidth().height(9.dp), contentAlignment = Alignment.Center) {
                            Spacer(Modifier.size(24.dp, 1.dp).background(K.border))
                        }
                    }
                    items(entries, key = { it.session.key }) { row ->
                        RailCell(row, assets, row.session.key == selectedKey, row.session.coreId in available,
                            { onOpen(row.session) }, { onActions(row.session) })
                    }
                }
            }
            if (!ime) {
                ChromeButton(Icons.Default.Settings, stringResource(R.string.sb_settings), onSettings)
                ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread), onNew)
            }
        }
        Spacer(Modifier.align(Alignment.CenterEnd).width(1.dp).fillMaxHeight().background(K.border))
    }
}

@Composable
private fun RailCell(row: SidebarRow, assets: SidebarAssets, active: Boolean, online: Boolean, open: () -> Unit, actions: () -> Unit) {
    val s = row.session
    val mark = threadMark(s)
    val haptic = LocalHapticFeedback.current
    val currentOpen by rememberUpdatedState(open)
    val currentActions by rememberUpdatedState(actions)
    var held by remember { mutableStateOf(false) }
    var preview by remember { mutableStateOf(false) }
    val reduce = LocalKeepMotion.current.reduced
    val pressed by animateFloatAsState(if (held) 0.7f else 1f, tween(if (reduce) 0 else 100), label = "Rail press")
    val selection by animateFloatAsState(if (active) 1f else 0f, tween(if (reduce) 0 else 150), label = "Rail selection")
    val previewAlpha by animateFloatAsState(if (preview) 1f else 0f, tween(150), label = "Rail preview")
    val muted = !active && (!online || mark == ThreadMark.Dormant || mark == ThreadMark.Done && !s.unread)
    val menuLabel = stringResource(R.string.ss_thread_actions)
    val word = mark.attentionWord()
    Box(
        Modifier.fillMaxWidth().height(if (mark.needsYou) 56.dp else 44.dp)
            .semantics {
                contentDescription = if (word == null) row.title else "${row.title} · $word"
                role = Role.Button
                selected = active
                onClick { currentOpen(); true }
                onLongClick(menuLabel) { currentActions(); true }
            }
            .pointerInput(s.key) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    held = true
                    val started = down.uptimeMillis
                    val gesture = RailPressGesture()
                    fun performActions() {
                        held = false
                        preview = false
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        currentActions()
                    }
                    try {
                        var elapsed = 0L
                        while (true) {
                            val next = if (elapsed < RailPopoverMs) RailPopoverMs else ListHoldMs
                            val wait = next - (SystemClock.uptimeMillis() - started)
                            val event = if (wait > 0L) withTimeoutOrNull(wait) { awaitPointerEvent() } else null
                            val change = event?.changes?.firstOrNull { it.id == down.id }
                            val pos = change?.position ?: down.position
                            val inside = pos.x >= 0f && pos.x < size.width && pos.y >= 0f && pos.y < size.height
                            if (event != null && (change == null || change.isConsumed || event.changes.any { it.id != down.id && it.pressed })) break
                            elapsed = if (event == null) next else requireNotNull(change).uptimeMillis - started
                            when (gesture.update(elapsed, inside, change?.pressed == false)) {
                                RailPress.Waiting -> Unit
                                RailPress.Popover -> preview = true
                                RailPress.Cancelled -> break
                                RailPress.Open -> { change?.consume(); currentOpen(); break }
                                RailPress.Actions -> { change?.consume(); performActions(); break }
                            }
                            if (change?.pressed == true) {
                                awaitPointerEvent(androidx.compose.ui.input.pointer.PointerEventPass.Final)
                                if (change.isConsumed) break
                            }
                        }
                    } finally {
                        held = false
                        preview = false
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Spacer(Modifier.matchParentSize().graphicsLayer { alpha = selection }.background(K.selected))
        Spacer(Modifier.align(Alignment.CenterStart).fillMaxHeight().width(2.dp)
            .graphicsLayer { alpha = selection }.background(K.accent))
        Column(Modifier.graphicsLayer { alpha = pressed * if (muted) 0.5f else 1f }, horizontalAlignment = Alignment.CenterHorizontally) {
            Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                ThreadAgentMark(row, assets, size = 20.dp)
                if (mark != ThreadMark.Done && mark != ThreadMark.Idle) {
                    Box(Modifier.align(Alignment.BottomEnd).offset(x = 3.dp, y = 2.dp)
                        .size(12.dp).background(K.chrome, RoundedCornerShape(4.dp)), contentAlignment = Alignment.Center) {
                        ThreadStateMark(mark)
                    }
                }
            }
            if (mark.needsYou) Text(shortName(row.title), color = mark.wordColor(), fontSize = 10.sp,
                lineHeight = 12.sp, maxLines = 1, softWrap = false, modifier = Modifier.padding(top = 3.dp))
        }
        if (preview || previewAlpha > 0f) {
            Popup(popupPositionProvider = RailPopoverPosition) {
                val shape = RoundedCornerShape(8.dp)
                Box(Modifier.widthIn(max = 220.dp).background(K.chrome, shape).border(1.dp, K.border, shape)
                    .padding(horizontal = 8.dp, vertical = 6.dp)) {
                    Column(Modifier.graphicsLayer { alpha = previewAlpha }) {
                        Text(row.title, color = K.fg, fontSize = 14.sp, fontWeight = if (s.unread) FontWeight.SemiBold else FontWeight.Normal)
                        if (word != null) SidebarText(word, mark.wordColor(), 12.sp)
                    }
                }
            }
        }
    }
}

private object RailPopoverPosition : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset =
        IntOffset(anchorBounds.right.coerceAtMost((windowSize.width - popupContentSize.width).coerceAtLeast(0)),
            (anchorBounds.top + (anchorBounds.height - popupContentSize.height) / 2).coerceIn(0, (windowSize.height - popupContentSize.height).coerceAtLeast(0)))
}

@Composable
internal fun ThreadMark.attentionWord(): String? = when (this) {
    ThreadMark.Approval -> stringResource(R.string.j_approval)
    ThreadMark.Input -> stringResource(R.string.j_input)
    ThreadMark.Plan -> stringResource(R.string.j_plan)
    ThreadMark.Failed -> stringResource(R.string.j_failed)
    ThreadMark.Helper -> stringResource(R.string.j_helper)
    ThreadMark.Woke -> stringResource(R.string.j_woke)
    else -> null
}

internal fun ThreadMark.wordColor(): Color = if (this == ThreadMark.Failed) K.error else K.attentionWord

@Composable
internal fun ThreadStateMark(mark: ThreadMark) {
    when (mark) {
        ThreadMark.Approval, ThreadMark.Input, ThreadMark.Plan, ThreadMark.Helper, ThreadMark.Woke ->
            Text("?", color = K.blocked, fontSize = 10.sp, lineHeight = 10.sp, fontWeight = FontWeight.Bold)
        ThreadMark.Handoff -> Icon(Icons.AutoMirrored.Filled.ArrowForward, null, tint = K.dim, modifier = Modifier.size(10.dp))
        ThreadMark.Idle -> Spacer(Modifier.width(10.dp))
        else -> {
            val ring = mark == ThreadMark.Working || mark == ThreadMark.ChildWorking || mark == ThreadMark.Dormant
            val color = when (mark) {
                ThreadMark.Failed -> K.error
                ThreadMark.Done -> K.done
                ThreadMark.Dormant -> K.dim
                else -> K.working
            }
            Canvas(Modifier.size(if (ring) 10.dp else 6.dp)) {
                if (ring) {
                    val stroke = 1.5.dp.toPx()
                    drawCircle(color.copy(alpha = if (mark == ThreadMark.Dormant) 1f else 0.25f), radius = (size.width - stroke) / 2, style = Stroke(stroke))
                    if (mark != ThreadMark.Dormant) drawArc(color, -90f, 260f, false,
                        topLeft = Offset(stroke / 2, stroke / 2), size = androidx.compose.ui.geometry.Size(size.width - stroke, size.height - stroke), style = Stroke(stroke))
                } else drawCircle(color)
            }
        }
    }
}

@Composable
internal fun BoxScope.OverlayResizeHandle(widthDp: Float, used: Boolean, onUsed: () -> Unit, onWidth: (Float) -> Unit, onMenu: () -> Unit, onHold: () -> Unit) {
    val width by rememberUpdatedState(widthDp)
    val alreadyUsed by rememberUpdatedState(used)
    val use by rememberUpdatedState(onUsed)
    val resize by rememberUpdatedState(onWidth)
    val menu by rememberUpdatedState(onMenu)
    val haptic by rememberUpdatedState(onHold)
    val label = stringResource(R.string.j_thread_list)
    Box(Modifier.align(Alignment.CenterEnd).fillMaxHeight().width(12.dp)
        .semantics { onLongClick(label) { menu(); true } }
        .pointerInput(Unit) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                val deadline = down.uptimeMillis + ListHoldMs
                var pending = true
                var draft = width
                while (true) {
                    val event = if (pending) {
                        val wait = deadline - SystemClock.uptimeMillis()
                        if (wait > 0) withTimeoutOrNull(wait) { awaitPointerEvent() } else null
                    } else awaitPointerEvent()
                    val c = event?.changes?.firstOrNull { it.id == down.id }
                    if (event != null && (c == null || c.isConsumed || event.changes.any { it.id != down.id && it.pressed })) break
                    if (pending && c != null && !c.pressed) break
                    if (pending && c != null && (c.position - down.position).getDistance() > viewConfiguration.touchSlop) break
                    if (pending && (event == null || requireNotNull(c).uptimeMillis >= deadline)) {
                        haptic()
                        if (alreadyUsed) { c?.consume(); menu(); break }
                        use()
                        pending = false
                    }
                    if (!pending && c != null) {
                        draft += c.positionChange().x / density
                        resize(overlayWidth(draft))
                        draft = overlayWidth(draft)
                        c.consume()
                        if (!c.pressed) break
                    }
                }
            }
        })
}
