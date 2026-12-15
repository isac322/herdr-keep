package io.github.isac322.keep.ui.sidebar

import android.content.Context
import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Bedtime
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.FolderSpecial
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Text
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import io.github.isac322.keep.R
import io.github.isac322.keep.data.Hub
import io.github.isac322.keep.data.ProjectFavicon
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.data.UnifiedProject
import io.github.isac322.keep.data.arr
import io.github.isac322.keep.data.bool
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.parseColor
import io.github.isac322.keep.data.str
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.Mono
import io.github.isac322.keep.ui.Pill
import io.github.isac322.keep.ui.StatusDot
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.MenuIcon
import io.github.isac322.keep.ui.ThreadAction
import io.github.isac322.keep.ui.threadMenu
import kotlin.coroutines.cancellation.CancellationException

internal data class SidebarAssets(val agents: SidebarAgents, private val files: Set<String>) {
    fun icon(key: String?): String? = key?.let { name ->
        when {
            name in files -> name
            "$name.svg" in files -> "$name.svg"
            "$name.png" in files -> "$name.png"
            else -> null
        }
    }
}

private fun loadAssets(context: Context): SidebarAssets {
    val files = context.assets.list("").orEmpty().toHashSet()
    val registry = context.assets.open("agents.json").bufferedReader().use { json.parseToJsonElement(it.readText()) }
    val entries = buildMap {
        for (entry in registry["agents"].arr().orEmpty()) {
            val id = entry["id"].str() ?: continue
            val name = entry["name"].str() ?: continue
            val title = entry["title"]
            put(id, SidebarAgent(
                name, entry["icon"].str(), entry["tint"].bool() == true, parseColor(entry["color"].str()),
                transcriptFirst = title["priority"].str() == "transcript-over-osc",
                prefixes = title["prefixes"].arr().orEmpty().mapNotNull { it.str() },
                genericTokens = title["genericTokens"].arr().orEmpty().mapNotNull { it.str() },
                marks = title["marks"].arr().orEmpty().mapNotNull { it.str() },
                spinnerClasses = title["spinnerClasses"].arr().orEmpty().mapNotNull { it.str() },
                configurableSpinner = title["configurableSpinner"].bool() == true,
            ))
        }
    }
    return SidebarAssets(SidebarAgents(entries), files)
}

@Composable
internal fun rememberSidebarAssets(): SidebarAssets {
    val context = LocalContext.current.applicationContext
    return remember(context) { loadAssets(context) }
}

@Composable
internal fun rememberSidebarWording(): SidebarWording {
    val context = LocalContext.current
    val noProject = stringResource(R.string.sb_no_project)
    val project = stringResource(R.string.sb_project)
    val shell = stringResource(R.string.sb_shell)
    val untitled = stringResource(R.string.sb_untitled)
    val newShell = stringResource(R.string.sb_new_shell)
    return remember(context, noProject, project, shell, untitled, newShell) {
        SidebarWording(noProject, project, shell, untitled, newShell) { context.getString(R.string.sb_new_agent_session, it) }
    }
}

internal data class SidebarMetrics(val main: Dp, val meta: Dp, val control: Dp) {
    fun row(row: SidebarRow): Dp = if (row.mode == RowMode.Card) {
        val content = main + meta + (if (row.subline) meta + 3.dp else 0.dp) + 15.dp
        maxOf(if (row.subline) 84.dp else 62.dp, content)
    } else if (row.subline) maxOf(58.dp, main + meta + 11.dp)
    else maxOf(48.dp, main + 14.dp)

    fun item(item: SidebarItem): Dp = when (item) {
        is SidebarItem.Thread -> row(item.row)
        is SidebarItem.ProjectEmpty -> maxOf(36.dp, meta + 14.dp)
        is SidebarItem.NoMatchingThreads -> control * (if (item.project != null && !item.project.isScratch) 3 else 2)
        is SidebarItem.NoResults -> control * 2
        SidebarItem.EmptyInbox -> control * 2
        else -> control
    }
}

