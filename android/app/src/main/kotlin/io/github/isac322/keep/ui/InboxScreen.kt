package io.github.isac322.keep.ui

import android.content.Context
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.updateTransition
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Apps
import androidx.compose.material.icons.filled.Archive
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.FilterList
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.FolderSpecial
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Settings as SettingsIcon
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.CoreRoute
import io.github.isac322.keep.data.FolderEntry
import io.github.isac322.keep.data.FolderPage
import io.github.isac322.keep.data.Hub
import io.github.isac322.keep.data.HubMachineUnavailable
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.Project
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.data.UnifiedProject
import io.github.isac322.keep.data.arr
import io.github.isac322.keep.data.buildProjectCatalog
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.keepPeerNeedsAttention
import io.github.isac322.keep.data.str
import io.github.isac322.keep.ui.sidebar.DockDemand
import io.github.isac322.keep.ui.sidebar.ProjectMark
import io.github.isac322.keep.ui.sidebar.RowStatus
import io.github.isac322.keep.ui.sidebar.SettledPage
import io.github.isac322.keep.ui.sidebar.SidebarAssets
import io.github.isac322.keep.ui.sidebar.SidebarItem
import io.github.isac322.keep.ui.sidebar.SidebarMetrics
import io.github.isac322.keep.ui.sidebar.SidebarModel
import io.github.isac322.keep.ui.sidebar.SidebarRegion
import io.github.isac322.keep.ui.sidebar.SidebarShelf
import io.github.isac322.keep.ui.sidebar.SidebarText
import io.github.isac322.keep.ui.sidebar.SidebarWording
import io.github.isac322.keep.ui.sidebar.ThreadRow
import io.github.isac322.keep.ui.sidebar.buildSidebarModel
import io.github.isac322.keep.ui.sidebar.compactDuration
import io.github.isac322.keep.ui.sidebar.dockAllocation
import io.github.isac322.keep.ui.sidebar.projectName
import io.github.isac322.keep.ui.sidebar.rememberSidebarAssets
import io.github.isac322.keep.ui.sidebar.rememberSidebarWording
import io.github.isac322.keep.ui.sidebar.shelfCollapsed
import io.github.isac322.keep.ui.sidebar.sidebarIconColor
import io.github.isac322.keep.ui.sidebar.sidebarMetrics
import io.github.isac322.keep.ui.sidebar.sidebarRegion
import io.github.isac322.keep.ui.sidebar.timeLeft
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
fun InboxScreen(
    app: KeepApp,
    state: HubState,
    settings: Settings,
    selected: String?,
    onOpen: (Session) -> Unit,
    onNewThread: (Project?) -> Unit,
    onMachines: () -> Unit,
    onSettings: () -> Unit,
    onArchived: () -> Unit,
    modifier: Modifier = Modifier,
    allowDock: Boolean = false,
    onOrderChanged: ((List<String>) -> Unit)? = null,
) {
    val context = LocalContext.current
    val assets = rememberSidebarAssets()
    val wording = rememberSidebarWording()
    val query = rememberTextFieldState()
    val queryText = query.text.toString()
    var settledLimit by rememberSaveable { mutableIntStateOf(10) }
    var settledExpanded by rememberSaveable { mutableStateOf(false) }
    var projectHomeKey by rememberSaveable { mutableStateOf<String?>(null) }
    var choosingBinding by rememberSaveable { mutableStateOf(false) }
    var addingProject by rememberSaveable { mutableStateOf(false) }
    var renameProject by remember { mutableStateOf<Project?>(null) }
    var result by remember { mutableStateOf<SidebarResult?>(null) }
    val scope = rememberCoroutineScope()
    val catalog = remember(state.sessions, state.projects, state.archived, state.gitByCore, settings.sidebarProjectGroupingMode) {
        buildProjectCatalog(state, settings.sidebarProjectGroupingMode)
    }
    val model = remember(state.sessions, settings, queryText, settledLimit, settledExpanded, catalog, wording, assets) {
        buildSidebarModel(state, settings, queryText, SettledPage(settledLimit, settledExpanded), catalog, assets.agents, wording)
    }
    LaunchedEffect(model.order) { onOrderChanged?.invoke(model.order) }
    val seconds = remember(model) {
        fun ticking(item: SidebarItem) = item is SidebarItem.Thread &&
            item.row.status == RowStatus.Working && item.row.session.workingSince != null
        model.top.any(::ticking) || model.dock.any { shelf ->
            (shelf.header.shelf == SidebarShelf.Working && shelf.header.time != null) || shelf.body.any(::ticking)
        }
    }
    val clock = rememberSidebarClock(seconds)
    val metrics = sidebarMetrics()
    val threadAction = rememberThreadActions(app, settings) { session, action, error ->
        result = threadResult(context, session, action, error)
    }
    val setFilter: (String?) -> Unit = { id -> app.store.updateSettings { it.copy(projectFilter = id) } }
    val openProject: (UnifiedProject, Boolean) -> Unit = { project, forLaunch ->
        choosingBinding = forLaunch
        projectHomeKey = project.key
    }
    val usableCores = remember(state.cores) { state.cores.filter { it.available } }
    val activeCores = remember(usableCores) { usableCores.mapTo(hashSetOf()) { it.coreId } }
    fun launch(project: UnifiedProject) {
        val targets = project.bindings.filter { it.coreId in activeCores && (it.isScratch || it.folder.isNotBlank()) }
        if (targets.size == 1 || project.isScratch && targets.isNotEmpty()) onNewThread(targets.first())
        else if (targets.isNotEmpty()) openProject(project, true)
    }
    val ui = SidebarUi(
        app.hub, settings, assets, wording, metrics, selected, clock, allowDock, activeCores,
        onOpen, threadAction, openProject = { openProject(it, false) }, onProjectLaunch = ::launch,
        onFilter = setFilter, onRenameProject = { renameProject = it },
        onToggleShelf = { shelf ->
            app.store.updateSettings { s -> s.copy(collapsedShelves = s.collapsedShelves + (shelf.id to !s.shelfCollapsed(shelf))) }
        },
        onToggleProject = { project ->
            app.store.updateSettings { s ->
                val keys = s.collapsedProjectKeys
                s.copy(collapsedProjectKeys = if (project.key in keys) keys - project.key else keys + project.key)
            }
        },
        onMore = { total ->
            val next = SettledPage(settledLimit, settledExpanded).next(total)
            settledLimit = next.limit
            settledExpanded = next.expanded
        },
        onLess = { settledLimit = 10; settledExpanded = false },
        online = usableCores.isNotEmpty(), onMachines = onMachines, onNewThread = { onNewThread(null) },
    )

    Column(modifier.fillMaxSize().background(K.chrome)) {
        InboxToolbar(query, model, ui, onAdd = { addingProject = true })
        Divider()
        SidebarBody(model, ui, allowDock, Modifier.weight(1f).fillMaxWidth().sidebarRegion(SidebarRegion.InboxBody))
        val motion = LocalKeepMotion.current
        val feedback = retainWhileExiting(result)
        AnimatedVisibility(
            visible = result != null,
            enter = expandVertically(motion.timing(EnterMillis, EmphasizedDecelerate)) +
                fadeIn(motion.timing(EnterMillis, EmphasizedDecelerate)),
            exit = shrinkVertically(motion.timing(ExitMillis, EmphasizedAccelerate)) + fadeOut(motion.exitAlpha),
        ) {
            if (feedback != null) SidebarResultStrip(feedback, onDismiss = { result = null }, onUndo = {
                if (result != null) {
                    result = null
                    feedback.undo?.let { (s, action) -> threadAction(s, action) }
                }
            })
        }
        Divider()
        InboxFooter(state, settings, onSettings, onMachines, onArchived) {
            app.store.updateSettings { it.copy(boringSidebarEnabled = !it.boringSidebarEnabled) }
        }
    }
    if (addingProject) AddProjectSheet(app.hub, usableCores, onDismiss = { addingProject = false }) {
        addingProject = false
        result = SidebarResult(context.getString(R.string.sb_project_added))
    }
    projectHomeKey?.let { key ->
        val project = model.projects.firstOrNull { it.key == key }
        if (project != null) ProjectHomeSheet(project, choosingBinding, ui, onDismiss = { projectHomeKey = null },
            onLaunch = { binding -> projectHomeKey = null; onNewThread(binding) },
            onFilter = { projectHomeKey = null; setFilter(project.key) })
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
internal fun rememberSidebarClock(seconds: Boolean) = produceState(System.currentTimeMillis(), seconds) {
    while (true) {
        val now = System.currentTimeMillis()
        value = now
        val step = if (seconds) 1_000L else 15_000L
        delay(step - now % step)
    }
}

private class SidebarUi(
    val hub: Hub,
    val settings: Settings,
    val assets: SidebarAssets,
    val wording: SidebarWording,
    val metrics: SidebarMetrics,
    val selected: String?,
    val clock: State<Long>,
    val resizeStrip: Boolean,
    val activeCores: Set<String>,
    val onOpen: (Session) -> Unit,
    val onAction: (Session, ThreadAction) -> Unit,
    val openProject: (UnifiedProject) -> Unit,
    val onProjectLaunch: (UnifiedProject) -> Unit,
    val onFilter: (String?) -> Unit,
    val onRenameProject: (Project) -> Unit,
    val onToggleShelf: (SidebarShelf) -> Unit,
    val onToggleProject: (UnifiedProject) -> Unit,
    val onMore: (Int) -> Unit,
    val onLess: () -> Unit,
    val online: Boolean,
    val onMachines: () -> Unit,
    val onNewThread: () -> Unit,
)

@Composable
private fun InboxToolbar(query: TextFieldState, model: SidebarModel, ui: SidebarUi, onAdd: () -> Unit) {
    val focus = LocalFocusManager.current
    fun openResult(): Boolean {
        val thread = model.firstSearchResult ?: return false
        focus.clearFocus()
        ui.onOpen(thread)
        return true
    }
    val searchLabel = stringResource(R.string.sb_search)
    val search: @Composable (Modifier) -> Unit = { modifier ->
        Row(modifier.height(ui.metrics.control).sidebarRegion(SidebarRegion.InboxInput).background(K.input)
            .padding(start = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Default.Search, null, tint = K.dim, modifier = Modifier.size(16.dp))
            BasicTextField(
                state = query,
                lineLimits = TextFieldLineLimits.SingleLine,
                textStyle = TextStyle(color = K.fg, fontSize = 14.sp),
                cursorBrush = SolidColor(K.ring),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
                onKeyboardAction = { openResult() },
                modifier = Modifier.weight(1f).height(ui.metrics.control)
                    .onPreviewKeyEvent { it.type == KeyEventType.KeyDown && (it.key == Key.Enter || it.key == Key.NumPadEnter) && openResult() }
                    .semantics { contentDescription = searchLabel },
                decorator = { inner ->
                    Box(Modifier.fillMaxSize().padding(start = 6.dp), contentAlignment = Alignment.CenterStart) {
                        if (query.text.isEmpty()) SidebarText(searchLabel, K.dim, 14.sp)
                        inner()
                    }
                },
            )
            KIcon(Icons.Default.Close, stringResource(R.string.sb_clear_search), { query.clearText() },
                tint = sidebarIconColor(ui.settings.uxQuietChrome), enabled = query.text.isNotEmpty(), target = 48.dp)
        }
    }
    val buttons: @Composable () -> Unit = {
        if (model.projects.isNotEmpty() || model.filter != null) FilterPopup(model, ui)
        KIcon(Icons.Default.FolderSpecial, stringResource(R.string.sb_add_project), onAdd,
            tint = sidebarIconColor(ui.settings.uxQuietChrome), enabled = ui.online, target = 48.dp)
        KIcon(Icons.Default.Add, stringResource(R.string.sb_new_thread), ui.onNewThread,
            tint = K.fg, enabled = ui.online, target = 48.dp)
    }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val minimumSearch = with(LocalDensity.current) { 82.sp.toDp() } + 48.dp
        val buttonWidth = if (model.projects.isNotEmpty() || model.filter != null) 144.dp else 96.dp
        if (maxWidth < minimumSearch + buttonWidth) {
            Column {
                Row(Modifier.fillMaxWidth().sidebarRegion(SidebarRegion.InboxHeader)) { search(Modifier.fillMaxWidth()) }
                Row(Modifier.fillMaxWidth().height(ui.metrics.control).sidebarRegion(SidebarRegion.InboxHeader),
                    horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) { buttons() }
            }
        } else Row(Modifier.fillMaxWidth().height(ui.metrics.control).sidebarRegion(SidebarRegion.InboxHeader),
            verticalAlignment = Alignment.CenterVertically) {
            search(Modifier.weight(1f))
            buttons()
        }
    }
}

@Composable
private fun FilterPopup(model: SidebarModel, ui: SidebarUi) {
    var expanded by remember { mutableStateOf(false) }
    val current = model.projects.firstOrNull { it.key == model.filter }
    val label = if (current != null) stringResource(R.string.sb_filter_active, ui.wording.projectName(current))
        else stringResource(R.string.sb_filter)
    val entries = remember(model.projects) { model.projects.sortedBy { it.isScratch } }
    Box {
        if (current == null) KIcon(Icons.Default.FilterList, label, { expanded = true },
            tint = sidebarIconColor(ui.settings.uxQuietChrome), target = 48.dp,
            indicator = K.accentText.takeIf { model.filter != null })
        else Box(Modifier.size(48.dp).clickable(role = Role.Button) { expanded = true }.semantics { contentDescription = label },
            contentAlignment = Alignment.Center) {
            ProjectMark(current, ui.wording.projectName(current), ui.settings, ui.hub, ui.assets, size = 20.dp)
            Box(Modifier.align(Alignment.TopEnd).padding(8.dp)) { StatusDot(K.accentText, size = 6.dp) }
        }
        DropdownMenu(expanded, onDismissRequest = { expanded = false }, shape = RectangleShape, containerColor = K.popover) {
            DropdownMenuItem(text = { SidebarText(stringResource(R.string.sb_all_projects), size = 14.sp) },
                leadingIcon = { MenuIcon(Icons.Default.Apps) },
                onClick = { expanded = false; ui.onFilter(null) }, trailingIcon = {
                    if (model.filter == null) Icon(Icons.Default.Check, null, tint = K.accentText)
                })
            for (project in entries) {
                val name = ui.wording.projectName(project)
                DropdownMenuItem(text = { SidebarText(name, size = 14.sp) },
                    leadingIcon = { MenuIcon(Icons.Default.Folder) },
                    trailingIcon = { if (model.filter == project.key) Icon(Icons.Default.Check, null, tint = K.accentText) },
                    onClick = { expanded = false; ui.onFilter(project.key) })
            }
        }
    }
}

@Composable
private fun SidebarBody(model: SidebarModel, ui: SidebarUi, allowDock: Boolean, modifier: Modifier) {
    val list = rememberLazyListState()
    val density = LocalDensity.current
    val motion = LocalKeepMotion.current
    BoxWithConstraints(modifier) {
        val height = maxHeight
        val allocations = remember(model, ui.metrics, density, height, allowDock) {
            if (!allowDock || model.searchMode) null
            else if (model.dock.isEmpty()) emptyList()
            else with(density) {
                val firstTopRow = model.top.firstOrNull { it is SidebarItem.Thread }?.let { ui.metrics.item(it).roundToPx() } ?: 0
                val headerSize = ui.metrics.control.roundToPx()
                dockAllocation(
                    height.roundToPx(), model.top.sumOf { ui.metrics.item(it).roundToPx() }, firstTopRow,
                    headerSize * model.dock.size + 2.dp.roundToPx(), 168.dp.roundToPx(),
                    model.dock.map { shelf ->
                        val first = shelf.body.firstOrNull()?.let { ui.metrics.item(it).roundToPx() } ?: 0
                        val weight = if (shelf.header.shelf == SidebarShelf.Working && first > 0) first else 48.dp.roundToPx()
                        DockDemand(shelf.body.sumOf { ui.metrics.item(it).roundToPx() }, weight, first)
                    },
                )
            }
        }
        if (allocations == null) {
            LazyColumn(Modifier.fillMaxSize(), state = list) {
                items(model.top, key = { it.key }) { SidebarCell(it, ui, motion.item(this)) }
                for (shelf in model.dock) {
                    item(key = shelf.header.key) { SidebarCell(shelf.header, ui, motion.item(this)) }
                    items(shelf.body, key = { it.key }) { SidebarCell(it, ui, motion.item(this)) }
                }
            }
        } else Column(Modifier.fillMaxSize()) {
            LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list) {
                items(model.top, key = { it.key }) { SidebarCell(it, ui, motion.item(this)) }
            }
            if (model.dock.isNotEmpty()) Spacer(Modifier.fillMaxWidth().height(2.dp).background(K.border))
            for (shelf in SidebarShelf.entries) {
                if (shelf == SidebarShelf.Attention) continue
                key(shelf) {
                    val index = model.dock.indexOfFirst { it.header.shelf == shelf }
                    val dock = model.dock.getOrNull(index)
                    DockViewport(
                        header = dock?.header,
                        body = dock?.body.orEmpty(),
                        height = allocations.getOrNull(index) ?: 0,
                        ui = ui,
                        motion = motion,
                    )
                }
            }
        }
    }
}

