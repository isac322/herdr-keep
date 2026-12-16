package io.github.isac322.keep.ui

import android.content.Context
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.filled.Settings as SettingsIcon
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.*
import io.github.isac322.keep.ui.sidebar.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun InboxScreen(
    app: KeepApp, state: HubState, data: ThreadListData, assets: SidebarAssets, settings: Settings,
    selected: String?, docked: Boolean, ime: Boolean, requestSearch: Boolean, onClose: () -> Unit,
    onOpen: (Session) -> Unit, onActions: (Session) -> Unit, onNewThread: (Project?) -> Unit,
    onMachines: () -> Unit, onSettings: () -> Unit, onArchived: () -> Unit, onPin: (() -> Unit)?,
) {
    val context = LocalContext.current
    val wording = rememberSidebarWording()
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val requester = remember { FocusRequester() }
    val query = rememberTextFieldState()
    val queryText = query.text.toString().trim()
    var searching by rememberSaveable { mutableStateOf(requestSearch) }
    var actions by remember { mutableStateOf(false) }
    var showArchived by rememberSaveable { mutableStateOf(false) }
    var projectHomeKey by rememberSaveable { mutableStateOf<String?>(null) }
    var projectMenuKey by remember { mutableStateOf<String?>(null) }
    var choosingBinding by rememberSaveable { mutableStateOf(false) }
    var addingProject by rememberSaveable { mutableStateOf(false) }
    var renameProject by remember { mutableStateOf<Project?>(null) }
    var result by remember { mutableStateOf<SidebarResult?>(null) }
    val usableCores = remember(state.cores) { state.cores.filter { it.available } }
    val activeCores = remember(usableCores) { usableCores.mapTo(hashSetOf()) { it.coreId } }
    val projects = data.catalog.projects
    val filterKey = settings.projectFilter?.let { data.catalog.aliases[it] ?: it }
    val filter = projects.firstOrNull { it.key == filterKey }
    val byProject = settings.boringSidebarEnabled
    fun matches(text: String?) = text?.contains(queryText, ignoreCase = true) == true
    val rows = remember(data.active, filter, queryText) {
        data.active.filter { r -> (filter == null || r.project?.key == filter.key) &&
            (queryText.isEmpty() || matches(r.title) || matches(r.projectName) || matches(r.session.branch) ||
                matches(r.agentName) || matches(r.session.agent) || matches(r.session.machineName)) }
    }
    val rowsByProject = remember(rows, byProject) { if (byProject) rows.groupBy { it.project?.key } else emptyMap() }
    val archived = remember(data.archived, filter, queryText) {
        data.archived.filter { r -> (filter == null || r.project?.key == filter.key) &&
            (queryText.isEmpty() || matches(r.title) || matches(r.projectName) || matches(r.session.branch) ||
                matches(r.agentName) || matches(r.session.agent) || matches(r.session.machineName)) }
    }
    val shownProjects = remember(projects, byProject, filter, queryText, rowsByProject) {
        if (!byProject && queryText.isEmpty()) emptyList() else projects.filter { p ->
            (filter == null || p.key == filter.key) && (queryText.isEmpty() || p.key in rowsByProject ||
                (!p.isScratch && (matches(p.name) || matches(p.remoteSlug) || p.bindings.any { matches(it.machineName) })))
        }
    }
    fun setFilter(project: UnifiedProject?) = app.store.updateSettings { it.copy(projectFilter = project?.key) }
    fun showProject(project: UnifiedProject, choosing: Boolean = false) {
        choosingBinding = choosing
        projectHomeKey = project.key
    }
    fun launchProject(project: UnifiedProject) {
        val choices = project.bindings.filter { it.coreId in activeCores && (it.isScratch || it.folder.isNotBlank()) }
        if (choices.size == 1 || project.isScratch && choices.isNotEmpty()) onNewThread(choices.first())
        else if (choices.isNotEmpty()) showProject(project, choosing = true)
    }
    fun select(row: SidebarRow) {
        focus.clearFocus()
        keyboard?.hide()
        onOpen(row.session)
    }
    fun search(active: Boolean) {
        searching = active
        if (!active) {
            query.clearText()
            focus.clearFocus()
            keyboard?.hide()
        }
    }
    LaunchedEffect(requestSearch) { if (requestSearch) searching = true }
    LaunchedEffect(searching) {
        if (searching) {
            requester.requestFocus()
            keyboard?.show()
        }
    }

    Column(Modifier.fillMaxSize().background(K.chrome)) {
        Row(Modifier.fillMaxWidth().height(44.dp), verticalAlignment = Alignment.CenterVertically) {
            GroupChoice(stringResource(R.string.j_by_status), !byProject, Modifier.weight(1f)) {
                app.store.updateSettings { it.copy(boringSidebarEnabled = false) }
            }
            GroupChoice(stringResource(R.string.j_by_project), byProject, Modifier.weight(1f)) {
                app.store.updateSettings { it.copy(boringSidebarEnabled = true) }
            }
            ChromeButton(Icons.Default.Search, stringResource(R.string.j_search_threads), { search(!searching) }, width = 32.dp, ink = 16.dp)
            ChromeButton(Icons.Default.Close, stringResource(if (docked) R.string.j_unpin_list else R.string.j_close_list),
                { search(false); onClose() }, width = 32.dp, ink = 13.dp)
        }
        Divider()
        if (searching) {
            val searchLabel = stringResource(R.string.j_search_threads)
            Row(Modifier.fillMaxWidth().height(32.dp), verticalAlignment = Alignment.CenterVertically) {
                BasicTextField(query, modifier = Modifier.weight(1f).focusRequester(requester)
                    .padding(start = 10.dp).semantics { contentDescription = searchLabel },
                    textStyle = TextStyle(color = K.fg, fontSize = 13.sp), cursorBrush = SolidColor(K.ring),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
                    onKeyboardAction = { rows.firstOrNull()?.let(::select) }, lineLimits = TextFieldLineLimits.SingleLine,
                    decorator = { inner -> Box { if (query.text.isEmpty()) SidebarText(searchLabel, K.dim); inner() } })
                ChromeButton(Icons.Default.Close, stringResource(R.string.sb_clear_search), { query.clearText() }, width = 36.dp, height = 32.dp, ink = 14.dp)
            }
            Divider()
        }
        if (filter != null) {
            Row(Modifier.fillMaxWidth().height(32.dp).padding(start = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                SidebarText(wording.projectName(filter), K.muted, modifier = Modifier.weight(1f))
                ChromeButton(Icons.Default.Close, stringResource(R.string.j_clear_project_filter), { setFilter(null) }, height = 32.dp, ink = 14.dp)
            }
        }
        LazyColumn(Modifier.weight(1f)) {
            if (byProject) {
                for (p in shownProjects) {
                    val collapsed = p.key in settings.collapsedProjectKeys && queryText.isEmpty()
                    item(key = "project:" + p.key) {
                        ProjectHeading(p, wording.projectName(p), app, settings, assets, collapsed,
                            canLaunch = p.bindings.any { it.coreId in activeCores && (it.isScratch || it.folder.isNotBlank()) },
                            onToggle = { app.store.updateSettings { s ->
                                s.copy(collapsedProjectKeys = if (p.key in s.collapsedProjectKeys) s.collapsedProjectKeys - p.key else s.collapsedProjectKeys + p.key)
                            } }, onMenu = { projectMenuKey = p.key }, onLaunch = { launchProject(p) })
                    }
                    if (!collapsed) listSections(rowsByProject[p.key].orEmpty(), p.key, selected, assets, false, ::select, onActions)
                }
                listSections(rowsByProject[null].orEmpty(), "unbound", selected, assets, false, ::select, onActions)
            } else {
                if (queryText.isNotEmpty()) items(shownProjects, key = { "match:" + it.key }) { p ->
                    ThreadSheetRow(wording.projectName(p), Icons.Default.FolderOpen, action = { showProject(p) })
                }
                listSections(rows, "status", selected, assets, true, ::select, onActions)
            }
            if (rows.isEmpty() && shownProjects.isEmpty()) item(key = "empty") {
                SidebarNote(stringResource(if (queryText.isEmpty()) R.string.sb_no_threads else R.string.j_no_matches), 44.dp)
            }
            item(key = "archived") {
                Divider()
                ThreadSheetRow(stringResource(R.string.j_archived_count, archived.size),
                    if (showArchived) Icons.Default.ExpandMore else Icons.AutoMirrored.Filled.KeyboardArrowRight,
                    closes = false, action = { showArchived = !showArchived })
            }
            if (showArchived) items(archived, key = { "archive:" + it.session.key }) { row ->
                JThreadRow(row, false, assets, projectLetter = true, onOpen = { onActions(row.session) }, onActions = { onActions(row.session) })
            }
        }
        result?.let { SidebarResultStrip(it, onDismiss = { result = null }, onUndo = { result = null }) }
        if (!ime) {
            Divider()
            Row(Modifier.fillMaxWidth().height(44.dp), horizontalArrangement = Arrangement.SpaceBetween) {
                ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread), { onNewThread(null) })
                ChromeButton(Icons.Default.MoreVert, stringResource(R.string.j_actions), { actions = true })
            }
        }
    }
    if (actions) ThreadSheet({ actions = false }, stringResource(R.string.j_actions)) {
        ThreadSheetRow(stringResource(R.string.sb_new_thread), Icons.Default.Add) { actions = false; onNewThread(null) }
        ThreadSheetRow(stringResource(R.string.sb_add_project), Icons.Default.CreateNewFolder) { actions = false; addingProject = true }
        ThreadSheetRow(stringResource(R.string.j_search_threads), Icons.Default.Search) { actions = false; search(true) }
        ThreadSheetRow(stringResource(R.string.sb_machines), Icons.Default.Computer) { actions = false; onMachines() }
        ThreadSheetRow(stringResource(R.string.sb_settings), Icons.Default.SettingsIcon) { actions = false; onSettings() }
        ThreadSheetRow(stringResource(R.string.sb_archived_threads), Icons.Default.Archive) { actions = false; onArchived() }
        if (docked) ThreadSheetRow(stringResource(R.string.j_unpin_list), Icons.Default.PushPin) {
            actions = false
            onClose()
        } else if (onPin != null) ThreadSheetRow(stringResource(R.string.j_pin_list_to_side), Icons.Default.PushPin) {
            actions = false
            onPin()
        }
    }
    projects.firstOrNull { it.key == projectMenuKey }?.let { p ->
        val name = wording.projectName(p)
        ThreadSheet({ projectMenuKey = null }, name) {
            ThreadSheetRow(stringResource(R.string.sb_open_project_home), Icons.Default.FolderOpen) { projectMenuKey = null; showProject(p) }
            ThreadSheetRow(stringResource(R.string.sb_filter_active, name), Icons.Default.FilterList) { projectMenuKey = null; setFilter(p) }
            val registered = p.bindings.firstOrNull { it.registered && it.coreId in activeCores }
            if (registered != null && !p.isScratch) ThreadSheetRow(stringResource(R.string.sb_rename_project), Icons.Default.Edit) {
                projectMenuKey = null
                renameProject = registered
            }
        }
    }
    if (addingProject) AddProjectSheet(app.hub, usableCores, onDismiss = { addingProject = false }) {
        addingProject = false
        result = SidebarResult(context.getString(R.string.sb_project_added))
    }
    projects.firstOrNull { it.key == projectHomeKey }?.let { project ->
        ProjectHomeSheet(project, choosingBinding, wording, activeCores, onDismiss = { projectHomeKey = null }, onLaunch = { binding ->
            projectHomeKey = null
            onNewThread(binding)
        }, onFilter = { projectHomeKey = null; setFilter(project) })
    }
    renameProject?.let { project ->
        RenameDialog(project.name, onDismiss = { renameProject = null }, title = stringResource(R.string.sb_rename_project)) { name ->
            renameProject = null
            if (name != null && name != project.name) scope.launch {
                try {
                    app.hub.renameProject(project, name)
                    result = SidebarResult(context.getString(R.string.sb_project_renamed))
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    result = sidebarError(context, R.string.sb_rename_project, error)
                }
            }
        }
    }
}

