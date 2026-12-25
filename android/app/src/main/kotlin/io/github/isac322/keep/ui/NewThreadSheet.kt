package io.github.isac322.keep.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.LaunchPlace
import io.github.isac322.keep.core.LaunchSpot
import io.github.isac322.keep.core.LaunchTarget
import io.github.isac322.keep.core.NewThread
import io.github.isac322.keep.core.ThreadMark
import io.github.isac322.keep.core.ThreadMode
import io.github.isac322.keep.core.ThreadStep
import io.github.isac322.keep.core.launchAgent
import io.github.isac322.keep.core.launchMatch
import io.github.isac322.keep.core.launchSpot
import io.github.isac322.keep.core.sameFolder
import io.github.isac322.keep.data.HubMachineUnavailable
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.coreLaunches
import io.github.isac322.keep.ui.sidebar.ProjectMark
import io.github.isac322.keep.ui.sidebar.SidebarAssets
import io.github.isac322.keep.ui.sidebar.SidebarRow
import io.github.isac322.keep.ui.sidebar.SidebarText
import io.github.isac322.keep.ui.sidebar.ThreadAgentMark
import io.github.isac322.keep.ui.sidebar.ThreadListData
import io.github.isac322.keep.ui.sidebar.formatTimestamp
import io.github.isac322.keep.ui.sidebar.wordColor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** What the sheet opens at: a project, and one of its folders. Without the folder the core chooses it. */
internal data class NewThreadAt(val projectKey: String, val coreId: String? = null, val folder: String? = null)

private enum class LaunchPanel { Options, Threads }

private val LaunchTarget.startable get() = places.any { it.available }

/**
 * Choose a project, then start the thread with the button of an agent. [open]: the thread on screen, whose project
 * is offered first. [onCreated] gets the new thread's key.
 */