@Composable
private fun DockViewport(
    header: SidebarItem.ShelfHeader?,
    body: List<SidebarItem>,
    height: Int,
    ui: SidebarUi,
    motion: KeepMotion,
) {
    val transition = updateTransition(height > 0, label = "Dock viewport")
    // Let animateItem draw disappearing rows at their old size before dropping the viewport.
    transition.animateFloat(transitionSpec = {
        motion.timing(if (targetState) 0 else ExitMillis, EmphasizedAccelerate)
    }, label = "Dock retention") { if (it) 1f else 0f }
    val exiting = height == 0 && !motion.reduced && transition.currentState
    val previousHeight = retainWhileExiting(height.takeIf { it > 0 }) ?: 0
    val previousHeader = retainWhileExiting(header)
    val shownHeader = header ?: previousHeader.takeIf { exiting }
    if (shownHeader != null) SidebarCell(shownHeader, ui)
    val viewport = with(LocalDensity.current) { (if (exiting) previousHeight else height).toDp() }
    LazyColumn(Modifier.fillMaxWidth().height(viewport)) {
        items(body, key = { it.key }) { SidebarCell(it, ui, motion.item(this)) }
    }
}

@Composable
private fun SidebarCell(item: SidebarItem, ui: SidebarUi, modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth()) { SidebarCellContent(item, ui) }
}

