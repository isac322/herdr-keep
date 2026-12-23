package io.github.isac322.keep.ui

import io.github.isac322.keep.core.ThreadMark
import io.github.isac322.keep.core.ThreadAction
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Snooze
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.stateDescription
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
import io.github.isac322.keep.core.Shelf
import io.github.isac322.keep.ui.sidebar.*

@Composable
internal fun compactSessionBarHeight(): Dp = with(LocalDensity.current) {
    maxOf(CompactBarDp.dp, 18.75.sp.toDp() + 15.sp.toDp() + 8.dp)
}

@Composable
internal fun SessionChrome(
    wide: Boolean, row: SidebarRow?, assets: SidebarAssets, connection: ConnStatus?, online: Boolean,
    count: Int, needsYou: Boolean, settings: Settings,
    listOpen: Boolean, onList: () -> Unit, onSearch: () -> Unit, onNew: () -> Unit,
    onAction: (ThreadAction) -> Unit, onMenu: () -> Unit, onReconnect: () -> Unit, onUnlock: () -> Unit, onMachines: () -> Unit,
    tabs: @Composable () -> Unit = {}, showTabs: Boolean = false,
    machineTag: MachineTag? = null,
) {
    val chromeHeight = if (wide) 48.dp else compactSessionBarHeight()
    Column(Modifier.fillMaxWidth().background(K.chrome)) {
        if (row == null) {
            if (!wide) {
                Row(Modifier.fillMaxWidth().height(chromeHeight), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                    ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread), onNew, width = 48.dp, height = 48.dp)
                    ThreadCount(count, needsYou, listOpen, onList, onSearch)
                }
                Divider()
            }
            return@Column
        }
        val s = row.session
        val mark = s.mark
        val status = mark.attentionWord() ?: when (mark) {
            ThreadMark.DORMANT -> stringResource(when (s.shelf) {
                Shelf.SNOOZED -> R.string.sb_snoozed
                Shelf.SETTLED -> R.string.sb_settled
                else -> R.string.st_status_dormant
            })
            else -> if (s.handingOff) stringResource(R.string.j_handoff) else statusLabel(s)
        }
        val meta = if (wide) listOfNotNull(status, row.projectName, s.branch?.takeUnless(String::isBlank)).joinToString(" · ")
            else row.projectName
        val renameLabel = stringResource(ThreadAction.RENAME.label)
        val rename = { onAction(ThreadAction.RENAME) }
        val renameSemantics = Modifier.semantics { onClick(renameLabel) { rename(); true } }
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val width = maxWidth
            val machineWidth = minOf(if (wide) 144.dp else 84.dp, width * 0.28f)
            val tabsWidth = minOf(220.dp, width * 0.35f)
            val titleWidth = with(LocalDensity.current) { maxOf(120.dp, 110.sp.toDp()) }
            val headerThreshold = if (settings.subtabsPlacement == "header") 400.dp else 460.dp
            // Leave space for the title after the three actions, status glyph and gaps.
            val headerControlsWidth = 184.dp + if (machineTag != null) machineWidth else 0.dp
            val inlineTabs = wide && showTabs && settings.subtabsPlacement != "overlay" &&
                width >= maxOf(headerThreshold, titleWidth + tabsWidth + headerControlsWidth)
            Column {
                Row(Modifier.fillMaxWidth().height(chromeHeight)
                    .padding(start = if (machineTag == null) 10.dp else 0.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (machineTag != null) {
                        MachineLabel(machineTag, Modifier.widthIn(max = machineWidth))
                    }
                    if (!wide) ThreadAgentMark(row, assets)
                    // The wide bar spells the status out next to the title.
                    Box(Modifier.size(12.dp).then(if (wide) Modifier else Modifier.semantics { contentDescription = status }),
                        contentAlignment = Alignment.Center) { ThreadStateMark(mark) }
                    if (wide) {
                        Row(Modifier.weight(1f).fillMaxHeight().then(renameSemantics).keepClickable(onClick = rename),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                            SidebarText(row.title, size = 14.sp, modifier = Modifier.weight(1f, fill = false),
                                weight = if (s.unread) FontWeight.SemiBold else FontWeight.Normal)
                            SidebarText(meta, K.dim, 12.sp, Modifier.weight(1f))
                        }
                    } else {
                        Column(Modifier.weight(1f).then(renameSemantics).keepClickable(onClick = rename)) {
                            SidebarText(row.title, size = 15.sp, weight = FontWeight.SemiBold)
                            SidebarText(meta, K.dim, 12.sp)
                        }
                    }
                    if (inlineTabs) Box(Modifier.widthIn(max = tabsWidth)) { tabs() }
                    if (wide) {
                        val pin = if (s.shelf == Shelf.PINNED) ThreadAction.UNPIN else ThreadAction.PIN
                        ChromeButton(if (s.shelf == Shelf.PINNED) Icons.Filled.PushPin else Icons.Outlined.PushPin,
                            stringResource(pin.label), { onAction(pin) }, width = 48.dp, height = 48.dp, ink = 16.dp)
                        ChromeButton(Icons.Default.Snooze, stringResource(ThreadAction.SNOOZE.label),
                            { onAction(ThreadAction.SNOOZE) }, width = 48.dp, height = 48.dp, ink = 16.dp)
                    }
                    ChromeButton(Icons.Default.MoreVert, stringResource(R.string.ss_thread_actions), onMenu, width = 48.dp, height = 48.dp)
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
    var focused by remember { mutableStateOf(false) }
    Box(modifier.size(width, height)
        .then(if (focused) Modifier.border(2.dp, K.ring, RoundedCornerShape(6.dp)) else Modifier)
        .onFocusChanged { focused = it.isFocused }
        .keepClickable(enabled = action != null, bounded = false, longLabel = longLabel, onLong = longAction) {
            action?.invoke()
        }, contentAlignment = Alignment.Center) {
        Icon(icon, label, tint = if (action == null) K.dim else tint, modifier = Modifier.size(ink))
    }
}

@Composable
private fun ThreadCount(count: Int, attention: Boolean, opened: Boolean, onClick: () -> Unit, onSearch: () -> Unit) {
    val action = stringResource(if (opened) R.string.sb_sidebar_collapse else R.string.sb_sidebar_expand)
    val label = stringResource(R.string.sb_sidebar_toggle_count, action, count)
    val state = stringResource(if (opened) R.string.sb_expanded else R.string.sb_collapsed)
    val shape = RoundedCornerShape(6.dp)
    var focused by remember { mutableStateOf(false) }
    Box(Modifier.size(48.dp)
        .then(if (focused) Modifier.border(2.dp, K.ring, shape) else Modifier)
        .onFocusChanged { focused = it.isFocused }
        .keepClickable(bounded = false, longLabel = stringResource(R.string.j_search_threads), onLong = onSearch, onClick = onClick)
        .semantics { contentDescription = label; stateDescription = state }, contentAlignment = Alignment.Center) {
        Box(Modifier.widthIn(min = 24.dp).heightIn(min = 24.dp)
            .then(if (opened) Modifier.background(K.selected, shape) else Modifier)
            .border(1.dp, if (opened) K.accentText else K.border, shape).padding(horizontal = 4.dp),
            contentAlignment = Alignment.Center) {
            Text(if (count > 99) "99+" else count.toString(),
                color = if (attention) K.attentionWord else if (opened) K.accentText else K.fg,
                fontSize = 11.sp, lineHeight = 12.sp, fontWeight = FontWeight.Bold, style = TextStyle(fontFeatureSettings = "tnum"),
                textAlign = TextAlign.Center, maxLines = 1, softWrap = false,
                modifier = Modifier.clearAndSetSemantics {})
        }
    }
}

/** One tappable line naming why a machine or its threads are not reachable and the action that fixes it. */
@Composable
internal fun ConnectionLine(machine: String?, connection: ConnStatus?, onReconnect: () -> Unit, onUnlock: () -> Unit, onMachines: () -> Unit) {
    if (connection == ConnStatus.Connecting) {
        Text(stringResource(R.string.mc_connecting).let { if (machine == null) it else "$machine · $it" },
            modifier = Modifier.fillMaxWidth().background(K.raised).padding(horizontal = 12.dp, vertical = 7.dp),
            color = K.working, fontSize = 13.sp)
        Divider()
        return
    }
    val label: Int
    val action: () -> Unit
    when (connection) {
        ConnStatus.KeyLocked -> { label = R.string.j_locked_unlock; action = onUnlock }
        is ConnStatus.HostKeyChanged -> { label = R.string.j_key_changed_review; action = onMachines }
        is ConnStatus.NeedsHostKey -> { label = R.string.j_review_host_key; action = onMachines }
        ConnStatus.KeyUnavailable -> { label = R.string.bio_key_retry; action = onReconnect }
        is ConnStatus.Online if !connection.info.keepd.available -> { label = R.string.j_keep_lost_reconnect; action = onReconnect }
        else -> { label = R.string.j_offline_reconnect; action = onReconnect }
    }
    val text = stringResource(label)
    val icon = when (connection) {
        ConnStatus.KeyLocked -> Icons.Default.Lock
        is ConnStatus.HostKeyChanged, is ConnStatus.NeedsHostKey -> Icons.Default.VerifiedUser
        ConnStatus.KeyUnavailable -> Icons.Default.Key
        else -> Icons.Default.Refresh
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).background(K.raised)
        .keepClickable(onClick = action).padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(icon, null, tint = K.attentionWord, modifier = Modifier.size(18.dp))
        Text(if (machine == null) text else "$machine · $text", Modifier.weight(1f), color = K.attentionWord, fontSize = 13.sp)
    }
    Divider()
}
