package io.github.isac322.keep.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Snooze
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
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
    onList: () -> Unit, onSearch: () -> Unit, onNew: () -> Unit,
    onAction: (ThreadAction) -> Unit, onMenu: () -> Unit, onReconnect: () -> Unit, onUnlock: () -> Unit, onMachines: () -> Unit,
    tabs: @Composable () -> Unit = {}, showTabs: Boolean = false,
) {
    Column(Modifier.fillMaxWidth().background(K.chrome)) {
        if (row == null) {
            if (!wide) {
                Row(Modifier.fillMaxWidth().height(48.dp), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                    ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread), onNew)
                    ThreadCount(count, needsYou, onList, onSearch)
                }
                Divider()
            }
            return@Column
        }
        val s = row.session
        val mark = threadMark(s)
        val status = mark.attentionWord() ?: when (mark) {
            ThreadMark.Handoff -> stringResource(R.string.j_handoff)
            ThreadMark.Dormant -> stringResource(when (s.shelf) {
                Shelf.Snoozed -> R.string.sb_snoozed
                Shelf.Settled -> R.string.sb_settled
                else -> R.string.st_status_dormant
            })
            else -> statusLabel(s)
        }
        val meta = if (wide) listOfNotNull(status, row.projectName, s.branch?.takeUnless(String::isBlank), s.machineName)
            else listOf(row.projectName, s.machineName)
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val width = maxWidth
            val inlineTabs = wide && showTabs && settings.subtabsPlacement != "overlay" &&
                width >= if (settings.subtabsPlacement == "header") 400.dp else 460.dp
            Column {
                Row(Modifier.fillMaxWidth().height(if (wide) 32.dp else 48.dp).padding(start = 10.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (!wide) ThreadAgentMark(row, assets)
                    Box(Modifier.width(12.dp), contentAlignment = Alignment.Center) { ThreadStateMark(mark) }
                    if (wide) {
                        Row(Modifier.weight(1f).fillMaxHeight().clickable { onAction(ThreadAction.Rename) },
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                            SidebarText(row.title, size = 14.sp, modifier = Modifier.weight(1f, fill = false),
                                weight = if (s.unread) FontWeight.SemiBold else FontWeight.Normal)
                            SidebarText(meta.joinToString(" · "), K.dim, 12.sp, Modifier.weight(1f))
                        }
                    } else {
                        Column(Modifier.weight(1f).clickable { onAction(ThreadAction.Rename) }) {
                            SidebarText(row.title, size = 15.sp, weight = FontWeight.SemiBold)
                            SidebarText(meta.joinToString(" · "), K.dim, 12.sp)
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
                    if (!wide) ThreadCount(count, needsYou, onList, onSearch)
                }
                if (showTabs && !inlineTabs) tabs()
            }
        }
        Divider()
        if (!online) ConnectionLine(null, connection, onReconnect, onUnlock, onMachines)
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
    Box(Modifier.fillMaxWidth().heightIn(min = 28.dp).clickable(role = Role.Button, onClick = action).padding(horizontal = 10.dp),
        contentAlignment = Alignment.CenterStart) {
        SidebarText(if (machine == null) text else "$machine · $text", K.attentionWord, 12.sp)
    }
    Divider()
}