@Composable
internal fun sidebarMetrics(): SidebarMetrics = with(LocalDensity.current) {
    SidebarMetrics(maxOf(21.dp, 20.sp.toDp()), maxOf(16.dp, 16.sp.toDp()), maxOf(48.dp, 20.sp.toDp() + 20.dp))
}

internal fun sidebarIconColor(quiet: Boolean): Color = if (quiet) K.dim else K.muted

@Composable
internal fun SidebarText(
    value: String,
    color: Color = K.fg,
    size: TextUnit = 13.sp,
    modifier: Modifier = Modifier,
    weight: FontWeight = FontWeight.Normal,
    mono: Boolean = false,
    maxLines: Int = 1,
) {
    Text(value, modifier, color = color, fontSize = size, lineHeight = size * 1.25f, fontWeight = weight,
        fontFamily = if (mono) Mono else null, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun AssetIcon(path: String, size: Dp, title: String?, tint: Color? = null, modifier: Modifier = Modifier) {
    AsyncImage(
        model = remember(path) { "file:///android_asset/$path" }, contentDescription = title, modifier = modifier.size(size),
        colorFilter = tint?.let { ColorFilter.tint(it) },
    )
}

private fun projectColor(project: UnifiedProject?, name: String): Color = project?.color?.let { Color(it) }
    ?: when (Math.floorMod((project?.key ?: name).hashCode(), 6)) {
        0 -> K.accentText
        1 -> K.working
        2 -> K.done
        3 -> K.blocked
        4 -> K.violet
        else -> K.error
    }

@Composable
internal fun ProjectMark(
    project: UnifiedProject?,
    name: String,
    settings: Settings,
    hub: Hub,
    assets: SidebarAssets,
    modifier: Modifier = Modifier,
    size: Dp = 17.dp,
) {
    val key = project?.favicon?.takeIf { settings.showRepoFavicons }
    val available = key != null && hub.state.value.cores.any { it.coreId == key.coreId && it.available }
    val favicon by produceState<Pair<ProjectFavicon, ByteArray>?>(null, key, available) {
        value = if (key == null) null else try {
            hub.favicon(key, fetch = available)?.let { key to it }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null // The source core can be offline; the sigil remains usable.
        }
    }
    val bytes = favicon?.takeIf { it.first == key }?.second
    val context = LocalContext.current
    val request = remember(context, key, bytes) { bytes?.let {
        ImageRequest.Builder(context).data(it).memoryCacheKey("favicon:${key?.coreId}:${key?.path}").build()
    } }
    var loaded by remember(request) { mutableStateOf(false) }
    Box(modifier.size(size), contentAlignment = Alignment.Center) {
        if (!loaded) {
            val color = projectColor(project, name)
            val icon = assets.icon(project?.icon)
            when {
                project?.isScratch == true -> Icon(Icons.Default.Terminal, null, tint = K.dim, modifier = Modifier.size(size))
                icon != null -> AssetIcon(icon, size, null, color)
                name.isBlank() -> Icon(Icons.Default.Folder, null, tint = color, modifier = Modifier.size(size))
                else -> Box(Modifier.size(size).background(color.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) {
                    val initial = name.substring(0, name.offsetByCodePoints(0, 1)).uppercase()
                    SidebarText(initial, K.fg, 10.sp, weight = FontWeight.SemiBold)
                }
            }
        }
        if (request != null) AsyncImage(request, null, Modifier.size(size), onSuccess = { loaded = true }, onError = { loaded = false })
    }
}

@Composable
private fun AgentMark(row: SidebarRow, assets: SidebarAssets, modifier: Modifier = Modifier) {
    val spec = assets.agents.get(row.session.agent)
    val icon = assets.icon(spec?.icon)
    val tint = spec?.color?.let { Color(it) } ?: K.muted
    if (icon == null) Icon(Icons.Default.Terminal, row.agentName, tint = tint, modifier = modifier.size(17.dp))
    else AssetIcon(icon, 17.dp, row.agentName, tint.takeIf { spec?.tint == true }, modifier)
}

private fun attentionColor(kind: String?): Color? = when (kind) {
    "pending_approval", "woke" -> K.blocked
    "awaiting_input" -> K.accentText
    "failed" -> K.error
    "plan_ready" -> K.violet
    else -> null
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ThreadRow(
    row: SidebarRow,
    selectedRow: Boolean,
    settings: Settings,
    metrics: SidebarMetrics,
    clock: State<Long>,
    hub: Hub,
    assets: SidebarAssets,
    resizeStrip: Boolean,
    onOpen: ((Session) -> Unit)?,
    onAction: (Session, ThreadAction) -> Unit,
) {
    val session = row.session
    val labelColor = animatedStatusColor(statusLabelColor(row))
    val attention = elevatedAttention(session)
    val emphatic = if (settings.uxHighlightNeedsYou) attentionColor(attention)
        ?: K.done.takeIf { session.unread && (session.shelf == Shelf.Active || session.shelf == Shelf.Pinned) } else null
    val background = when {
        selectedRow -> K.selected
        emphatic != null -> emphatic.copy(alpha = 0.12f)
        else -> Color.Transparent
    }
    val ring = selectedRow && settings.uxSelectionStyle == "ring"
    val rail = when {
        ring -> K.ring
        selectedRow && settings.uxSelectionStyle == "surface" -> Color.Transparent
        selectedRow -> K.ring
        else -> emphatic ?: Color.Transparent
    }
    var menu by remember(session.key) { mutableStateOf(false) }
    val menuLabel = stringResource(R.string.sb_thread_actions)
    val actions = remember(session) { threadMenu(session) }
    val accessibleActions = actions.map { action ->
        CustomAccessibilityAction(stringResource(action.label)) { onAction(session, action); true }
    }
    val open: () -> Unit = { if (onOpen == null) menu = true else onOpen(session) }
    Box(Modifier.fillMaxWidth().height(metrics.row(row)).background(background)
        .then(if (ring) Modifier.border(1.dp, K.ring, RectangleShape) else Modifier)
        .drawBehind {
            if (rail != Color.Transparent) drawRect(rail, size = Size(3.dp.toPx(), size.height))
            session.handoffProgress?.let { progress ->
                val bar = 2.dp.toPx()
                drawRect(K.working, topLeft = Offset(0f, size.height - bar), size = Size(size.width * progress.coerceIn(8, 100) / 100, bar))
            }
        }) {
        Box(Modifier.fillMaxWidth().fillMaxHeight()
            .combinedClickable(role = Role.Button, onClick = open, onLongClickLabel = menuLabel, onLongClick = { menu = true })
            .semantics { selected = selectedRow; customActions = accessibleActions }
            .padding(horizontal = if (row.mode == RowMode.Folder) 16.dp else 12.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            if (row.mode == RowMode.Card) CardBody(row, selectedRow, settings, clock, hub, assets, labelColor)
            else SlimBody(row, selectedRow, settings, clock, hub, assets, labelColor)
        }
        if (resizeStrip) {
            // A tap still opens the row, but the strip's hold belongs to the resize gesture.
            Spacer(Modifier.align(Alignment.CenterEnd).width(SidebarWidth.RESIZE_HALF_DP.dp).fillMaxHeight()
                .clearAndSetSemantics {}.clickable(onClick = open))
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, shape = RectangleShape, containerColor = K.popover) {
            actions.forEach { action ->
                val destructive = action == ThreadAction.Delete
                DropdownMenuItem(text = { SidebarText(stringResource(action.label),
                    color = if (destructive) K.error else K.fg, size = 14.sp, maxLines = 2) },
                    leadingIcon = { MenuIcon(action.icon, if (destructive) K.error else K.muted) },
                    onClick = { menu = false; onAction(session, action) })
            }
        }
    }
}

@Composable
private fun CardBody(
    row: SidebarRow, selected: Boolean, settings: Settings, clock: State<Long>, hub: Hub, assets: SidebarAssets,
    labelColor: State<Color>,
) {
    val s = row.session
    val muted = s.unloaded && !selected
    val chrome = sidebarIconColor(settings.uxQuietChrome)
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            ProjectMark(row.project, row.projectName, settings, hub, assets)
            if (s.shelf == Shelf.Pinned) Icon(Icons.Default.PushPin, stringResource(R.string.sb_pinned),
                tint = chrome, modifier = Modifier.size(12.dp))
            SidebarText(row.projectName, K.muted, 12.sp, Modifier.weight(1f))
            CardStatus(row, clock, settings.timestampFormat, labelColor)
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            SidebarText(row.title, if (muted || row.untitled && !row.promotedBranch) K.muted else K.fg,
                15.sp, Modifier.weight(1f), FontWeight.Medium, mono = row.promotedBranch)
            if (!row.subline) {
                if (row.showHost) HostBadge(s.machineName, settings.uxQuietChrome)
                AgentMark(row, assets)
            }
        }
        if (row.subline) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                val context = LocalContext.current
                val sub = buildList {
                    if (row.promotedBranch) add(context.getString(R.string.sb_untitled_agent, row.agentName))
                    else if (!s.branch.isNullOrBlank()) add(middleEllipsis(s.branch))
                    if (s.isScratch && s.branch.isNullOrBlank() && s.machineName.isNotBlank()) add(s.machineName)
                    if (s.handoffTarget != null) add(context.getString(R.string.sb_handoff_to, s.handoffTarget))
                    if (s.childrenTotal > 0) add(childSummary(context, s))
                    else if (s.terminalCount > 1) add(context.getString(R.string.sb_terminal_count, s.terminalCount))
                }
                if (s.isWorktree && s.branch != null && !row.promotedBranch) {
                    Icon(Icons.Default.FolderSpecial, stringResource(R.string.sb_worktree), tint = chrome, modifier = Modifier.size(12.dp))
                }
                if (s.childrenTotal > 0) {
                    val childColor = animatedStatusColor(when {
                        s.childrenAttention > 0 -> K.blocked
                        s.childrenWorking > 0 -> K.working
                        s.childrenFailed > 0 -> K.error
                        else -> K.dim
                    })
                    StatusDot(childColor.value, size = 5.dp)
                }
                SidebarText(sub.joinToString(" · "), K.dim, 11.sp)
            }
            row.diff?.let { diff ->
                if (diff.additions > 0) SidebarText(stringResource(R.string.sb_diff_add, diff.additions), K.done, 11.sp)
                if (diff.deletions > 0) SidebarText(stringResource(R.string.sb_diff_remove, diff.deletions), K.error, 11.sp)
            }
            PrBadge(row, assets)
            if (row.showHost && !s.isScratch) HostBadge(s.machineName, settings.uxQuietChrome)
            AgentMark(row, assets)
        }
    }
}

@Composable
private fun SlimBody(
    row: SidebarRow, selected: Boolean, settings: Settings, clock: State<Long>, hub: Hub, assets: SidebarAssets,
    labelColor: State<Color>,
) {
    val s = row.session
    val recessive = !selected && (row.mode == RowMode.Settled || row.mode == RowMode.Snoozed || row.mode == RowMode.Archived)
    val projectLeading = row.mode == RowMode.Settled || row.mode == RowMode.Snoozed || row.mode == RowMode.Archived
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            if (projectLeading) ProjectMark(row.project, row.projectName, settings, hub, assets,
                Modifier.alpha(if (recessive) 0.65f else 1f))
            else Box(Modifier.size(20.dp), contentAlignment = Alignment.TopStart) {
                AgentMark(row, assets)
                val status = if (s.working) K.working else attentionColor(elevatedAttention(s))
                val statusColor by animatedStatusColor(status ?: if (s.unloaded) K.dim else Color.Transparent)
                if (status != null) Box(Modifier.align(Alignment.BottomEnd)) { StatusDot(statusColor, pulse = true, size = 6.dp) }
                else if (s.unloaded) Box(Modifier.align(Alignment.BottomEnd).size(6.dp)
                    .background(K.canvas, CircleShape).border(1.dp, statusColor, CircleShape))
            }
            SidebarText(row.title, if (recessive || row.untitled && !row.promotedBranch) K.muted else K.fg,
                14.sp, Modifier.weight(1f), mono = row.promotedBranch)
            if (row.showHost) HostBadge(s.machineName, settings.uxQuietChrome)
            if (row.mode == RowMode.Settled) PrBadge(row, assets)
            SlimStatus(row, clock, settings.timestampFormat, labelColor)
        }
        if (row.subline) {
            val context = LocalContext.current
            val details = buildList {
                if (row.mode == RowMode.Folder && settings.boringSidebarMultilineRows) {
                    if (row.promotedBranch) add(context.getString(R.string.sb_untitled_agent, row.agentName))
                    else s.branch?.let { add(middleEllipsis(it)) }
                    if (s.unloaded) add(context.getString(R.string.sb_sleeping))
                }
                if (s.childrenTotal > 0) add(childSummary(context, s))
            }
            Row(Modifier.padding(start = 24.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                if (details.isNotEmpty()) SidebarText(details.joinToString(" · "), K.dim, 11.sp, Modifier.weight(1f, fill = false))
                if (row.mode == RowMode.Folder && settings.boringSidebarMultilineRows) PrBadge(row, assets)
            }
        }
    }
}