@Composable
internal fun NewThreadSheet(
    app: KeepApp, state: HubState, data: ThreadListData, settings: Settings, machineTags: MachineTags, assets: SidebarAssets,
    at: NewThreadAt?, open: String?, hidden: Set<String>,
    onMachines: () -> Unit, onOpen: (String) -> Unit, onDismiss: () -> Unit,
    onCreated: (key: String) -> Unit,
) {
    val hub = app.hub
    val routes = remember(state.cores) { state.cores.filter { it.available }.distinctBy { it.coreId } }
    val launches = remember(settings.launches) { settings.coreLaunches }
    var recentKeys by remember { mutableStateOf(emptyList<String>()) }
    val targets = remember(data, launches) { data.launchTargets(launches, recentKeys) }
    SideEffect { if (recentKeys.isEmpty()) recentKeys = targets.recent.map { it.key } }
    val projects = remember(targets) { targets.recent + targets.others }
    val byKey = remember(targets) { (projects + targets.scratch).associateBy { it.key } }
    fun target(key: String): LaunchTarget? = byKey[key] ?: byKey[data.project(key)?.key]
    /** A project can get another key while the sheet is open, for example once its repository is known. */
    fun LaunchSpot.current() = target(key)?.let { copy(key = it.key) } ?: this

    val opening = remember(targets) {
        if (at != null) target(at.projectKey)?.let { launchSpot(it, at.coreId, at.folder) }
        else data.launchStart(launches, open).let { start -> target(start.key)?.let { launchSpot(it, start.coreId, null) } }
    }
    var chosen by remember { mutableStateOf<LaunchSpot?>(null) }
    // Until a machine is there, the start can still change. Then only the user moves it.
    SideEffect { if (chosen == null && routes.any { it.coreId == opening?.coreId }) chosen = opening }

    val query = rememberTextFieldState()
    val queryText = query.text.toString().trim()
    val found = remember(targets, queryText) {
        if (queryText.isEmpty()) null else data.searchProjects(queryText).mapNotNull(byKey::get)
    }
    // What a search selects stays selected while its machine comes and goes.
    val matched = remember(queryText, chosen, found.isNullOrEmpty()) { found?.let { launchMatch(it, chosen?.current()) } }
    val current = if (found == null) (chosen ?: opening)?.current() else matched?.current()
    val selected = current?.let { target(it.key) }
    val place = selected?.places?.firstOrNull { it.coreId == current.coreId && it.folder == current.folder }
    var modes by remember { mutableStateOf(emptyMap<LaunchSpot, ThreadMode>()) }
    val mode = place?.let { if (it.canWorktree) modes[current] ?: it.mode else it.mode }
    val branch = remember(selected?.key) { TextFieldState() }
    var panel by remember { mutableStateOf<LaunchPanel?>(null) }

    var adding by remember { mutableStateOf(false) }
    var added by remember { mutableStateOf<Pair<String, String>?>(null) }
    var refreshProjects by remember(added) { mutableIntStateOf(0) }
    var addedDelayed by remember(added) { mutableStateOf(false) }
    val addedSpot = added?.let { (core, folder) ->
        projects.firstNotNullOfOrNull { p ->
            p.places.firstOrNull { it.coreId == core && sameFolder(it.folder, folder) }?.let { LaunchSpot(p.key, it.coreId, it.folder) }
        }
    }
    LaunchedEffect(addedSpot) {
        if (addedSpot != null) {
            chosen = addedSpot
            added = null
        }
    }
    LaunchedEffect(added, refreshProjects) {
        val (core, _) = added ?: return@LaunchedEffect
        addedDelayed = false
        if (refreshProjects > 0) state.cores.firstOrNull { it.coreId == core }?.let { hub.conn(it.connId)?.machine?.refresh() }
        delay(4_000)
        addedDelayed = true
    }

    val route = routes.firstOrNull { it.coreId == current?.coreId }
    var probed by remember(route?.coreId) { mutableStateOf(route?.let { hub.agents[it.coreId] }) }
    LaunchedEffect(route) {
        val at = route ?: return@LaunchedEffect
        try {
            probed = hub.probeAgents(at.connId, at.coreId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // The machine went offline; the sheet follows its route.
        }
    }
    // The buttons stay in place, disabled, while no machine is known or it still answers.
    var lastAgents by remember { mutableStateOf<List<String>?>(null) }
    SideEffect { if (probed != null) lastAgents = probed }
    var starting by remember { mutableStateOf<String?>(null) }
    var error by remember(current, mode) { mutableStateOf<Int?>(null) }
    val busy = starting != null
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    fun stopTyping() {
        focus.clearFocus()
        keyboard?.hide()
    }
    fun start(agent: String) {
        if (starting != null || route == null || selected == null || place == null || mode == null) return
        starting = agent
        error = null
        stopTyping()
        scope.launch {
            try {
                val thread = NewThread(place.coreId, mode, place.folder, selected.name.takeIf(String::isNotBlank), agent, branch.text.toString())
                onCreated(hub.startThread(route.connId, thread, from = open).key)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                error = startError(failure)
            } finally {
                starting = null
            }
        }
    }

    if (adding) {
        AddProjectSheet(hub, routes, onDismiss = { adding = false }, initialCore = route?.coreId,
            onAdded = { core, folder ->
                added = core to folder
                query.edit { replace(0, length, "") }
                adding = false
            })
        return
    }

    val twoPanes = LocalConfiguration.current.screenWidthDp >= TwoPaneDp
    val list = rememberLazyListState()
    LaunchedEffect(chosen?.key, found == null) {
        val key = chosen?.current()?.key ?: return@LaunchedEffect
        if (found != null) return@LaunchedEffect
        // Headings and "No project" have rows of their own.
        val recent = targets.recent.indexOfFirst { it.key == key }
        val other = targets.others.indexOfFirst { it.key == key }
        val index = if (recent >= 0) 2 + recent else if (other >= 0) 3 + targets.recent.size + other else 0
        val shown = snapshotFlow { list.layoutInfo }.first { it.totalItemsCount > index && it.visibleItemsInfo.isNotEmpty() }
        if (shown.visibleItemsInfo.none { it.key == key && it.offset >= 0 && it.offset + it.size <= shown.viewportEndOffset }) list.scrollToItem(index)
    }
    fun choose(target: LaunchTarget) {
        stopTyping()
        added = null
        chosen = if (target.key == selected?.key) current else launchSpot(target, null, null)
    }

    ThreadSheet(onDismiss, stringResource(R.string.nt_title), dismissible = !busy, form = true, fill = routes.isNotEmpty(),
        footer = if (routes.isEmpty()) null else { {
            LaunchBar(
                selected, place, mode, machineTags, assets, settings, data, hidden,
                threads = if (twoPanes) null else selected?.threads.orEmpty(),
                agents = probed ?: lastAgents, ready = probed != null && added == null, starting = starting, branch = branch, panel = panel, onPanel = { panel = it },
                message = {
                    error?.let { FlowError(stringResource(it)) }
                    if (added != null) {
                        if (addedDelayed) {
                            FlowError(stringResource(R.string.flow_project_update_delayed))
                            KButton(stringResource(R.string.sb_retry), { refreshProjects++ }, enabled = !busy)
                        } else Text(stringResource(R.string.flow_project_added_pending), color = K.muted, fontSize = 13.sp)
                    } else if (place != null && !place.available) {
                        FlowError(stringResource(R.string.sheet_machine_offline, place.machineName))
                    }
                },
                onPlace = { place ->
                    added = null
                    chosen = selected?.let { LaunchSpot(it.key, place.coreId, place.folder) }
                },
                onMode = { if (current != null) modes = modes + (current to it) },
                onOpen = onOpen, onStart = { start(it) },
            )
        } }) {
        if (routes.isEmpty()) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
                Text(stringResource(R.string.nt_no_machine), color = K.fg, fontSize = 15.sp)
                KButton(stringResource(R.string.mc_title), onMachines,
                    modifier = Modifier.fillMaxWidth().padding(top = 12.dp), tone = Tone.Primary)
            }
            return@ThreadSheet
        }
        val short = LocalSheetRoom.current == SheetRoom.Short
        if (projects.isNotEmpty()) KField(query, stringResource(R.string.nt_search), Modifier.padding(horizontal = 16.dp),
            placeholder = stringResource(R.string.nt_search), showLabel = false, leading = Icons.Default.Search)
        val now = rememberSidebarClock(seconds = false)
        val activeCores = remember(routes) { routes.mapTo(hashSetOf()) { it.coreId } }
        Row(if (short) Modifier.heightIn(max = 232.dp) else Modifier.weight(1f)) {
            LazyColumn(Modifier.weight(1f).selectableGroup(), state = list,
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp)) {
                fun rows(targets: List<LaunchTarget>) = projectRows(targets) { target ->
                    val name = target.name
                    TargetRow(target, name, target.key == selected?.key, enabled = !busy && target.startable, machineTags,
                        age = if (found == null && target.key !in recentKeys) ""
                            else formatTimestamp(LocalContext.current, target.updatedAt, settings.timestampFormat, now.value),
                        mark = {
                            ProjectMark(data.project(target.key), name, settings, hub, activeCores, size = 32.dp, shape = KShape.key)
                        }) { choose(target) }
                }
                if (found != null) {
                    rows(found)
                    if (found.isEmpty()) item("none") {
                        Text(stringResource(R.string.nt_no_match, queryText), color = K.muted, fontSize = 14.sp,
                            modifier = Modifier.padding(12.dp))
                    }
                } else {
                    item(targets.scratch.key) {
                        TargetRow(targets.scratch, stringResource(R.string.nt_no_project), targets.scratch.key == selected?.key,
                            enabled = !busy && targets.scratch.startable, machineTags, age = "",
                            detail = stringResource(R.string.nt_no_project_detail),
                            mark = { ProjectMark(null, "", settings, hub, activeCores, size = 32.dp, shape = KShape.key, scratch = true) },
                        ) { choose(targets.scratch) }
                    }
                    if (targets.recent.isNotEmpty()) {
                        item("recent") { Label(stringResource(R.string.nt_recent)) }
                        rows(targets.recent)
                    }
                    if (targets.others.isNotEmpty()) {
                        item("others") { Label(stringResource(R.string.nt_all_projects)) }
                        rows(targets.others)
                    }
                }
                if (found.isNullOrEmpty()) item("add") {
                    KButton(stringResource(R.string.sb_add_project), { stopTyping(); adding = true },
                        tone = Tone.Quiet, enabled = !busy, icon = Icons.Default.Add)
                }
            }
            if (twoPanes) {
                Box(Modifier.width(1.dp).then(if (short) Modifier else Modifier.fillMaxHeight()).background(K.border))
                Column(Modifier.width(264.dp).verticalScroll(rememberScrollState()).padding(horizontal = 8.dp, vertical = 8.dp)) {
                    if (selected != null) OpenThreads(selected, data, assets, settings, machineTags, hidden, enabled = !busy, onOpen)
                }
            }
        }
    }
}