@Composable
private fun GroupChoice(label: String, selected: Boolean, modifier: Modifier, action: () -> Unit) {
    Box(modifier.height(44.dp).clickable(role = Role.Tab, onClick = action).semantics { this.selected = selected },
        contentAlignment = Alignment.Center) {
        SidebarText(label, if (selected) K.fg else K.muted, 11.sp, weight = if (selected) FontWeight.SemiBold else FontWeight.Normal)
        if (selected) Spacer(Modifier.align(Alignment.BottomCenter).fillMaxWidth().padding(horizontal = 4.dp).height(2.dp).background(K.accent))
    }
}

private fun LazyListScope.listSections(
    rows: List<SidebarRow>, key: String, selected: String?, assets: SidebarAssets, projectLetter: Boolean,
    onOpen: (SidebarRow) -> Unit, onActions: (Session) -> Unit,
) {
    for (group in ThreadGroup.entries) {
        val list = rows.filter { threadMark(it.session).group == group }
        if (list.isEmpty()) continue
        item(key = "section:" + key + ":" + group.name) {
            val label = when (group) {
                ThreadGroup.NeedsYou -> R.string.j_needs_you
                ThreadGroup.Working -> R.string.j_working
                ThreadGroup.EverythingElse -> R.string.j_everything_else
            }
            Box(Modifier.fillMaxWidth().height(28.dp).padding(horizontal = 10.dp).semantics { heading() }, contentAlignment = Alignment.CenterStart) {
                SidebarText(stringResource(label), K.dim, 12.sp, weight = FontWeight.Medium)
            }
        }
        items(list, key = { "active:" + it.session.key }) { row ->
            JThreadRow(row, selected == row.session.key, assets, projectLetter, { onOpen(row) }, { onActions(row.session) })
        }
    }
}