private fun childSummary(context: Context, s: Session): String {
    val total = context.getString(R.string.sb_child_total, s.childrenTotal)
    val status = when {
        s.childrenAttention > 0 -> context.getString(R.string.sb_child_attention, s.childrenAttention)
        s.childrenWorking > 0 -> context.getString(R.string.sb_child_working, s.childrenWorking)
        s.childrenFailed > 0 -> context.getString(R.string.sb_child_failed, s.childrenFailed)
        else -> return total
    }
    return "$total · $status"
}

private fun middleEllipsis(value: String): String = if (value.length <= 24) value else value.take(12) + "…" + value.takeLast(11)

@Composable
private fun HostBadge(name: String, quiet: Boolean) {
    if (name.isBlank()) return
    Box(Modifier.widthIn(max = 68.dp)) { Pill(name, color = K.muted, bg = if (quiet) Color.Transparent else K.raised) }
}

@Composable
private fun PrBadge(row: SidebarRow, assets: SidebarAssets) {
    val pr = row.pr ?: return
    val color = when {
        row.branchPrUnowned -> K.dim
        pr.draft -> K.dim
        pr.state == "OPEN" -> K.done
        pr.state == "MERGED" -> K.violet
        pr.state == "CLOSED" -> K.error
        else -> K.muted
    }
    val icon = assets.icon(if (pr.state == "MERGED") "git-merge" else "git-pull-request")
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        if (!row.branchPrUnowned && icon != null) AssetIcon(icon, 11.dp, null, color)
        SidebarText(pr.number?.let { stringResource(R.string.sb_pr_number, it) } ?: stringResource(R.string.sb_pr_pushed), color, 11.sp)
        if (row.otherPrCount > 0) SidebarText(stringResource(R.string.sb_diff_add, row.otherPrCount), K.dim, 11.sp)
    }
}

