package io.github.isac322.keep.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.NewThread
import io.github.isac322.keep.core.Project
import io.github.isac322.keep.core.ThreadMode
import io.github.isac322.keep.core.ThreadStep
import io.github.isac322.keep.core.sameFolder
import io.github.isac322.keep.data.HubMachineUnavailable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalLayoutApi::class)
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
    val route = state.cores.firstOrNull { it.available && it.coreId == requestedCore && it.connId == initialProject?.connId }
        ?: routes.firstOrNull { it.coreId == requestedCore }
        ?: routes.firstOrNull()
    val core = route?.coreId
    val initial = initialProject?.takeIf { it.coreId == core }
    val projects = remember(state.projects, core, initial) {
        val registered = state.projects.filter { it.coreId == core && !it.isScratch && it.folder.isNotBlank() }
        val binding = initial?.takeUnless { it.isScratch || it.folder.isBlank() || registered.any { p -> p.key == it.key } }
        (if (binding == null) registered else registered + binding).sortedBy { it.name.lowercase() }
    }
    var projectKey by rememberSaveable(core, initial?.key) { mutableStateOf(initial?.takeUnless { it.isScratch }?.key) }
    val project = projects.firstOrNull { it.key == projectKey }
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
    var agents by remember(route) { mutableStateOf(listOf("shell")) }
    var chosenAgent by rememberSaveable(route?.connId, core) { mutableStateOf<String?>(null) }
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
            if (route != null) {
                val ready = !busy && (mode == ThreadMode.SCRATCH || project != null)
                KButton(stringResource(if (busy) R.string.nt_starting else R.string.nt_start), {
                    if (busy) return@KButton
                    focus.clearFocus()
                    keyboard?.hide()
                    val requestedBranch = branch.text.toString()
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            val tab = hub.newThread(
                                route.connId,
                                NewThread(route.coreId, mode, project?.folder.orEmpty(), project?.name, agent, requestedBranch),
                            )
                            onCreated(route.connId, route.coreId, tab)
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
                }, tone = Tone.Primary, enabled = ready, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp))
            }
        }
    }
    ThreadSheet(onDismiss, stringResource(R.string.nt_title), dismissible = !busy,
        form = true, footer = start.takeIf { route != null }) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            if (route == null) {
                Text(stringResource(R.string.nt_no_machine), color = K.fg, fontSize = 15.sp)
                if (onMachines != null) KButton(stringResource(R.string.mc_title), onMachines,
                    modifier = Modifier.padding(top = 8.dp).heightIn(min = 48.dp), tone = Tone.Primary)
                return@Column
            }
            Label(stringResource(R.string.nt_machine))
            if (routes.size > 1) {
                Segmented(routes.map { it.coreId to it.machineName }, route.coreId, enabled = !busy) { requestedCore = it }
            } else {
                Text(route.machineName, color = K.fg, fontSize = 15.sp)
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
            Spacer(Modifier.height(16.dp))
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
                    LazyColumn(Modifier.fillMaxWidth().heightIn(max = 224.dp).selectableGroup(),
                        state = projectList, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        items(projects, key = { it.key }) { p ->
                            val selected = p.key == projectKey
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 48.dp).background(if (selected) K.selected else K.input)
                                    .border(1.dp, if (selected) K.ring else K.border)
                                    .selectable(selected, enabled = !busy, role = Role.RadioButton) {
                                        addedCore = null
                                        addedFolder = null
                                        projectKey = p.key
                                    }.padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(p.name, color = K.fg, fontSize = 14.sp,
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal)
                                    Text(p.folder, color = K.muted, fontSize = 12.sp, fontFamily = Mono)
                                }
                                if (selected) Icon(Icons.Default.Check, null, tint = K.ring, modifier = Modifier.size(20.dp))
                            }
                        }
                    }
                }
                if (addedCore == core && addedFolder != null) {
                    if (projectUpdateDelayed) {
                        FlowError(stringResource(R.string.flow_project_update_delayed))
                        KButton(stringResource(R.string.sb_retry), { refreshProject++ },
                            modifier = Modifier.heightIn(min = 48.dp), enabled = !busy)
                    } else {
                        Text(stringResource(R.string.flow_project_added_pending), color = K.muted, fontSize = 13.sp)
                    }
                } else if (project == null) {
                    Text(stringResource(if (projects.isEmpty()) R.string.flow_thread_no_projects else R.string.flow_thread_choose_project),
                        color = K.muted, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp))
                }
                KButton(stringResource(R.string.sb_add_project), { adding = true },
                    modifier = Modifier.padding(top = 4.dp).heightIn(min = 48.dp), enabled = !busy, icon = Icons.Default.Add)
                if (mode == ThreadMode.WORKTREE) {
                    Spacer(Modifier.height(12.dp))
                    KField(branch, stringResource(R.string.nt_branch), placeholder = stringResource(R.string.nt_branch_automatic), mono = true)
                }
                Spacer(Modifier.height(16.dp))
            } else {
                Text(stringResource(R.string.flow_thread_scratch_hint), color = K.muted, fontSize = 13.sp)
                Spacer(Modifier.height(12.dp))
            }
            Label(stringResource(R.string.nt_agent))
            FlowRow(Modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                for (a in agents) {
                    val selected = a == agent
                    val label = if (a == "shell") stringResource(R.string.nt_shell) else a
                    Text(label, color = if (selected) K.fg else K.muted, fontSize = 14.sp,
                        fontFamily = if (a == "shell") null else Mono,
                        modifier = Modifier.heightIn(min = 48.dp).background(if (selected) K.selected else Color.Transparent)
                            .border(1.dp, if (selected) K.ring else K.border)
                            .selectable(selected, enabled = !busy, role = Role.RadioButton) { chosenAgent = a }
                            .padding(horizontal = 14.dp, vertical = 14.dp))
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
private fun Label(text: String) {
    Text(text, color = K.fg, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.padding(bottom = 6.dp))
}
