package io.github.isac322.keep.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import io.github.isac322.keep.core.ThreadMark
import io.github.isac322.keep.core.ThreadAction
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.Hub
import io.github.isac322.keep.core.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.core.Shelf
import io.github.isac322.keep.ui.sidebar.*

@Composable
internal fun compactSessionBarHeight(): Dp = with(LocalDensity.current) {
    maxOf(52.dp, 18.75.sp.toDp() + 15.sp.toDp() + 8.dp)
}

/** The state of a thread in one or two words. */
@Composable
internal fun threadStatus(s: Session, mark: ThreadMark): String = mark.attentionWord() ?: when {
    mark == ThreadMark.DORMANT -> stringResource(when (s.shelf) {
        Shelf.SNOOZED -> R.string.sb_snoozed_shelf
        Shelf.SETTLED -> R.string.sb_settled_shelf
        else -> R.string.st_status_dormant
    })
    s.handingOff -> stringResource(R.string.j_handoff)
    else -> statusLabel(s)
}

@Composable
internal fun SessionChrome(
    wide: Boolean, row: SidebarRow?, assets: SidebarAssets, hub: Hub, activeCores: Set<String>,
    connection: ConnStatus?, online: Boolean,
    count: Int, waiting: Int, urgent: ThreadMark?, settings: Settings,
    listOpen: Boolean, onList: () -> Unit, onSearch: () -> Unit, onNew: () -> Unit,
    onAction: (ThreadAction) -> Unit, onMenu: () -> Unit, onReconnect: () -> Unit, onUnlock: () -> Unit, onMachines: () -> Unit,
    tabs: @Composable () -> Unit = {}, showTabs: Boolean = false,
    machineTag: MachineTag? = null,
    /** Drawn on what names the thread, but not on the controls, while another thread takes its place. */
    scene: Modifier = Modifier,
) {
    val chromeHeight = if (wide) 48.dp else compactSessionBarHeight()
    Column(Modifier.fillMaxWidth().background(K.chrome)) {
        if (row == null) {
            if (!wide) {
                Row(Modifier.fillMaxWidth().height(chromeHeight), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                    // The open list has the same button in its footer.
                    if (!listOpen) ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread), onNew, width = 48.dp, height = 48.dp)
                    ThreadCount(count, waiting, urgent, listOpen, onList, onSearch)
                }
                Divider()
            }
            return@Column
        }
        val s = row.session
        val mark = s.mark
        val status = threadStatus(s, mark)
        val renameLabel = stringResource(ThreadAction.RENAME.label)
        val rename = { onAction(ThreadAction.RENAME) }
        val renameSemantics = Modifier.semantics { onClick(renameLabel) { rename(); true } }
        BoxWithConstraints(Modifier.fillMaxWidth()) {
            val width = maxWidth
            val machineWidth = minOf(144.dp, width * 0.28f)
            val tabsWidth = minOf(220.dp, width * 0.35f)
            val titleWidth = with(LocalDensity.current) { maxOf(120.dp, 110.sp.toDp()) }
            val headerThreshold = if (settings.subtabsPlacement == "header") 400.dp else 460.dp
            // Leave space for the title after the state word, the four actions and the gaps.
            val headerControlsWidth = 320.dp + if (machineTag != null) machineWidth else 0.dp
            val inlineTabs = wide && showTabs && settings.subtabsPlacement != "overlay" &&
                width >= maxOf(headerThreshold, titleWidth + tabsWidth + headerControlsWidth)
            Column {
                Row(Modifier.fillMaxWidth().height(chromeHeight)
                    .padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (wide) {
                        HeaderMark(row, assets, settings, hub, activeCores, scene.padding(end = 8.dp))
                        Row(Modifier.weight(1f).fillMaxHeight().then(scene).then(renameSemantics).keepClickable(onClick = rename),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            SidebarText(row.title, size = 15.sp, modifier = Modifier.weight(1f, fill = false), weight = FontWeight.SemiBold)
                            SidebarText(status, mark.wordColor(), 12.sp, weight = FontWeight.Medium)
                            SidebarText(row.projectName, K.fg, 13.sp, Modifier.widthIn(max = width * 0.2f), weight = FontWeight.Medium)
                            val branch = row.branchName
                            if (branch != null && width >= 600.dp) SidebarText(branch, K.muted, 12.sp, Modifier.weight(0.5f, fill = false))
                            if (machineTag != null) MachineLabel(machineTag, Modifier.weight(0.4f, fill = false).widthIn(max = machineWidth))
                        }
                    } else {
                        // Below this width the title needs the room.
                        if (width >= 300.dp) HeaderMark(row, assets, settings, hub, activeCores, scene.padding(end = 8.dp))
                        Column(Modifier.weight(1f).fillMaxHeight().then(scene).then(renameSemantics).keepClickable(onClick = rename),
                            verticalArrangement = Arrangement.Center) {
                            SidebarText(row.title, size = 15.sp, weight = FontWeight.SemiBold)
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                // The state is a stop of its own for a screen reader, so that it is not lost in the title.
                                Box(Modifier.semantics(mergeDescendants = true) { contentDescription = status }) {
                                    SidebarText(status, mark.wordColor(), 12.sp, Modifier.clearAndSetSemantics {}, weight = FontWeight.Medium)
                                }
                                HeaderPlace(
                                    project = { SidebarText(row.projectName, K.fg, 12.sp, weight = FontWeight.Medium) },
                                    branch = { row.branchName?.let { SidebarText(it, K.muted, 12.sp) } },
                                    machine = { if (machineTag != null) MachineLabel(machineTag) },
                                    Modifier.weight(1f),
                                )
                            }
                        }
                    }
                    if (inlineTabs) Box(Modifier.widthIn(max = tabsWidth)) { tabs() }
                    val (pin, snooze, settle) = s.actions
                    ChromeButton(settle.icon, stringResource(settle.label), { onAction(settle) }, tint = K.fg,
                        width = 48.dp, height = 48.dp, ink = 20.dp)
                    if (wide) {
                        ChromeButton(if (s.shelf == Shelf.PINNED) Icons.Filled.PushPin else Icons.Outlined.PushPin,
                            stringResource(pin.label), { onAction(pin) }, width = 48.dp, height = 48.dp)
                        ChromeButton(snooze.icon, stringResource(snooze.label), { onAction(snooze) }, width = 48.dp, height = 48.dp)
                    }
                    ChromeButton(Icons.Default.MoreVert, stringResource(R.string.ss_thread_actions), onMenu, width = 48.dp, height = 48.dp)
                    if (!wide) ThreadCount(count, waiting, urgent, listOpen, onList, onSearch)
                }
                if (showTabs && !inlineTabs) tabs()
            }
        }
        HeaderEdge(mark)
        if (!online) ConnectionLine(null, connection, onReconnect, onUnlock, onMachines)
    }
}