@Composable
private fun SidebarCellContent(item: SidebarItem, ui: SidebarUi) {
    val height = ui.metrics.item(item)
    when (item) {
        is SidebarItem.Thread -> ThreadRow(item.row, item.row.session.key == ui.selected, ui.settings,
            ui.metrics, ui.clock, ui.hub, ui.assets, ui.resizeStrip, ui.onOpen, ui.onAction)
        is SidebarItem.ShelfHeader -> {
            val label = stringResource(when (item.shelf) {
                SidebarShelf.Attention -> R.string.sb_attention
                SidebarShelf.Working -> R.string.sb_working
                SidebarShelf.Snoozed -> R.string.sb_snoozed_shelf
                SidebarShelf.Settled -> R.string.sb_settled_shelf
            })
            val context = LocalContext.current
            val timing = item.time?.takeIf { it > 0 }?.let { time ->
                when (item.shelf) {
                    SidebarShelf.Working -> compactDuration(ui.clock.value - time).format(context)
                    SidebarShelf.Snoozed -> timeLeft(time - ui.clock.value).format(context)
                    else -> ""
                }
            }.orEmpty()
            val collapse = stringResource(if (item.collapsed) R.string.sb_collapsed else R.string.sb_expanded)
            val color = if (item.shelf == SidebarShelf.Attention) K.accentText else K.muted
            Row(Modifier.fillMaxWidth().height(height).background(K.raised)
                .clickable(role = Role.Button) { ui.onToggleShelf(item.shelf) }
                .semantics { stateDescription = collapse }.padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                SidebarText(label, color, 12.sp, weight = FontWeight.SemiBold)
                if (timing.isNotEmpty()) SidebarText(timing, K.dim, 11.sp)
                Spacer(Modifier.weight(1f))
                SidebarText(item.count.toString(), color, 12.sp)
                DisclosureIcon(item.collapsed, color)
            }
        }
        is SidebarItem.ProjectHeader -> ProjectHeading(item, ui)
        is SidebarItem.ProjectEmpty -> SidebarNote(
            if (item.attention > 0) stringResource(R.string.sb_in_attention, item.attention) else stringResource(R.string.sb_empty_project),
            height,
        )
        is SidebarItem.ProjectResult -> Row(Modifier.fillMaxWidth().height(height).clickable(role = Role.Button) { ui.openProject(item.project) }
            .padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val name = ui.wording.projectName(item.project)
            ProjectMark(item.project, name, ui.settings, ui.hub, ui.assets)
            SidebarText(name, K.fg, 14.sp, Modifier.weight(1f), FontWeight.Medium)
            ProjectBindingBadge(item.project, ui.settings.uxQuietChrome)
            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = K.dim, modifier = Modifier.size(16.dp))
        }
        SidebarItem.ProjectResults -> SidebarSection(stringResource(R.string.sb_projects), height)
        is SidebarItem.Results -> SidebarSection(stringResource(R.string.sb_results, item.count), height)
        is SidebarItem.NoResults -> SidebarNote(stringResource(R.string.sb_no_search_matches, item.query), height)
        is SidebarItem.NoMatchingThreads -> Column(Modifier.fillMaxWidth().height(height).padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.Center) {
            SidebarNote(stringResource(R.string.sb_no_matching_threads), ui.metrics.control, horizontal = 0.dp)
            SidebarButton(stringResource(R.string.sb_clear_filter), ui.metrics.control) { ui.onFilter(null) }
            item.project?.takeUnless { it.isScratch }?.let { project ->
                SidebarButton(stringResource(R.string.sb_open_project_home), ui.metrics.control) { ui.openProject(project) }
            }
        }
        SidebarItem.EmptyInbox -> Column(Modifier.fillMaxWidth().height(height).padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.Center) {
            SidebarNote(stringResource(if (ui.online) R.string.sb_no_threads else R.string.sb_no_machine), ui.metrics.control, horizontal = 0.dp)
            SidebarButton(stringResource(if (ui.online) R.string.sb_new_thread else R.string.sb_machines), ui.metrics.control,
                if (ui.online) ui.onNewThread else ui.onMachines)
        }
        is SidebarItem.MoreSettled -> SidebarButton(stringResource(R.string.sb_show_more, item.reportedRemaining), height) { ui.onMore(item.total) }
        SidebarItem.LessSettled -> SidebarButton(stringResource(R.string.sb_show_less), height, ui.onLess)
    }
}

