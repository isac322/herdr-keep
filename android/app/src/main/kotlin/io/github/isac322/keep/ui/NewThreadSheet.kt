package io.github.isac322.keep.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.Text
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.NewThread
import io.github.isac322.keep.core.Project
import io.github.isac322.keep.core.ThreadMode
import io.github.isac322.keep.core.ThreadStep
import io.github.isac322.keep.core.sameFolder
import io.github.isac322.keep.data.HubMachineUnavailable
import io.github.isac322.keep.ui.sidebar.SidebarAssets
import io.github.isac322.keep.ui.sidebar.rememberSidebarAssets
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun NewThreadSheet(
    app: KeepApp,
    onDismiss: () -> Unit,
    initialProject: Project? = null,
    onMachines: (() -> Unit)? = null,
    onCreated: (connId: String, coreId: String, tabId: String) -> Unit,
) {
    val hub = app.hub
    val state by hub.state.collectAsState()
    val routes = remember(state.cores) { state.cores.filter { it.available }.distinctBy { it.coreId } }
    var requestedCore by rememberSaveable(initialProject?.key) { mutableStateOf(initialProject?.coreId) }
    // The machine that was shown first stays the target. If it goes offline, only the user picks another one.
    val core = requestedCore ?: routes.firstOrNull()?.coreId
    LaunchedEffect(core) { requestedCore = core }
    val route = state.cores.firstOrNull { it.available && it.coreId == core && it.connId == initialProject?.connId }
        ?: routes.firstOrNull { it.coreId == core }
    val machineName = route?.machineName ?: state.cores.firstOrNull { it.coreId == core }?.machineName
        ?: stringResource(R.string.nt_machine)
    val initial = initialProject?.takeIf { it.coreId == core }
    val projects = remember(state.projects, core, initial) {
        val registered = state.projects.filter { it.coreId == core && !it.isScratch && it.folder.isNotBlank() }
        val binding = initial?.takeUnless { it.isScratch || it.folder.isBlank() || registered.any { p -> p.key == it.key } }
        (if (binding == null) registered else registered + binding).sortedBy { it.name.lowercase() }
    }
    var projectKey by rememberSaveable(core, initial?.key) { mutableStateOf(initial?.takeUnless { it.isScratch }?.key) }
    val project = projects.firstOrNull { it.key == projectKey }
    val shortPaths = remember(projects) {
        projects.groupBy { it.name }.values.filter { it.size > 1 }
            .flatMap { same -> same.map { p -> p.key to distinctPath(p.folder, same.filter { it !== p }.map(Project::folder)) } }.toMap()
    }
    var modeOverride by rememberSaveable(initialProject?.key) { mutableStateOf<ThreadMode?>(null) }
    val mode = modeOverride ?: if (initial?.isScratch == true) ThreadMode.SCRATCH else ThreadMode.WORKTREE
    var adding by rememberSaveable { mutableStateOf(false) }
    var addedCore by rememberSaveable { mutableStateOf<String?>(null) }
    var addedFolder by rememberSaveable { mutableStateOf<String?>(null) }
    var refreshProject by remember(addedCore, addedFolder) { mutableStateOf(0) }
    var projectUpdateDelayed by remember(addedCore, addedFolder) { mutableStateOf(false) }
    val addedProject = if (addedCore == core && addedFolder != null) {
        projects.firstOrNull { sameFolder(it.folder, addedFolder.orEmpty()) }
    } else null
    LaunchedEffect(addedProject) {
        if (addedProject != null) {
            projectKey = addedProject.key
            addedCore = null
            addedFolder = null
        }
    }
    LaunchedEffect(route, addedFolder, refreshProject) {
        if (route == null || addedCore != route.coreId || addedFolder == null) return@LaunchedEffect
        projectUpdateDelayed = false
        if (refreshProject > 0) hub.conn(route.connId)?.machine?.refresh()
        delay(4_000)
        projectUpdateDelayed = true
    }
    var agents by remember(core) { mutableStateOf(listOf("shell")) }
    var chosenAgent by rememberSaveable(core) { mutableStateOf<String?>(null) }
    val agent = chosenAgent?.takeIf { it in agents } ?: "claude".takeIf { it in agents } ?: agents.first()
    val branch = rememberTextFieldState()
    var busy by remember { mutableStateOf(false) }
    var error by remember(core, projectKey, mode, agent) { mutableStateOf<Int?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(route) {
        val target = route ?: return@LaunchedEffect
        try {
            agents = hub.probeAgents(target.connId, target.coreId)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            // The machine went offline; the sheet follows its route.
        }
    }

    if (adding) {
        AddProjectSheet(hub, routes, onDismiss = { adding = false }, initialCore = core,
            onAdded = { addedTo, folder ->
                addedCore = addedTo
                addedFolder = folder
                requestedCore = addedTo
                if (mode == ThreadMode.SCRATCH) modeOverride = ThreadMode.WORKTREE
                adding = false
            })
        return
    }

    val start: @Composable () -> Unit = {
        val focus = LocalFocusManager.current
        val keyboard = LocalSoftwareKeyboardController.current
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            error?.let { FlowError(stringResource(it)) }
            val ready = !busy && route != null && (mode == ThreadMode.SCRATCH || project != null)
            if (!busy && route == null) FlowError(stringResource(R.string.sheet_machine_offline, machineName))
            // While an added project is on its way, the project section says so.
            else if (!ready && !busy && (addedCore != core || addedFolder == null)) {
                Text(stringResource(if (projects.isEmpty()) R.string.flow_thread_no_projects else R.string.flow_thread_choose_project),
                    color = K.muted, fontSize = 13.sp)
            }
            SheetPrimaryButton(stringResource(if (busy) R.string.nt_starting else R.string.nt_start), enabled = ready) {
                val target = route
                if (busy || target == null) return@SheetPrimaryButton
                focus.clearFocus()
                keyboard?.hide()
                val requestedBranch = branch.text.toString()
                busy = true
                error = null
                scope.launch {
                    try {
                        val tab = hub.newThread(
                            target.connId,
                            NewThread(target.coreId, mode, project?.folder.orEmpty(), project?.name, agent, requestedBranch),
                        )
                        onCreated(target.connId, target.coreId, tab)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (failure: Exception) {
                        error = when (failure) {
                            is HubMachineUnavailable -> R.string.flow_thread_offline
                            is CoreException.NewThread -> when (failure.step) {
                                ThreadStep.REACH -> R.string.flow_thread_offline
                                ThreadStep.PREPARE -> R.string.flow_thread_prepare
                                ThreadStep.FOLDER -> R.string.flow_thread_folder
                                ThreadStep.TERMINAL -> R.string.flow_thread_terminal
                            }
                            is CoreException.Rpc -> if (failure.kind == "spawn_failed") R.string.flow_thread_spawn
                                else R.string.flow_thread_error
                            else -> R.string.flow_thread_error
                        }
                    } finally {
                        busy = false
                    }
                }
            }
        }
    }
    ThreadSheet(onDismiss, stringResource(R.string.nt_title), dismissible = !busy,
        form = true, footer = start.takeIf { routes.isNotEmpty() }) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            if (routes.isEmpty()) {
                Text(stringResource(R.string.nt_no_machine), color = K.fg, fontSize = 15.sp)
                if (onMachines != null) KButton(stringResource(R.string.mc_title), onMachines,
                    modifier = Modifier.fillMaxWidth().padding(top = 12.dp), tone = Tone.Primary)
                return@Column
            }
            // The machine decides which projects and agents there are.
            if (routes.size > 1 || route == null) {
                Label(stringResource(R.string.nt_machine))
                Segmented(routes.map { it.coreId to it.machineName }, core, enabled = !busy) { requestedCore = it }
                Spacer(Modifier.height(16.dp))
            } else if (state.machines.size > 1 || state.cores.size > 1) {
                Label(stringResource(R.string.nt_machine))
                Text(machineName, color = K.fg, fontSize = 15.sp)
                Spacer(Modifier.height(16.dp))
            }
            if (mode != ThreadMode.SCRATCH) {
                Label(stringResource(R.string.nt_project))
                if (projects.isNotEmpty()) {
                    val projectList = rememberLazyListState()
                    LaunchedEffect(project?.key) {
                        val index = projects.indexOfFirst { it.key == projectKey }
                        if (index >= 0 && projectList.layoutInfo.visibleItemsInfo.none { it.index == index }) {
                            projectList.scrollToItem(index)
                        }
                    }
                    LazyColumn(Modifier.fillMaxWidth().heightIn(max = 232.dp).selectableGroup(),
                        state = projectList, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        items(projects, key = { it.key }) { p ->
                            val selected = p.key == projectKey
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 52.dp).choice(selected)
                                    .selectable(selected, enabled = !busy, role = Role.RadioButton) {
                                        addedCore = null
                                        addedFolder = null
                                        projectKey = p.key
                                    }.padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(p.name, color = K.fg, fontSize = 15.sp,
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal)
                                    val short = shortPaths[p.key]
                                    val whole = selected || short != null
                                    Text(if (selected) p.folder else short ?: p.folder, color = K.muted, fontSize = 12.sp, fontFamily = Mono,
                                        maxLines = if (whole) Int.MAX_VALUE else 1,
                                        overflow = if (whole) TextOverflow.Clip else TextOverflow.StartEllipsis)
                                }
                                if (selected) Icon(Icons.Default.Check, null, tint = K.ring, modifier = Modifier.size(20.dp))
                            }
                        }
                    }
                }
                if (addedCore == core && addedFolder != null) {
                    if (projectUpdateDelayed) {
                        FlowError(stringResource(R.string.flow_project_update_delayed))
                        KButton(stringResource(R.string.sb_retry), { refreshProject++ }, enabled = !busy)
                    } else {
                        Text(stringResource(R.string.flow_project_added_pending), color = K.muted, fontSize = 13.sp)
                    }
                }
                KButton(stringResource(R.string.sb_add_project), { adding = true },
                    modifier = Modifier.padding(top = 4.dp), tone = Tone.Quiet, enabled = !busy, icon = Icons.Default.Add)
                Spacer(Modifier.height(12.dp))
            }
            Label(stringResource(R.string.nt_agent))
            val assets = rememberSidebarAssets()
            BoxWithConstraints(Modifier.fillMaxWidth().selectableGroup()) {
                val columns = (maxWidth / 148.dp).toInt().coerceIn(1, 4)
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (line in agents.chunked(columns)) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        for (a in line) AgentChoice(a, assets, selected = a == agent, enabled = !busy, Modifier.weight(1f)) { chosenAgent = a }
                        repeat(columns - line.size) { Spacer(Modifier.weight(1f)) }
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
            Label(stringResource(R.string.nt_where))
            Segmented(
                listOf(
                    ThreadMode.WORKTREE to stringResource(R.string.nt_worktree),
                    ThreadMode.LOCAL to stringResource(R.string.nt_local),
                    ThreadMode.SCRATCH to stringResource(R.string.nt_scratch),
                ),
                mode, enabled = !busy,
            ) { modeOverride = it }
            if (mode == ThreadMode.SCRATCH) {
                Text(stringResource(R.string.flow_thread_scratch_hint), color = K.muted, fontSize = 13.sp,
                    modifier = Modifier.padding(top = 8.dp))
            } else if (mode == ThreadMode.WORKTREE) {
                Spacer(Modifier.height(12.dp))
                KField(branch, stringResource(R.string.nt_branch), placeholder = stringResource(R.string.nt_branch_automatic), mono = true)
            }
            Spacer(Modifier.height(8.dp))
        }
    }
}

