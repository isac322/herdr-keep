package io.github.isac322.keep.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.ExpandLess
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.Project
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Shelf
import kotlinx.coroutines.delay

data class Group(val id: String, val title: String, val items: List<Session>, val collapsible: Boolean)

fun groupSessions(all: List<Session>, query: String): List<Group> {
    val q = query.trim().lowercase()
    val visible = all.filter { s ->
        s.shelf != Shelf.Archived && (
            q.isEmpty() || s.title.lowercase().contains(q) || (s.branch ?: "").lowercase().contains(q) ||
                (s.cwd ?: "").lowercase().contains(q) || (s.agent ?: "").lowercase().contains(q)
            )
    }
    val live = visible.filter { it.shelf == Shelf.Active || it.shelf == Shelf.Pinned }
    val needs = live.filter { it.needsYou }
        .sortedWith(compareByDescending<Session> { it.attention.rank }.thenByDescending { it.lastActivityAt })
    val rest = live - needs.toSet()
    val pinned = rest.filter { it.shelf == Shelf.Pinned }.sortedByDescending { it.pinnedAt ?: it.updatedAt }
    val working = rest.filter { it.shelf == Shelf.Active && (it.working || it.childrenWorking > 0) }
        .sortedByDescending { it.lastActivityAt }
    val active = rest.filter { it.shelf == Shelf.Active && it !in working }
        .sortedWith(compareByDescending<Session> { it.unread }.thenByDescending { it.lastActivityAt })
    val snoozed = visible.filter { it.shelf == Shelf.Snoozed }.sortedBy { it.snoozedUntil ?: Long.MAX_VALUE }
    val settled = visible.filter { it.shelf == Shelf.Settled }.sortedByDescending { it.updatedAt }
    return listOf(
        Group("needs", "Needs you", needs, false),
        Group("pinned", "Pinned", pinned, false),
        Group("working", "Working", working, false),
        Group("active", "Active", active, false),
        Group("snoozed", "Snoozed", snoozed, true),
        Group("settled", "Settled", settled, true),
    ).filter { it.items.isNotEmpty() }
}

