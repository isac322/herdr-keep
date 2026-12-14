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
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.Hub.ThreadMode
import io.github.isac322.keep.data.Project
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewThreadSheet(app: KeepApp, onDismiss: () -> Unit, onCreated: (connId: String, coreId: String, tabId: String) -> Unit) {
    val hub = app.hub
    val state by hub.state.collectAsState()
    val machines = state.machines.filter { (it.snap.status as? ConnStatus.Online)?.info?.keepdAvailable == true }
    var connId by remember { mutableStateOf(machines.firstOrNull()?.entry?.id) }
    val view = machines.firstOrNull { it.entry.id == connId }
    val core = view?.snap?.localCoreId
    val projects = state.projects.filter { it.coreId == core }.sortedBy { it.name.lowercase() }
    var project by remember(connId) { mutableStateOf<Project?>(null) }
    var mode by remember { mutableStateOf(ThreadMode.Worktree) }
    var agents by remember(connId) { mutableStateOf(listOf("claude", "codex")) }
    var agent by remember(connId) { mutableStateOf("claude") }
    val branch = remember { TextFieldState() }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(connId) {
        val id = connId ?: return@LaunchedEffect
        val list = hub.probeAgents(id).filter { it.second }.map { it.first }
        if (list.isNotEmpty()) {
            agents = list + "shell"
            if (agent !in agents) agent = list.first()
        }
    }

    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = K.popover, sheetState = rememberBottomSheetState(SheetValue.Hidden, setOf(SheetValue.Hidden, SheetValue.Expanded))) {
        Column(Modifier.padding(horizontal = 16.dp)) {
            Text("New thread", color = K.fg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(16.dp))
            if (machines.isEmpty()) {
                Text("No machine with Keep is online.", color = K.muted)
                Spacer(Modifier.height(32.dp))
                return@Column
            }
            if (machines.size > 1) {
                Label("Machine")
                Segmented(machines.map { it.entry.id to it.entry.label }, connId) { connId = it }
                Spacer(Modifier.height(16.dp))
            }
            Label("Project")
            Box(Modifier.fillMaxWidth().heightIn(max = 240.dp).background(K.input)) {
                LazyColumn {
                    items(projects, key = { it.key }) { p ->
                        val sel = p == project
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 44.dp).background(if (sel) K.selected else Color.Transparent)
                                .clickable { project = p }.padding(horizontal = 12.dp)
                                .semantics { contentDescription = "Project ${p.name}" },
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
                    if (projects.isEmpty()) item { Text("No projects yet. Use scratch.", color = K.dim, modifier = Modifier.padding(12.dp)) }
                }
            }
            Spacer(Modifier.height(16.dp))
            Label("Where")
            Segmented(
                listOf(ThreadMode.Worktree to "New worktree", ThreadMode.Local to "In the repo", ThreadMode.Scratch to "Scratch"),
                mode,
            ) { mode = it }
            if (mode == ThreadMode.Worktree) {
                Spacer(Modifier.height(12.dp))
                KField(branch, "Branch", placeholder = "Automatic (keep/…)", mono = true)
            }
            Spacer(Modifier.height(16.dp))
            Label("Agent")
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(1.dp)) {
                for (a in agents) {
                    val sel = a == agent
                    Box(
                        Modifier.heightIn(min = 44.dp).background(if (sel) K.selected else K.input).clickable { agent = a }
                            .padding(horizontal = 14.dp).semantics { contentDescription = "Agent $a" },
                        contentAlignment = Alignment.Center,
                    ) { Text(a, color = if (sel) K.fg else K.muted, fontSize = 14.sp, fontFamily = Mono) }
                }
            }
            error?.let {
                Spacer(Modifier.height(12.dp))
                Text(it, color = K.error, fontSize = 13.sp)
            }
            Spacer(Modifier.height(20.dp))
            val ready = !busy && connId != null && (mode == ThreadMode.Scratch || project != null)
            KButton(if (busy) "Starting…" else "Start", {
                val id = connId ?: return@KButton
                busy = true
                error = null
                scope.launch {
                    runCatching { hub.newThread(id, project, mode, agent, branch.text.toString()) }
                        .onSuccess { tab -> onCreated(id, core ?: "", tab) }
                        .onFailure { error = it.message ?: it.toString() }
                    busy = false
                }
            }, tone = Tone.Primary, enabled = ready, modifier = Modifier.fillMaxWidth())
            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
private fun Label(text: String) {
    Text(text, color = K.muted, fontSize = 12.sp, modifier = Modifier.padding(bottom = 6.dp))
}