@Composable
internal fun JThreadRow(row: SidebarRow, active: Boolean, assets: SidebarAssets, projectLetter: Boolean, onOpen: () -> Unit, onActions: () -> Unit,
    modifier: Modifier = Modifier) {
    val mark = threadMark(row.session)
    val word = mark.attentionWord()
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val opacity by animateFloatAsState(if (pressed) 0.7f else 1f, LocalKeepMotion.current.timing(100), label = "List row press")
    Box(modifier.fillMaxWidth().height(if (word == null) 44.dp else 56.dp)
        .combinedClickable(interactionSource = interaction, indication = null, role = Role.Button,
            onLongClickLabel = stringResource(R.string.ss_thread_actions), onClick = onOpen, onLongClick = onActions)
        .semantics { selected = active }, contentAlignment = Alignment.CenterStart) {
        Row(Modifier.fillMaxWidth().height(if (word == null) 40.dp else 56.dp)
            .graphicsLayer { alpha = opacity }.padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (projectLetter) SidebarText(row.projectName.take(1).uppercase(), K.dim, 11.sp, modifier = Modifier.width(11.dp))
            ThreadAgentMark(row, assets)
            Box(Modifier.width(10.dp), contentAlignment = Alignment.Center) { ThreadStateMark(mark) }
            Column(Modifier.weight(1f)) {
                SidebarText(row.title, size = 14.sp, weight = if (row.session.unread) FontWeight.SemiBold else FontWeight.Normal)
                if (word != null) SidebarText(word, mark.wordColor(), 12.sp)
            }
            if (row.session.childrenTotal > 0) SidebarText("·" + row.session.childrenTotal, K.dim, 11.sp)
            if (row.session.shelf == Shelf.Pinned) Icon(Icons.Default.PushPin, stringResource(R.string.sb_pinned), tint = K.muted, modifier = Modifier.size(10.dp))
        }
    }
}