/** From this width on, the threads of the project stand beside the list. */
private const val TwoPaneDp = 600

private fun startError(failure: Exception): Int = when (failure) {
    is HubMachineUnavailable -> R.string.flow_thread_offline
    is CoreException.NewThread -> when (failure.step) {
        ThreadStep.REACH -> R.string.flow_thread_offline
        ThreadStep.PREPARE -> R.string.flow_thread_prepare
        ThreadStep.FOLDER -> R.string.flow_thread_folder
        ThreadStep.TERMINAL -> R.string.flow_thread_terminal
    }
    is CoreException.Rpc -> if (failure.kind == "spawn_failed") R.string.flow_thread_spawn else R.string.flow_thread_error
    else -> R.string.flow_thread_error
}

private fun LazyListScope.projectRows(targets: List<LaunchTarget>, row: @Composable (LaunchTarget) -> Unit) =
    items(targets, key = { it.key }) { row(it) }

@Composable
private fun Label(text: String) {
    Text(text, color = K.muted, fontSize = 13.sp, fontWeight = FontWeight.Medium,
        modifier = Modifier.padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 4.dp).semantics { heading() })
}

@Composable
private fun TargetRow(
    target: LaunchTarget, name: String, selected: Boolean, enabled: Boolean, machineTags: MachineTags, age: String,
    detail: String? = null, mark: @Composable () -> Unit, onClick: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(KShape.control)
            .background(if (selected) K.selected else Color.Transparent)
            .selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.alpha(if (target.startable) 1f else 0.5f).clearAndSetSemantics {}) { mark() }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            SidebarText(name, if (target.startable) K.fg else K.dim, 15.sp, weight = FontWeight.Medium)
            val hint = target.places.firstNotNullOfOrNull { it.hint }
            when {
                detail != null -> SidebarText(detail, K.muted, 12.sp)
                !target.startable -> SidebarText(stringResource(R.string.nt_offline_short, target.places.first().machineName), K.muted, 12.sp)
                else -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (place in target.places.filter { it.available }.distinctBy { it.coreId }) {
                        val tag = machineTags.of(place.coreId) ?: continue
                        MachineMark(tag, Modifier.weight(1f, fill = false))
                    }
                    val folder = hint ?: target.places.first().folder.takeIf { !machineTags.enabled }
                    if (folder != null) Text(folder, color = K.muted, fontSize = 12.sp, fontFamily = Mono, maxLines = 1,
                        overflow = TextOverflow.StartEllipsis, modifier = Modifier.weight(1f, fill = false))
                }
            }
        }
        if (selected) Icon(Icons.Default.Check, null, tint = K.ring, modifier = Modifier.size(20.dp))
        else if (age.isNotEmpty()) Text(age, color = K.muted, fontSize = 12.sp, maxLines = 1, style = TextStyle(fontFeatureSettings = "tnum"))
    }
}

