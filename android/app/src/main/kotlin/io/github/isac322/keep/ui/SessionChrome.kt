package io.github.isac322.keep.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Snooze
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.ui.sidebar.*

@Composable
internal fun SessionChrome(
    wide: Boolean, row: SidebarRow?, assets: SidebarAssets, connection: ConnStatus?, online: Boolean,
    count: Int, needsYou: Boolean, settings: Settings,
    listOpen: Boolean, onList: () -> Unit, onSearch: () -> Unit, onNew: () -> Unit,
    onAction: (ThreadAction) -> Unit, onMenu: () -> Unit, onReconnect: () -> Unit, onUnlock: () -> Unit, onMachines: () -> Unit,
    tabs: @Composable () -> Unit = {}, showTabs: Boolean = false,
    machineTag: MachineTag? = null,
) {
    Column(Modifier.fillMaxWidth().background(K.chrome)) {
        if (row == null) {
            if (!wide) {
                Row(Modifier.fillMaxWidth().height(CompactBarDp.dp), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                    ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread), onNew)
                    ThreadCount(count, needsYou, listOpen, onList, onSearch)
                }
                Divider()
            }
            return@Column
        }
        val s = row.session
        val mark = threadMark(s)
        val status = mark.attentionWord() ?: when (mark) {
            ThreadMark.Dormant -> stringResource(when (s.shelf) {
                Shelf.Snoozed -> R.string.sb_snoozed
                Shelf.Settled -> R.string.sb_settled
                else -> R.string.st_status_dormant
            })
            else -> if (s.handoffProgress != null) stringResource(R.string.j_handoff) else statusLabel(s)
        }
        val meta = if (wide) listOfNotNull(status, row.projectName, s.branch?.takeUnless(String::isBlank)).joinToString(" · ")
            else row.projectName
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val width = maxWidth
            val inlineTabs = wide && showTabs && settings.subtabsPlacement != "overlay" &&
                width >= if (settings.subtabsPlacement == "header") 400.dp else 460.dp
            Column {
                Row(Modifier.fillMaxWidth().height(if (wide) 32.dp else CompactBarDp.dp)
                    .padding(start = if (machineTag == null) 10.dp else 0.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (machineTag != null) {
                        Box(Modifier.width(4.dp).fillMaxHeight().background(machineTag.color))
                        SidebarText(
                            machineTag.label, K.fg, 11.sp,
                            Modifier.widthIn(max = minOf(if (wide) 144.dp else 84.dp, width * 0.28f))
                                .background(machineTag.color.copy(alpha = 0.15f))
                                .padding(horizontal = 5.dp, vertical = 2.dp),
                            weight = FontWeight.Medium,
                        )
                    }
                    if (!wide) ThreadAgentMark(row, assets)
                    Box(Modifier.width(12.dp), contentAlignment = Alignment.Center) { ThreadStateMark(mark) }
                    if (wide) {
                        Row(Modifier.weight(1f).fillMaxHeight().keepClickable { onAction(ThreadAction.Rename) },
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                            SidebarText(row.title, size = 14.sp, modifier = Modifier.weight(1f, fill = false),
                                weight = if (s.unread) FontWeight.SemiBold else FontWeight.Normal)
                            SidebarText(meta, K.dim, 12.sp, Modifier.weight(1f))
                        }
                    } else {
                        Column(Modifier.weight(1f).keepClickable { onAction(ThreadAction.Rename) }) {
                            SidebarText(row.title, size = 15.sp, weight = FontWeight.SemiBold)
                            SidebarText(meta, K.dim, 12.sp)
                        }
                    }
                    if (inlineTabs) Box(Modifier.widthIn(max = minOf(220.dp, width * 0.35f))) { tabs() }
                    if (wide) {
                        val pin = if (s.shelf == Shelf.Pinned) ThreadAction.Unpin else ThreadAction.Pin
                        ChromeButton(if (s.shelf == Shelf.Pinned) Icons.Filled.PushPin else Icons.Outlined.PushPin,
                            stringResource(pin.label), { onAction(pin) }, height = 32.dp, ink = 16.dp)
                        ChromeButton(Icons.Default.Snooze, stringResource(ThreadAction.Snooze.label),
                            { onAction(ThreadAction.Snooze) }, height = 32.dp, ink = 16.dp)
                    }
                    ChromeButton(Icons.Default.MoreVert, stringResource(R.string.ss_thread_actions), onMenu,
                        height = if (wide) 32.dp else 44.dp)
                    if (!wide) ThreadCount(count, needsYou, listOpen, onList, onSearch)
                }
                if (showTabs && !inlineTabs) tabs()
            }
        }
        Divider()
        if (!online) ConnectionLine(null, connection, onReconnect, onUnlock, onMachines)
    }
}