@Composable
fun InboxScreen(
    state: HubState,
    projectOf: (Session) -> Project?,
    selected: String?,
    onOpen: (Session) -> Unit,
    onNewThread: () -> Unit,
    onMachines: () -> Unit,
    onSettings: () -> Unit,
) {
    val queryState = rememberTextFieldState()
    val query = queryState.text.toString()
    var searching by rememberSaveable { mutableStateOf(false) }
    var expanded by rememberSaveable { mutableStateOf(setOf<String>()) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(30_000)
            now = System.currentTimeMillis()
        }
    }
    val groups = remember(state.sessions, query) { groupSessions(state.sessions, query) }
    val multiMachine = state.machines.size > 1 || state.sessions.any { it.peerAlias != null }

    Column(Modifier.fillMaxSize().background(K.chrome)) {
        Row(
            Modifier.fillMaxWidth().height(52.dp).padding(start = 16.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (searching) {
                KIcon(Icons.AutoMirrored.Filled.ArrowBack, "Close search", {
                    searching = false
                    queryState.clearText()
                })
                BasicTextField(
                    state = queryState,
                    lineLimits = TextFieldLineLimits.SingleLine,
                    textStyle = TextStyle(color = K.fg, fontSize = 15.sp),
                    cursorBrush = SolidColor(K.ring),
                    modifier = Modifier.weight(1f).semantics { contentDescription = "Search threads" },
                    decorator = { inner ->
                        Box {
                            if (query.isEmpty()) Text("Search threads", color = K.dim, fontSize = 15.sp)
                            inner()
                        }
                    },
                )
                if (query.isNotEmpty()) KIcon(Icons.Default.Close, "Clear", { queryState.clearText() })
            } else {
                Text("Keep", fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = K.fg)
                Spacer(Modifier.width(12.dp))
                MachineDots(state)
                Spacer(Modifier.weight(1f))
                KIcon(Icons.Default.Search, "Search", { searching = true })
                KIcon(Icons.Default.Add, "New thread", onNewThread, tint = K.fg)
                KIcon(Icons.Default.Settings, "Settings", onSettings)
            }
        }
        Divider()
        val offline = state.machines.filter { it.snap.status !is ConnStatus.Online }
        if (offline.isNotEmpty()) {
            Row(
                Modifier.fillMaxWidth().background(K.popover).clickable(onClick = onMachines)
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Default.Computer, null, tint = K.blocked, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(8.dp))
                val first = offline.first()
                val msg = when (val st = first.snap.status) {
                    is ConnStatus.Connecting -> "Connecting to ${first.entry.label}…"
                    is ConnStatus.NeedsHostKey -> "${first.entry.label}: confirm host key"
                    is ConnStatus.HostKeyChanged -> "${first.entry.label}: host key changed"
                    is ConnStatus.Failed -> "${first.entry.label}: ${st.message}"
                    else -> "${first.entry.label} offline"
                }
                Text(msg, color = K.fg, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            }
            Divider()
        }
        if (groups.isEmpty()) {
            Empty(state, query, onNewThread, onMachines)
            return@Column
        }
        LazyColumn(Modifier.fillMaxSize()) {
            for (g in groups) {
                val open = !g.collapsible || g.id in expanded || query.isNotEmpty()
                item(key = "h-${g.id}") {
                    Box(
                        if (g.collapsible) {
                            Modifier.clickable { expanded = if (g.id in expanded) expanded - g.id else expanded + g.id }
                        } else Modifier,
                    ) {
                        SectionHeader(g.title, g.items.size) {
                            if (g.collapsible) {
                                Icon(
                                    if (open) Icons.Default.ExpandLess else Icons.Default.ExpandMore,
                                    null,
                                    tint = K.dim,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                    }
                }
                if (open) {
                    items(g.items, key = { "${g.id}-${it.key}" }) { s ->
                        SessionRow(s, projectOf(s), s.key == selected, now, showMachine = multiMachine) { onOpen(s) }
                    }
                }
            }
            item { Spacer(Modifier.height(24.dp)) }
        }
    }
}

@Composable
private fun MachineDots(state: HubState) {
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        for (m in state.machines) {
            val c = when (m.snap.status) {
                is ConnStatus.Online -> K.done
                is ConnStatus.Connecting -> K.working
                is ConnStatus.Idle -> K.idle
                else -> K.blocked
            }
            StatusDot(c, pulse = m.snap.status is ConnStatus.Connecting, size = 6.dp)
        }
    }
}

@Composable
private fun Empty(state: HubState, query: String, onNewThread: () -> Unit, onMachines: () -> Unit) {
    Column(
        Modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        val online = state.machines.any { it.snap.status is ConnStatus.Online }
        when {
            query.isNotEmpty() -> Text("No thread matches \"$query\"", color = K.muted)
            !online -> {
                Text("No machine online", color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(8.dp))
                Text("Threads appear once a machine connects.", color = K.muted, fontSize = 14.sp)
                Spacer(Modifier.height(16.dp))
                KButton("Machines", onMachines)
            }
            else -> {
                Text("No threads yet", color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.height(8.dp))
                Text("Start an agent in one of your projects.", color = K.muted, fontSize = 14.sp)
                Spacer(Modifier.height(16.dp))
                KButton("New thread", onNewThread, tone = Tone.Primary, icon = Icons.Default.Add)
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun SessionRow(s: Session, project: Project?, selected: Boolean, now: Long, showMachine: Boolean, onClick: () -> Unit) {
    val status = statusColor(s)
    Row(
        Modifier
            .fillMaxWidth()
            .background(if (selected) K.selected else Color.Transparent)
            .combinedClickable(onClick = onClick)
            .semantics { contentDescription = "Thread ${s.title}" },
    ) {
        Box(
            Modifier.width(3.dp).height(64.dp)
                .background(if (s.needsYou) status else Color.Transparent),
        )
        Column(Modifier.weight(1f).padding(start = 13.dp, end = 12.dp, top = 10.dp, bottom = 10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StatusDot(status, pulse = s.working)
                Spacer(Modifier.width(10.dp))
                Text(
                    s.title,
                    color = K.fg,
                    fontSize = 15.sp,
                    fontWeight = if (s.unread || s.needsYou) FontWeight.SemiBold else FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                if (s.shelf == Shelf.Pinned) {
                    Icon(Icons.Default.PushPin, "Pinned", tint = K.dim, modifier = Modifier.size(14.dp))
                    Spacer(Modifier.width(6.dp))
                }
                Text(ago(s.lastActivityAt, now), color = K.dim, fontSize = 12.sp)
                if (s.unread) {
                    Spacer(Modifier.width(6.dp))
                    StatusDot(K.accentText, size = 7.dp)
                }
            }
            Spacer(Modifier.height(4.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Spacer(Modifier.width(18.dp))
                if (project != null) {
                    Box(Modifier.size(7.dp).background(project.color?.let { Color(it) } ?: K.dim))
                    Spacer(Modifier.width(6.dp))
                }
                val meta = listOfNotNull(
                    project?.name ?: "No project",
                    s.branch?.takeIf { it.isNotBlank() && !it.startsWith("keep/") },
                    s.agent,
                    s.machineName.takeIf { showMachine },
                ).joinToString(" · ")
                Text(
                    if (s.needsYou || s.unloaded) "${statusLabel(s)} · $meta" else meta,
                    color = if (s.needsYou) status else K.muted,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (s.children.isNotEmpty()) {
                    Spacer(Modifier.width(6.dp))
                    Pill(
                        "+${s.children.size}",
                        color = if (s.childrenAttention > 0) K.blocked else if (s.childrenWorking > 0) K.working else K.muted,
                    )
                }
            }
        }
    }
    Box(Modifier.fillMaxWidth().padding(start = 16.dp).height(1.dp).background(K.border.copy(alpha = 0.5f)))
}