/** The project keeps its name, the machine enough to tell it apart, and the branch takes what is left. */
@Composable
private fun HeaderPlace(
    project: @Composable () -> Unit, branch: @Composable () -> Unit, machine: @Composable () -> Unit, modifier: Modifier = Modifier,
) = Layout(listOf(project, branch, machine), modifier) { (projects, branches, machines), constraints ->
    val gap = 6.dp.roundToPx()
    val loose = constraints.copy(minWidth = 0, minHeight = 0)
    fun Measurable.fit(room: Int) = measure(loose.copy(maxWidth = room.coerceAtLeast(0)))
    val kept = machines.firstOrNull()?.let { minOf(it.maxIntrinsicWidth(loose.maxHeight), 64.dp.roundToPx()) + gap } ?: 0
    val name = projects.single().fit(loose.maxWidth - kept)
    val tag = machines.firstOrNull()?.fit(loose.maxWidth - name.width - gap)
    val rest = loose.maxWidth - name.width - gap - (tag?.let { it.width + gap } ?: 0)
    val head = branches.firstOrNull()?.takeIf { rest >= 32.dp.roundToPx() }?.fit(rest)
    val height = maxOf(name.height, tag?.height ?: 0, head?.height ?: 0)
    layout(constraints.maxWidth, height) {
        var x = 0
        for (part in listOfNotNull(name, head, tag)) {
            part.placeRelative(x, (height - part.height) / 2)
            x += part.width + gap
        }
    }
}

/** The project's mark with the agent in its corner, as in the list. The header spells the project out next to it. */
@Composable
private fun HeaderMark(
    row: SidebarRow, assets: SidebarAssets, settings: Settings, hub: Hub, activeCores: Set<String>, modifier: Modifier = Modifier,
) {
    Box(modifier.size(36.dp).clearAndSetSemantics {}, contentAlignment = Alignment.Center) {
        ProjectMark(row.project, row.projectName, settings, hub, activeCores, size = 30.dp, shape = KShape.key,
            scratch = row.session.isScratch || row.project?.isScratch == true)
        Box(Modifier.align(Alignment.BottomStart).size(16.dp).background(K.chrome, CircleShape), contentAlignment = Alignment.Center) {
            ThreadAgentMark(row, assets, size = 12.dp)
        }
    }
}