@Composable
private fun animatedStatusColor(target: Color): State<Color> =
    animateColorAsState(target, LocalKeepMotion.current.standardColor, label = "Thread status color")

@Composable
private fun StatusLabel(icon: ImageVector, text: String, color: Color, since: String = "") {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Icon(icon, null, modifier = Modifier.size(12.dp), tint = color)
        if (text.isNotBlank()) SidebarText(text, color, 11.sp, weight = FontWeight.Medium)
        if (since.isNotBlank()) SidebarText(since, color.copy(alpha = 0.82f), 11.sp)
    }
}

@Composable
private fun WorkStatus(row: SidebarRow, clock: State<Long>, card: Boolean, color: Color) {
    val context = LocalContext.current
    val s = row.session
    val working = if (row.status == RowStatus.Working) {
        s.workingSince?.takeIf { it > 0 }?.let { compactDuration(clock.value - it).format(context) }
            ?: if (card) stringResource(R.string.sb_short_work) else ""
    } else stringResource(R.string.sb_child_working_badge, s.childrenWorking)
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        StatusDot(color, pulse = true, size = 8.dp)
        if (working.isNotBlank()) SidebarText(working, color, 11.sp)
    }
}

private fun SidebarRow.snoozeDeadline() = session.snoozedUntil?.takeIf { mode == RowMode.Snoozed && it > 0 }