@Composable
private fun MachineMark(tag: MachineTag, modifier: Modifier = Modifier) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
        Box(Modifier.size(6.dp).background(tag.color, CircleShape))
        SidebarText(tag.label, K.muted, 12.sp, overflow = TextOverflow.MiddleEllipsis)
    }
}

@Composable
private fun OpenThreads(
    target: LaunchTarget, data: ThreadListData, assets: SidebarAssets, settings: Settings, machineTags: MachineTags, hidden: Set<String>,
    enabled: Boolean,
    onOpen: (String) -> Unit,
) {
    val exitThen = LocalExitSheet.current
    val now = rememberSidebarClock(seconds = false)
    val rows = target.threads.filterNot(hidden::contains).mapNotNull(data::row)
    Text(stringResource(R.string.nt_open_threads), color = K.muted, fontSize = 13.sp, fontWeight = FontWeight.Medium,
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp).semantics { heading() })
    if (rows.isEmpty()) Text(stringResource(R.string.nt_no_threads), color = K.muted, fontSize = 13.sp, modifier = Modifier.padding(8.dp))
    for (row in rows) OpenThread(row, assets, machineTags.of(row.session), formatTimestamp(LocalContext.current, row.session.ageSince, settings.timestampFormat, now.value),
        enabled) { exitThen { onOpen(row.session.key) } }
}