/** The lower edge of the header, in the color of a state that needs the user. */
@Composable
private fun HeaderEdge(mark: ThreadMark) {
    val color = animateColorAsState(if (mark.needsYou) mark.wordColor() else K.border, LocalKeepMotion.current.standardColor, label = "Header edge")
    // The thicker line grows into the header: a change of state must not move or resize the terminal.
    Box(Modifier.fillMaxWidth().height(1.dp).drawBehind {
        val thickness = (if (mark.needsYou) 2.dp else 1.dp).toPx()
        drawRect(color.value, Offset(0f, size.height - thickness), Size(size.width, thickness))
    })
}

@Composable
internal fun ChromeButton(
    icon: ImageVector, label: String, action: (() -> Unit)?, modifier: Modifier = Modifier,
    tint: Color = K.muted, width: Dp = 44.dp, height: Dp = 44.dp, ink: Dp = 18.dp,
    longAction: (() -> Unit)? = null, longLabel: String? = null,
) {
    var focused by remember { mutableStateOf(false) }
    Box(modifier.size(width, height)
        .pressScale(action != null)
        .then(if (focused) Modifier.border(2.dp, K.ring, KShape.key) else Modifier)
        .onFocusChanged { focused = it.isFocused }
        .keepClickable(enabled = action != null, bounded = false, longLabel = longLabel, onLong = longAction) {
            action?.invoke()
        }, contentAlignment = Alignment.Center) {
        Icon(icon, label, tint = if (action == null) K.dim else tint, modifier = Modifier.size(ink))
    }
}

/** Opens the list. It counts the threads that need the user, or all unsettled ones when none does. */
@Composable
private fun ThreadCount(count: Int, waiting: Int, urgent: ThreadMark?, opened: Boolean, onClick: () -> Unit, onSearch: () -> Unit) {
    val counted = if (urgent != null) waiting else count
    val action = stringResource(if (opened) R.string.sb_sidebar_collapse else R.string.sb_sidebar_expand)
    val label = stringResource(R.string.sb_sidebar_toggle_count, action, counted)
    val state = listOfNotNull(stringResource(if (opened) R.string.sb_expanded else R.string.sb_collapsed), urgent?.attentionWord())
        .joinToString(", ")
    val motion = LocalKeepMotion.current
    // Only one urgent color fades into another: against a neutral one, the number would lose its contrast on the way.
    val fill = if (urgent != null) animateColorAsState(urgent.wordColor(), motion.standardColor, label = "Thread count")
        else rememberUpdatedState(if (opened) K.selected else K.raised)
    // The canvas contrasts with every state color in both themes.
    val ink = if (urgent != null) K.canvas else if (opened) K.accentText else K.fg
    var focused by remember { mutableStateOf(false) }
    Box(Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
        .pressScale()
        .then(if (focused) Modifier.border(2.dp, K.ring, KShape.key) else Modifier)
        .onFocusChanged { focused = it.isFocused }
        .keepClickable(bounded = false, longLabel = stringResource(R.string.j_search_threads), onLong = onSearch, onClick = onClick)
        .semantics { contentDescription = label; stateDescription = state }, contentAlignment = Alignment.Center) {
        Row(Modifier.clearAndSetSemantics {}.sizeIn(minWidth = 28.dp, minHeight = 28.dp).clip(KShape.mark)
            .drawBehind { drawRect(fill.value) }.padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.Center) {
            if (urgent != null) ThreadStateBadge(urgent)
            AnimatedContent(
                counted,
                transitionSpec = {
                    val from = if (targetState > initialState) 1 else -1
                    motion.route(
                        slideInVertically(motion.snappy()) { from * it / 2 } + fadeIn(motion.timing(150, EmphasizedDecelerate)),
                        slideOutVertically(motion.snappy()) { -from * it / 2 } + fadeOut(motion.timing(120, EmphasizedAccelerate)),
                    )
                },
                label = "Thread count",
            ) { shown ->
                Text(if (shown > 99) "99+" else shown.toString(), Modifier.padding(horizontal = 2.dp),
                    color = ink, fontSize = 13.sp, lineHeight = 16.sp, fontWeight = FontWeight.Bold,
                    style = TextStyle(fontFeatureSettings = "tnum"), maxLines = 1, softWrap = false)
            }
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