private fun statusLabelColor(row: SidebarRow): Color = when (row.status) {
    RowStatus.ChildInput -> K.blocked
    RowStatus.ChildFailed -> K.error
    RowStatus.Working, RowStatus.ChildWorking -> K.working
    else -> if (row.mode != RowMode.Card) {
        if (row.snoozeDeadline() != null) K.blocked else K.dim
    } else when (row.status) {
        RowStatus.Approval, RowStatus.Woke -> K.blocked
        RowStatus.Input -> K.accentText
        RowStatus.Failed -> K.error
        RowStatus.Plan -> K.violet
        RowStatus.Settle, RowStatus.Done -> K.done
        else -> K.dim
    }
}

@Composable
private fun CardStatus(row: SidebarRow, clock: State<Long>, timeFormat: String, colorState: State<Color>) {
    val s = row.session
    val color by colorState
    val ctx = LocalContext.current
    fun age() = formatTimestamp(ctx, s.lastActivityAt, timeFormat, if (usesWallClock(timeFormat)) 0 else clock.value)
    fun waiting() = s.primaryAttention?.takeIf { it.source == "self" && it.kind == s.ownActivity }
        ?.sinceMs?.let { since -> clock.value.let { now -> if (now - since >= 60_000) formatRelative(ctx, since, now) else "" } }.orEmpty()
    when (row.status) {
        RowStatus.Approval -> StatusLabel(Icons.Default.ErrorOutline, stringResource(R.string.sb_short_approve), color, waiting())
        RowStatus.Input -> StatusLabel(Icons.Default.Edit, stringResource(R.string.sb_short_input), color, waiting())
        RowStatus.Failed -> StatusLabel(Icons.Default.Close, stringResource(R.string.sb_short_fail), color, waiting())
        RowStatus.Plan -> StatusLabel(Icons.Default.AutoAwesome, stringResource(R.string.sb_short_plan), color, waiting())
        RowStatus.ChildInput -> StatusLabel(Icons.Default.ErrorOutline, stringResource(R.string.sb_child_input_badge), color)
        RowStatus.ChildFailed -> StatusLabel(Icons.Default.Close, stringResource(R.string.sb_child_fail_badge), color)
        RowStatus.Working, RowStatus.ChildWorking -> WorkStatus(row, clock, card = true, color = color)
        RowStatus.Woke -> StatusLabel(Icons.Default.Notifications, stringResource(R.string.sb_short_woke), color)
        RowStatus.Settle -> Pill(stringResource(R.string.sb_settle), color, K.done.copy(alpha = 0.14f))
        RowStatus.Done -> StatusLabel(Icons.Default.Check, age().ifBlank { stringResource(R.string.sb_short_done) }, color)
        RowStatus.Sleeping -> StatusLabel(Icons.Default.Bedtime, stringResource(R.string.sb_sleeping), color)
        RowStatus.Time -> SidebarText(age(), color, 11.sp)
    }
}

@Composable
private fun SlimStatus(row: SidebarRow, clock: State<Long>, timeFormat: String, colorState: State<Color>) {
    val s = row.session
    val color by colorState
    val context = LocalContext.current
    when (row.status) {
        RowStatus.ChildInput -> StatusLabel(Icons.Default.ErrorOutline, stringResource(R.string.sb_child_input_badge), color)
        RowStatus.ChildFailed -> StatusLabel(Icons.Default.Close, stringResource(R.string.sb_child_fail_badge), color)
        RowStatus.Working, RowStatus.ChildWorking -> WorkStatus(row, clock, card = false, color = color)
        else -> {
            val timestamp = if (row.mode == RowMode.Archived) s.archivedAt else s.lastActivityAt
            val text = row.snoozeDeadline()?.let { timeLeft(it - clock.value).format(context) }
                ?: formatTimestamp(context, timestamp, timeFormat, if (usesWallClock(timeFormat)) 0 else clock.value)
            if (s.unloaded && row.mode != RowMode.Archived) StatusLabel(Icons.Default.Bedtime, text, color)
            else SidebarText(text, color, 11.sp)
        }
    }
}