@Composable
internal fun ChromeButton(
    icon: ImageVector, label: String, action: (() -> Unit)?, modifier: Modifier = Modifier,
    tint: Color = K.muted, width: Dp = 44.dp, height: Dp = 44.dp, ink: Dp = 18.dp,
    longAction: (() -> Unit)? = null, longLabel: String? = null,
) {
    Box(modifier.size(width, height).keepClickable(enabled = action != null, bounded = false,
        longLabel = longLabel, onLong = longAction) { action?.invoke() }, contentAlignment = Alignment.Center) {
        Icon(icon, label, tint = if (action == null) K.dim else tint, modifier = Modifier.size(ink))
    }
}

@Composable
private fun ThreadCount(count: Int, attention: Boolean, opened: Boolean, onClick: () -> Unit, onSearch: () -> Unit) {
    val action = stringResource(if (opened) R.string.sb_sidebar_collapse else R.string.sb_sidebar_expand)
    val label = stringResource(R.string.sb_sidebar_toggle_count, action, count)
    Box(Modifier.size(44.dp).keepClickable(bounded = false,
        longLabel = stringResource(R.string.j_search_threads), onLong = onSearch, onClick = onClick)
        .semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
        Box(Modifier.size(24.dp).border(1.dp, if (opened) K.accent else K.border, RoundedCornerShape(4.dp)),
            contentAlignment = Alignment.Center) {
            Text(if (count > 99) "99+" else count.toString(), color = if (attention) K.attentionWord else K.muted,
                fontSize = 11.sp, lineHeight = 12.sp, fontWeight = FontWeight.Bold, style = TextStyle(fontFeatureSettings = "tnum"),
                textAlign = TextAlign.Center, maxLines = 1, softWrap = false,
                modifier = Modifier.clearAndSetSemantics {})
        }
    }
}

/** One tappable line naming why a machine is not online and the action that fixes it. */
@Composable
internal fun ConnectionLine(machine: String?, connection: ConnStatus?, onReconnect: () -> Unit, onUnlock: () -> Unit, onMachines: () -> Unit) {
    val label: Int
    val action: () -> Unit
    when (connection) {
        ConnStatus.KeyLocked -> { label = R.string.j_locked_unlock; action = onUnlock }
        is ConnStatus.HostKeyChanged -> { label = R.string.j_key_changed_review; action = onMachines }
        is ConnStatus.NeedsHostKey -> { label = R.string.j_review_host_key; action = onMachines }
        ConnStatus.KeyUnavailable -> { label = R.string.bio_key_retry; action = onReconnect }
        else -> { label = R.string.j_offline_reconnect; action = onReconnect }
    }
    val text = stringResource(label)
    Box(Modifier.fillMaxWidth().heightIn(min = 28.dp).keepClickable(onClick = action).padding(horizontal = 10.dp),
        contentAlignment = Alignment.CenterStart) {
        SidebarText(if (machine == null) text else "$machine · $text", K.attentionWord, 12.sp)
    }
    Divider()
}