/** [folder] cut down to its last part and the parts that tell it from each of [others]: `…/client-a/…/repo`. */
internal fun distinctPath(folder: String, others: List<String>): String {
    val parts = folder.split('/', '\\').filter { it.isNotEmpty() }
    if (parts.isEmpty()) return folder
    val shown = sortedSetOf(parts.lastIndex)
    for (other in others) {
        val reversed = other.split('/', '\\').filter { it.isNotEmpty() }.asReversed()
        val same = parts.asReversed().zip(reversed).takeWhile { (a, b) -> a == b }.size
        shown += (parts.lastIndex - same).coerceAtLeast(0)
    }
    val separator = if ('/' in folder) "/" else "\\"
    return buildString {
        var next = 0
        for (index in shown) {
            if (index > next) append(if (next == 0) "…" else "$separator…")
            if (index > 0 || folder.startsWith(separator)) append(separator)
            append(parts[index])
            next = index + 1
        }
    }
}

/** The look of one option in a group where exactly one is selected. */
private fun Modifier.choice(selected: Boolean): Modifier = clip(KShape.control)
    .background(if (selected) K.selected else Color.Transparent)
    .border(1.dp, if (selected) K.ring else K.border, KShape.control)

@Composable
private fun AgentChoice(agent: String, assets: SidebarAssets, selected: Boolean, enabled: Boolean, modifier: Modifier, onSelect: () -> Unit) {
    val icon = assets.agentIcon(agent)
    val tint = if (selected) K.fg else K.muted
    Row(modifier.heightIn(min = 48.dp).choice(selected)
        .selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = onSelect)
        .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (icon == null) Icon(Icons.Default.Terminal, null, tint = tint, modifier = Modifier.size(20.dp))
        else AsyncImage("file:///android_asset/$icon", null, colorFilter = ColorFilter.tint(tint), modifier = Modifier.size(20.dp))
        Text(if (agent == "shell") stringResource(R.string.nt_shell) else assets.agentName(agent) ?: agent,
            color = tint, fontSize = 14.sp, lineHeight = 18.sp, fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun Label(text: String) {
    Text(text, color = K.muted, fontSize = 13.sp, fontWeight = FontWeight.SemiBold,
        modifier = Modifier.padding(bottom = 8.dp).semantics { heading() })
}