@Composable
private fun DisclosureIcon(collapsed: Boolean, tint: Color) {
    Icon(if (collapsed) Icons.AutoMirrored.Filled.KeyboardArrowRight else Icons.Default.ExpandMore,
        null, tint = tint, modifier = Modifier.size(16.dp))
}

@Composable
private fun SidebarSection(label: String, height: Dp) {
    Box(Modifier.fillMaxWidth().height(height).background(K.raised).padding(horizontal = 12.dp), contentAlignment = Alignment.CenterStart) {
        SidebarText(label, K.muted, 12.sp, weight = FontWeight.SemiBold)
    }
}

@Composable
internal fun SidebarNote(label: String, height: Dp, horizontal: Dp = 16.dp) {
    Box(Modifier.fillMaxWidth().height(height).padding(horizontal = horizontal), contentAlignment = Alignment.CenterStart) {
        SidebarText(label, K.muted, 13.sp, maxLines = 2)
    }
}

@Composable
private fun SidebarButton(label: String, height: Dp, onClick: () -> Unit) {
    Box(Modifier.fillMaxWidth().height(height).clickable(role = Role.Button, onClick = onClick)
        .padding(horizontal = 12.dp), contentAlignment = Alignment.CenterStart) {
        SidebarText(label, K.accentText, 13.sp, weight = FontWeight.Medium)
    }
}