@Composable
private fun ProjectHeading(project: UnifiedProject, name: String, app: KeepApp, settings: Settings, assets: SidebarAssets,
    collapsed: Boolean, canLaunch: Boolean, onToggle: () -> Unit, onMenu: () -> Unit, onLaunch: () -> Unit) {
    val toggle = stringResource(if (collapsed) R.string.sb_expand_project else R.string.sb_collapse_project, name)
    Row(Modifier.fillMaxWidth().height(44.dp), verticalAlignment = Alignment.CenterVertically) {
        ChromeButton(if (collapsed) Icons.AutoMirrored.Filled.KeyboardArrowRight else Icons.Default.ExpandMore,
            toggle, onToggle, width = 28.dp, ink = 14.dp)
        Row(Modifier.weight(1f).fillMaxHeight().clickable(role = Role.Button, onClick = onToggle),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            ProjectMark(project, name, settings, app.hub, assets, size = 16.dp)
            SidebarText(name, size = 13.sp, weight = FontWeight.Medium)
        }
        ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread_in, name), onLaunch.takeIf { canLaunch }, width = 34.dp, ink = 16.dp)
        if (!project.isScratch) ChromeButton(Icons.Default.MoreVert, stringResource(R.string.sb_project_actions), onMenu, width = 34.dp, ink = 16.dp)
    }
}

@Composable
internal fun rememberSidebarClock(seconds: Boolean) = produceState(System.currentTimeMillis(), seconds) {
    while (true) {
        val now = System.currentTimeMillis()
        value = now
        val step = if (seconds) 1_000L else 15_000L
        delay(step - now % step)
    }
}

@Composable
internal fun SidebarNote(label: String, height: Dp, horizontal: Dp = 16.dp) {
    Box(Modifier.fillMaxWidth().height(height).padding(horizontal = horizontal), contentAlignment = Alignment.CenterStart) {
        SidebarText(label, K.muted, 13.sp, maxLines = 2)
    }
}

