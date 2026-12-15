package io.github.isac322.keep.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetValue
import androidx.compose.material3.Text
import androidx.compose.material3.rememberBottomSheetState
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.Hub.ThreadMode
import io.github.isac322.keep.data.NewThreadFailure
import io.github.isac322.keep.data.Project
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewThreadSheet(
    app: KeepApp,
    onDismiss: () -> Unit,
    initialProject: Project? = null,
    onCreated: (connId: String, coreId: String, tabId: String) -> Unit,
) {
    val hub = app.hub
    val state by hub.state.collectAsState()
    val routes = remember(state.cores) { state.cores.filter { it.available } }
    var requestedCore by rememberSaveable(initialProject?.key) { mutableStateOf(initialProject?.coreId) }
    val route = routes.firstOrNull { it.coreId == requestedCore && it.connId == initialProject?.connId }
        ?: routes.firstOrNull { it.coreId == requestedCore }
        ?: routes.firstOrNull()
    val core = route?.coreId
    val connId = route?.connId
    val initial = initialProject?.takeIf { it.coreId == core }
    val projects = remember(state.projects, core, initial) {
        val registered = state.projects.filter { it.coreId == core && !it.isScratch }
        val binding = initial?.takeUnless { it.isScratch || registered.any { p -> p.key == it.key } }
        (if (binding == null) registered else registered + binding).sortedBy { it.name.lowercase() }
    }
    var projectKey by rememberSaveable(core, initial?.key) { mutableStateOf(initial?.takeUnless { it.isScratch }?.key) }
    val project = projects.firstOrNull { it.key == projectKey }
    var modeOverride by rememberSaveable(initialProject?.key) { mutableStateOf<ThreadMode?>(null) }
    val mode = modeOverride ?: if (initial?.isScratch == true) ThreadMode.Scratch else ThreadMode.Worktree
    var agents by remember(connId, core) { mutableStateOf(listOf("claude", "codex")) }
    var agent by remember(connId, core) { mutableStateOf("claude") }
    val branch = remember { TextFieldState() }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val failPrepare = stringResource(R.string.nt_fail_prepare)
    val failFolder = stringResource(R.string.nt_fail_folder)
    val failTerminal = stringResource(R.string.nt_fail_terminal)
    val scope = rememberCoroutineScope()

    LaunchedEffect(connId, core) {
        val id = connId ?: return@LaunchedEffect
        val list = hub.probeAgents(id, core).filter { it.second }.map { it.first }
        if (list.isNotEmpty()) {
            agents = list + "shell"
            if (agent !in agents) agent = list.first()
        }
    }

    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = K.popover, sheetState = rememberBottomSheetState(SheetValue.Hidden, setOf(SheetValue.Hidden, SheetValue.Expanded))) {
        Column(Modifier.padding(horizontal = 16.dp)) {
            Text(stringResource(R.string.nt_title), color = K.fg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(16.dp))
            if (routes.isEmpty()) {
                Text(stringResource(R.string.nt_no_machine), color = K.muted)
                Spacer(Modifier.height(32.dp))
                return@Column
            }
            if (routes.size > 1) {
                Label(stringResource(R.string.nt_machine))
                Segmented(routes.map { it.coreId to it.machineName }, core) { requestedCore = it }
                Spacer(Modifier.height(16.dp))
            }
            Label(stringResource(R.string.nt_project))
            Box(Modifier.fillMaxWidth().heightIn(max = 240.dp).background(K.input)) {
                LazyColumn {
                    items(projects, key = { it.key }) { p ->
                        val sel = p.key == projectKey
                        val projectLabel = stringResource(R.string.nt_project_name, p.name)
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 48.dp).background(if (sel) K.selected else Color.Transparent)
                                .clickable { projectKey = p.key }.padding(horizontal = 12.dp)
                                .semantics { contentDescription = projectLabel },
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(Modifier.size(8.dp).background(p.color?.let { Color(it) } ?: K.dim))
                            Spacer(Modifier.width(10.dp))
                            Column(Modifier.weight(1f)) {
                                Text(p.name, color = K.fg, fontSize = 14.sp, maxLines = 1)
                                Text(p.folder, color = K.dim, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                    if (projects.isEmpty()) item {
                        Text(stringResource(R.string.nt_no_projects), color = K.dim, modifier = Modifier.padding(12.dp))
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
            Label(stringResource(R.string.nt_where))
            Segmented(
                listOf(
                    ThreadMode.Worktree to stringResource(R.string.nt_worktree),
                    ThreadMode.Local to stringResource(R.string.nt_local),
                    ThreadMode.Scratch to stringResource(R.string.nt_scratch),
                ),
                mode,
            ) { modeOverride = it }
            if (mode == ThreadMode.Worktree) {
                Spacer(Modifier.height(12.dp))
                KField(branch, stringResource(R.string.nt_branch), placeholder = stringResource(R.string.nt_branch_automatic), mono = true)
            }
            Spacer(Modifier.height(16.dp))
            Label(stringResource(R.string.nt_agent))
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(1.dp)) {
                for (a in agents) {
                    val sel = a == agent
                    val label = if (a == "shell") stringResource(R.string.nt_shell) else a
                    val agentLabel = stringResource(R.string.nt_agent_name, label)
                    Box(
                        Modifier.heightIn(min = 48.dp).background(if (sel) K.selected else K.input).clickable { agent = a }
                            .padding(horizontal = 14.dp).semantics { contentDescription = agentLabel },
                        contentAlignment = Alignment.Center,
                    ) { Text(label, color = if (sel) K.fg else K.muted, fontSize = 14.sp, fontFamily = Mono) }
                }
            }
            error?.let {
                Spacer(Modifier.height(12.dp))
                Text(it, color = K.error, fontSize = 13.sp)
            }
            Spacer(Modifier.height(20.dp))
            val ready = !busy && connId != null && core != null && (mode == ThreadMode.Scratch || project != null)
            KButton(stringResource(if (busy) R.string.nt_starting else R.string.nt_start), {
                val id = connId ?: return@KButton
                val target = core ?: return@KButton
                busy = true
                error = null
                scope.launch {
                    runCatching {
                        val binding = if (mode == ThreadMode.Scratch) null else project
                        hub.newThread(id, binding, mode, agent, branch.text.toString(), coreId = target)
                    }.onSuccess { tab -> onCreated(id, target, tab) }
                        .onFailure {
                            error = when ((it as? NewThreadFailure)?.step) {
                                NewThreadFailure.Step.Prepare -> failPrepare
                                NewThreadFailure.Step.Folder -> failFolder
                                NewThreadFailure.Step.Terminal -> failTerminal
                                null -> it.message ?: it.toString()
                            }
                        }
                    busy = false
                }
            }, tone = Tone.Primary, enabled = ready, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp))
            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
private fun Label(text: String) {
    Text(text, color = K.muted, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
}