@Composable
private fun ProjectHeading(item: SidebarItem.ProjectHeader, ui: SidebarUi) {
    val project = item.project
    val name = ui.wording.projectName(project)
    val collapse = stringResource(if (item.collapsed) R.string.sb_expand_project else R.string.sb_collapse_project, name)
    val chrome = sidebarIconColor(ui.settings.uxQuietChrome)
    var menu by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().height(ui.metrics.control).background(K.raised), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(48.dp).clickable(role = Role.Button) { ui.onToggleProject(project) }
            .semantics { contentDescription = collapse }, contentAlignment = Alignment.Center) {
            DisclosureIcon(item.collapsed, chrome)
        }
        Row(Modifier.weight(1f).height(ui.metrics.control).clickable(role = Role.Button) {
            if (project.isScratch) ui.onToggleProject(project) else ui.openProject(project)
        }.padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            ProjectMark(project, name, ui.settings, ui.hub, ui.assets, size = 18.dp)
            Column(Modifier.weight(1f)) {
                SidebarText(name, K.fg, 14.sp, weight = FontWeight.Medium)
                if (!project.isScratch) ProjectBindingBadge(project, ui.settings.uxQuietChrome, asPill = false)
            }
        }
        if (!project.isScratch) Box {
            KIcon(Icons.Default.MoreVert, stringResource(R.string.sb_project_actions), { menu = true }, tint = chrome, target = 48.dp)
            DropdownMenu(menu, onDismissRequest = { menu = false }, shape = RectangleShape, containerColor = K.popover) {
                DropdownMenuItem(text = { SidebarText(stringResource(R.string.sb_open_project_home)) },
                    leadingIcon = { MenuIcon(Icons.Default.FolderOpen) },
                    onClick = { menu = false; ui.openProject(project) })
                DropdownMenuItem(text = { SidebarText(stringResource(R.string.sb_filter_active, name)) },
                    leadingIcon = { MenuIcon(Icons.Default.FilterList) },
                    onClick = { menu = false; ui.onFilter(project.key) })
                val registered = project.bindings.firstOrNull { it.registered && it.coreId in ui.activeCores }
                if (registered != null) DropdownMenuItem(text = { SidebarText(stringResource(R.string.sb_rename_project)) },
                    leadingIcon = { MenuIcon(Icons.Default.Edit) },
                    onClick = { menu = false; ui.onRenameProject(registered) })
            }
        }
        val label = if (project.isScratch) stringResource(R.string.sb_new_scratch) else stringResource(R.string.sb_new_thread_in, name)
        KIcon(Icons.Default.Add, label, { ui.onProjectLaunch(project) }, tint = K.fg,
            enabled = project.bindings.any { it.coreId in ui.activeCores && (it.isScratch || it.folder.isNotBlank()) }, target = 48.dp)
    }
}