internal data class SidebarResult(val message: String, val undo: Pair<Session, ThreadAction>? = null, val error: Boolean = false)

internal fun sidebarError(context: Context, label: Int, error: Throwable): SidebarResult {
    val reason = when (error) {
        is HubMachineUnavailable -> context.getString(R.string.sb_machine_unavailable)
        else -> error.localizedMessage ?: context.getString(R.string.sb_rpc_error)
    }
    return SidebarResult(context.getString(R.string.sb_action_error, context.getString(label), reason), error = true)
}

internal fun threadResult(context: Context, s: Session, action: ThreadAction, error: Throwable?): SidebarResult =
    if (error != null) sidebarError(context, action.label, error) else {
        val inverse = when (action) {
            ThreadAction.Pin -> ThreadAction.Unpin.takeIf { s.shelf == Shelf.Active }
            ThreadAction.Unpin -> ThreadAction.Pin
            ThreadAction.Archive -> ThreadAction.Restore
            else -> null
        }
        SidebarResult(context.getString(action.result), inverse?.let { s to it })
    }

@Composable
internal fun SidebarResultStrip(result: SidebarResult, onDismiss: () -> Unit, onUndo: () -> Unit) {
    Row(Modifier.fillMaxWidth().background(if (result.error) K.errorSurface else K.selected).padding(start = 12.dp)
        .semantics { liveRegion = LiveRegionMode.Polite }, verticalAlignment = Alignment.CenterVertically) {
        SidebarText(result.message, if (result.error) K.error else K.fg, 13.sp,
            Modifier.weight(1f).padding(vertical = 8.dp), maxLines = 3)
        if (result.undo != null) KButton(stringResource(R.string.sb_undo), onUndo,
            modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet)
        KIcon(Icons.Default.Close, stringResource(R.string.sb_dismiss), onDismiss, target = 48.dp)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProjectHomeSheet(
    project: UnifiedProject,
    forLaunch: Boolean,
    wording: SidebarWording,
    activeCores: Set<String>,
    onDismiss: () -> Unit,
    onLaunch: (Project) -> Unit,
    onFilter: () -> Unit,
) {
    val name = wording.projectName(project)
    ThreadSheet(onDismiss) {
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 24.dp)) {
            SidebarText(stringResource(if (forLaunch) R.string.sb_new_thread_in else R.string.sb_project_home_named, name),
                size = 18.sp, weight = FontWeight.SemiBold, maxLines = 2)
            project.remoteSlug?.let { SidebarText(it, K.muted, 13.sp, Modifier.padding(top = 4.dp)) }
            Spacer(Modifier.height(12.dp))
            if (!forLaunch) KButton(stringResource(R.string.sb_filter), onFilter, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet)
            for (binding in project.bindings) {
                Divider()
                Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        SidebarText(binding.machineName, K.fg, 14.sp, weight = FontWeight.Medium)
                        SidebarText(binding.folder.ifBlank { stringResource(R.string.sb_folder_unavailable) }, K.muted, 12.sp, mono = true, maxLines = 2)
                    }
                    KIcon(Icons.Default.Add, stringResource(R.string.sb_new_on_machine, binding.machineName),
                        { onLaunch(binding) }, tint = K.fg, enabled = binding.coreId in activeCores && binding.folder.isNotBlank(), target = 48.dp)
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddProjectSheet(hub: Hub, cores: List<CoreRoute>, onDismiss: () -> Unit, onAdded: () -> Unit) {
    val motion = LocalKeepMotion.current
    var selection by rememberSaveable { mutableStateOf(cores.firstOrNull()?.coreId) }
    val target = cores.firstOrNull { it.coreId == selection } ?: cores.firstOrNull()
    var path by rememberSaveable(target?.coreId) { mutableStateOf("~") }
    val query = rememberTextFieldState()
    val text = query.text.toString().trim()
    var offset by remember(target?.coreId, path, text) { mutableIntStateOf(0) }
    var retry by remember { mutableIntStateOf(0) }
    var folders by remember(target?.coreId, path, text) { mutableStateOf(emptyList<FolderEntry>()) }
    var page by remember(target?.coreId, path) { mutableStateOf<FolderPage?>(null) }
    var loading by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var notice by remember { mutableStateOf<SidebarResult?>(null) }
    var machineMenu by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    LaunchedEffect(target?.coreId, path, text, offset, retry) {
        val core = target ?: return@LaunchedEffect
        loading = true
        notice = null
        try {
            if (text.isNotEmpty() && offset == 0) delay(180)
            val loaded = hub.listFolders(core.coreId, path, text, offset)
            folders = if (offset == 0) loaded.entries else folders + loaded.entries
            page = loaded
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            notice = sidebarError(context, R.string.sb_browse_folders, error)
        } finally {
            loading = false
        }
    }
    ThreadSheet(onDismiss, stringResource(R.string.sb_add_project), dismissible = !saving) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            Spacer(Modifier.height(8.dp))
            if (target == null) SidebarNote(stringResource(R.string.sb_no_machine), 64.dp, horizontal = 0.dp)
            else {
                Box {
                    KButton(target.machineName, { machineMenu = true }, modifier = Modifier.heightIn(min = 48.dp),
                        enabled = !saving && cores.size > 1, icon = Icons.Default.Computer)
                    DropdownMenu(machineMenu, onDismissRequest = { machineMenu = false }, shape = RectangleShape, containerColor = K.popover) {
                        for (core in cores) DropdownMenuItem(
                            text = { SidebarText(core.machineName) },
                            leadingIcon = { MenuIcon(Icons.Default.Computer) },
                            onClick = {
                                selection = core.coreId
                                machineMenu = false
                                query.clearText()
                            },
                        )
                    }
                }
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    val parent = parentFolder(page?.cwd ?: path)
                    KIcon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.sb_parent_folder),
                        { if (parent != null) { path = parent; query.clearText() } }, enabled = parent != null && !saving, target = 48.dp)
                    SidebarText(page?.cwd ?: path, K.muted, 12.sp, Modifier.weight(1f), mono = true, maxLines = 2)
                }
                KField(query, stringResource(R.string.sb_search_folders), placeholder = stringResource(R.string.sb_search))
                Spacer(Modifier.height(8.dp))
                LazyColumn(Modifier.fillMaxWidth().heightIn(max = 260.dp).border(1.dp, K.border)) {
                    if (folders.isEmpty()) item(key = "empty") {
                        Box(motion.item(this)) {
                            SidebarNote(stringResource(if (loading) R.string.sb_loading_folders else R.string.sb_no_folders), 48.dp)
                        }
                    }
                    items(folders, key = { it.path }) { folder ->
                        Row(motion.item(this).fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = !saving, role = Role.Button) {
                            path = folder.path
                            query.clearText()
                        }.padding(horizontal = 10.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Icon(if (folder.isGit) Icons.Default.FolderSpecial else Icons.Default.Folder, null,
                                tint = K.muted, modifier = Modifier.size(17.dp))
                            SidebarText(folder.name, size = 14.sp)
                        }
                    }
                    if (page?.hasMore == true && folders.isNotEmpty()) item(key = "more") {
                        KButton(stringResource(R.string.sb_show_more_folders), { offset = folders.size },
                            modifier = motion.item(this).fillMaxWidth().heightIn(min = 48.dp),
                            enabled = !loading && !saving, tone = Tone.Quiet)
                    }
                }
                notice?.let { feedback ->
                    SidebarText(feedback.message, K.error, 13.sp, Modifier.padding(top = 8.dp), maxLines = 3)
                    KButton(stringResource(R.string.sb_retry), { retry++ }, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet)
                }
                KButton(stringResource(if (saving) R.string.sb_adding_project else R.string.sb_use_folder), {
                    val folder = page?.cwd ?: return@KButton
                    saving = true
                    notice = null
                    scope.launch {
                        try {
                            if (hub.addProject(target.coreId, folder)) onAdded()
                            else notice = SidebarResult(context.getString(R.string.sb_folder_rejected), error = true)
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (error: Exception) {
                            notice = sidebarError(context, R.string.sb_add_project, error)
                        } finally {
                            saving = false
                        }
                    }
                }, modifier = Modifier.fillMaxWidth().padding(top = 12.dp).heightIn(min = 48.dp),
                    enabled = !loading && !saving && page != null, tone = Tone.Primary)
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}

private fun parentFolder(folder: String): String? {
    val path = folder.trimEnd('/', '\\')
    val end = maxOf(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    if (end < 0) return null
    return when {
        end == 0 -> path.substring(0, 1)
        end == 2 && path[1] == ':' -> path.substring(0, 3)
        else -> path.substring(0, end)
    }
}