@Composable
private fun OpenThread(row: SidebarRow, assets: SidebarAssets, machineTag: MachineTag?, age: String, enabled: Boolean, onClick: () -> Unit) {
    val mark = row.session.mark
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(KShape.control).keepClickable(enabled = enabled, immediate = true, onClick = onClick)
        .padding(horizontal = 8.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        ThreadAgentMark(row, assets)
        Column(Modifier.weight(1f)) {
            SidebarText(row.title, K.fg, 14.sp)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (mark != ThreadMark.IDLE) SidebarText(threadStatus(row.session, mark), mark.wordColor(), 12.sp, weight = FontWeight.Medium)
                if (machineTag != null) MachineMark(machineTag, Modifier.weight(1f, fill = false))
                if (age.isNotEmpty()) SidebarText(age, K.muted, 12.sp)
            }
        }
    }
}

/** What starts, and a button for each agent that starts it. [threads]: offered behind a button, or null when they are in view. */
@Composable
private fun LaunchBar(
    target: LaunchTarget?, place: LaunchPlace?, mode: ThreadMode?, machineTags: MachineTags, assets: SidebarAssets, settings: Settings,
    data: ThreadListData, hidden: Set<String>, threads: List<String>?, agents: List<String>?, ready: Boolean, starting: String?,
    branch: TextFieldState, panel: LaunchPanel?, onPanel: (LaunchPanel?) -> Unit, message: @Composable () -> Unit,
    onPlace: (LaunchPlace) -> Unit, onMode: (ThreadMode) -> Unit, onOpen: (String) -> Unit, onStart: (String) -> Unit,
) {
    val room = LocalSheetRoom.current
    val busy = starting != null
    val threadCount = threads.orEmpty().count { it !in hidden }
    val hasOptions = target != null && (!target.isScratch || target.places.size > 1)
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        val shown = panel.takeIf { if (it == LaunchPanel.Threads) threadCount > 0 else hasOptions }
        if (shown != null && target != null) {
            val scroll = rememberScrollState()
            Column(when (room) {
                SheetRoom.Short -> Modifier
                SheetRoom.Medium -> Modifier.heightIn(max = 132.dp).verticalScroll(scroll)
                SheetRoom.Tall -> Modifier.heightIn(max = 264.dp).verticalScroll(scroll)
            }, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (shown == LaunchPanel.Threads) OpenThreads(target, data, assets, settings, machineTags, hidden, enabled = !busy, onOpen)
                else {
                    if (place?.canWorktree == true && mode != null) {
                        PanelLabel(stringResource(R.string.nt_where))
                        Segmented(listOf(ThreadMode.WORKTREE to stringResource(R.string.nt_worktree), ThreadMode.LOCAL to stringResource(R.string.nt_local)),
                            mode, enabled = { !busy }, onSelect = onMode)
                    }
                    if (target.places.size > 1) {
                        PanelLabel(stringResource(R.string.nt_machine))
                        Segmented(target.places.map { p ->
                            val twice = target.places.count { it.coreId == p.coreId } > 1
                            p to listOfNotNull(p.machineName, p.hint.takeIf { twice }).joinToString(" · ")
                        }, place, enabled = { !busy && it?.available == true }) { if (it != null) onPlace(it) }
                    }
                    if (mode == ThreadMode.WORKTREE) KField(branch, stringResource(R.string.nt_branch),
                        placeholder = stringResource(R.string.nt_branch_automatic), mono = true)
                }
            }
        }
        message()
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            if (target == null) {
                Text(stringResource(R.string.nt_choose), color = K.muted, fontSize = 14.sp)
                return@Row
            }
            val name = if (target.isScratch) stringResource(R.string.nt_no_project) else target.name
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                SidebarText(name, K.fg, 15.sp, Modifier.weight(1f, fill = false), weight = FontWeight.SemiBold)
                if (threadCount > 0) PanelButton(shown == LaunchPanel.Threads, { onPanel(if (it) LaunchPanel.Threads else null) }) {
                    SidebarText(stringResource(R.string.nt_thread_count, threadCount), K.muted, 13.sp)
                }
            }
            if (hasOptions) PanelButton(modifier = Modifier.widthIn(max = 220.dp), open = shown == LaunchPanel.Options, onOpen = { onPanel(if (it) LaunchPanel.Options else null) }) {
                val typed = branch.text.toString().trim()
                if (mode != ThreadMode.SCRATCH) SidebarText(when {
                    mode == ThreadMode.LOCAL -> stringResource(R.string.nt_local)
                    typed.isNotEmpty() -> typed
                    else -> stringResource(R.string.nt_worktree)
                }, K.muted, 13.sp, if (mode == ThreadMode.WORKTREE && typed.isNotEmpty()) Modifier.weight(1f, fill = false) else Modifier)
                place?.let { machineTags.of(it.coreId) }?.let { MachineMark(it, Modifier.weight(1f, fill = false)) }
            }
        }
        AgentButtons(agents, launchAgent(place?.agent, agents.orEmpty()), assets, starting,
            enabled = !busy && ready && place?.available == true, tight = room != SheetRoom.Tall, onStart)
    }
}