@Composable
private fun ProjectBindingBadge(project: UnifiedProject, quiet: Boolean, asPill: Boolean = true) {
    val label = when {
        project.hostCount > 1 -> stringResource(R.string.sb_host_count, project.hostCount)
        project.bindings.size > 1 -> stringResource(R.string.sb_checkout_count, project.bindings.size)
        else -> project.bindings.firstOrNull()?.machineName.orEmpty()
    }
    if (label.isEmpty()) return
    if (asPill) Pill(label, K.muted, if (quiet) Color.Transparent else K.raised)
    else SidebarText(label, K.dim, 11.sp)
}

private data class FooterDestination(val label: String, val icon: ImageVector, val run: () -> Unit, val count: Int = 0, val issue: Boolean = false)

@Composable
private fun InboxFooter(state: HubState, settings: Settings, onSettings: () -> Unit, onMachines: () -> Unit, onArchived: () -> Unit, onToggle: () -> Unit) {
    val (machines, issue) = remember(state.machines, state.cores) {
        val directIds = state.machines.mapNotNullTo(hashSetOf()) { it.snap.localCoreId }
        val peerIds = state.cores.mapTo(hashSetOf()) { it.coreId }
        var problem = false
        for (view in state.machines) {
            if ((view.snap.status as? ConnStatus.Online)?.info?.keepdAvailable != true) problem = true
            for (peer in view.snap.keepPeers) {
                peer["core_id"].str()?.takeIf(String::isNotBlank)?.let { peerIds.add(it) }
                if (keepPeerNeedsAttention(peer)) problem = true
            }
            if (view.snap.keep.values.any { machine -> machine["machines"].arr().orEmpty().any { peer ->
                peer["state"].str() == "needs_login" || peer["layout"].str() == "unavailable"
            } }) problem = true
        }
        (state.machines.size + peerIds.count { it !in directIds }) to (problem || state.cores.any { !it.available })
    }
    val machineLabel = stringResource(if (issue) R.string.sb_machine_problem else R.string.sb_machine_count, machines)
    val archiveCount = state.archived.size
    val targets = buildList {
        add(FooterDestination(stringResource(R.string.sb_settings), Icons.Default.SettingsIcon, onSettings))
        add(FooterDestination(machineLabel, Icons.Default.Computer, onMachines, machines, issue))
        if (archiveCount != 0) add(FooterDestination(stringResource(R.string.sb_archived_count, archiveCount), Icons.Default.Archive, onArchived, archiveCount))
    }
    val mode = stringResource(if (settings.boringSidebarEnabled) R.string.sb_mode_project else R.string.sb_mode_inbox)
    val toggleLabel = stringResource(R.string.sb_toggle_mode, mode)
    val density = LocalDensity.current
    var overflow by remember { mutableStateOf(false) }
    val tint = sidebarIconColor(settings.uxQuietChrome)
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val modeWidth = with(density) { 84.sp.toDp() } + 12.dp
        val capacity = ((maxWidth - modeWidth) / 48.dp).toInt().coerceAtLeast(1)
        val shown = if (targets.size > capacity) capacity - 1 else targets.size
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            for (i in 0 until shown) {
                val target = targets[i]
                Box {
                    KIcon(target.icon, target.label, target.run, tint = tint, target = 48.dp,
                        indicator = K.blocked.takeIf { target.issue })
                    if (target.count > 0) Box(Modifier.align(Alignment.BottomEnd).padding(end = 3.dp, bottom = 3.dp)) {
                        SidebarText(if (target.count < 100) target.count.toString() else stringResource(R.string.sb_large_count), K.dim, 9.sp)
                    }
                }
            }
            if (shown < targets.size) Box {
                val hidden = targets.drop(shown)
                KIcon(Icons.Default.MoreVert, stringResource(R.string.sb_more_destinations), { overflow = true }, tint = tint,
                    target = 48.dp, indicator = K.blocked.takeIf { hidden.any { it.issue } })
                DropdownMenu(overflow, onDismissRequest = { overflow = false }, shape = RectangleShape, containerColor = K.popover) {
                    for (target in hidden) DropdownMenuItem(text = { SidebarText(target.label, maxLines = 2) },
                        leadingIcon = { Icon(target.icon, null, tint = if (target.issue) K.blocked else tint) },
                        onClick = { overflow = false; target.run() })
                }
            }
            Spacer(Modifier.weight(1f))
            Box(Modifier.heightIn(min = 48.dp).clickable(role = Role.Button, onClick = onToggle)
                .semantics { contentDescription = toggleLabel }.padding(horizontal = 8.dp), contentAlignment = Alignment.Center) {
                Pill(mode, if (settings.uxQuietChrome) K.dim else K.fg, K.raised)
            }
        }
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
    ui: SidebarUi,
    onDismiss: () -> Unit,
    onLaunch: (Project) -> Unit,
    onFilter: () -> Unit,
) {
    val name = ui.wording.projectName(project)
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = K.popover, shape = RectangleShape) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 24.dp)) {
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
                        { onLaunch(binding) }, tint = K.fg, enabled = binding.coreId in ui.activeCores && binding.folder.isNotBlank(), target = 48.dp)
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
    ModalBottomSheet(onDismissRequest = { if (!saving) onDismiss() }, shape = RectangleShape, containerColor = K.popover) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            SidebarText(stringResource(R.string.sb_add_project), size = 18.sp, weight = FontWeight.SemiBold)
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