@Composable
private fun PanelLabel(text: String) {
    Text(text, color = K.muted, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.semantics { heading() })
}

@Composable
private fun PanelButton(open: Boolean, onOpen: (Boolean) -> Unit, modifier: Modifier = Modifier, content: @Composable RowScope.() -> Unit) {
    val expanded = stringResource(if (open) R.string.sb_expanded else R.string.sb_collapsed)
    Row(modifier.heightIn(min = 48.dp).clip(KShape.control).background(if (open) K.selected else Color.Transparent)
        .keepClickable { onOpen(!open) }.semantics { stateDescription = expanded }.padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        content()
        Icon(Icons.Default.ExpandMore, null, tint = K.muted, modifier = Modifier.size(18.dp).rotate(if (open) 180f else 0f))
    }
}

/** The buttons keep their order, so that a finger finds them again; [preferred] only stands out. */
@Composable
private fun AgentButtons(
    agents: List<String>?, preferred: String?, assets: SidebarAssets, starting: String?, enabled: Boolean, tight: Boolean, onStart: (String) -> Unit,
) {
    if (agents == null) {
        Box(Modifier.fillMaxWidth().heightIn(min = 64.dp), contentAlignment = Alignment.CenterStart) {
            Text(stringResource(R.string.nt_finding_agents), color = K.muted, fontSize = 13.sp)
        }
        return
    }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val columns = (maxWidth / (72.dp * LocalDensity.current.fontScale.coerceAtLeast(1f))).toInt().coerceIn(1, agents.size.coerceAtLeast(1))
        val inView = remember { BringIntoViewRequester() }
        val hiddenRow = LocalSheetRoom.current != SheetRoom.Short && agents.indexOf(preferred) >= columns
        LaunchedEffect(preferred, hiddenRow, tight) {
            if (!hiddenRow) return@LaunchedEffect
            withFrameNanos {} // The keyboard changes the height in this frame.
            inView.bringIntoView()
        }
        Column(Modifier.heightIn(max = if (tight) 104.dp else 172.dp).verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (line in agents.chunked(columns)) Row(Modifier.height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (agent in line) AgentButton(agent, assets, preferred = agent == preferred, starting = agent == starting, enabled,
                    (if (agent == preferred) Modifier.bringIntoViewRequester(inView) else Modifier).weight(1f)) { onStart(agent) }
                if (agents.size > columns) repeat(columns - line.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    }
}

@Composable
private fun AgentButton(
    agent: String, assets: SidebarAssets, preferred: Boolean, starting: Boolean, enabled: Boolean, modifier: Modifier, onClick: () -> Unit,
) {
    val name = if (agent == "shell") stringResource(R.string.nt_shell) else assets.agentName(agent) ?: agent
    val label = stringResource(R.string.nt_start_with, name)
    val filled = preferred && enabled || starting
    val tint = if (filled) K.accentFg else if (enabled) K.fg else K.dim
    Column(
        modifier.fillMaxHeight().heightIn(min = 64.dp).pressScale(enabled).clip(KShape.control).background(if (filled) K.accent else K.raised)
            .keepClickable(enabled = enabled, onClick = onClick).semantics { contentDescription = label; selected = preferred }.padding(horizontal = 4.dp, vertical = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
    ) {
        val icon = assets.agentIcon(agent)
        if (icon == null) Icon(Icons.Default.Terminal, null, tint = tint, modifier = Modifier.size(22.dp))
        else AsyncImage("file:///android_asset/$icon", null, colorFilter = ColorFilter.tint(tint), modifier = Modifier.size(22.dp))
        Text(if (starting) stringResource(R.string.nt_starting) else name, color = tint, fontSize = 12.sp, lineHeight = 14.sp,
            fontWeight = FontWeight.Medium, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.clearAndSetSemantics {})
    }
}
