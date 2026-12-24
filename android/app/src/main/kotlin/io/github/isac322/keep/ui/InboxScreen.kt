package io.github.isac322.keep.ui

import io.github.isac322.keep.core.folderName
import io.github.isac322.keep.core.ListWording
import io.github.isac322.keep.core.ThreadMark
import io.github.isac322.keep.core.ThreadAction
import io.github.isac322.keep.core.UnifiedProject
import io.github.isac322.keep.core.Project
import io.github.isac322.keep.core.Shelf
import io.github.isac322.keep.core.Session
import android.content.Context
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.updateTransition
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.LastPage
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.filled.Settings as SettingsIcon
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.*
import io.github.isac322.keep.ui.sidebar.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

@Composable
internal fun InboxScreen(
    app: KeepApp, state: HubState, data: ThreadListData, buckets: SidebarBuckets, assets: SidebarAssets,
    settings: Settings, machineTags: MachineTags, presentation: SidebarPresentation, selected: String?, wide: Boolean,
    requestSearch: Int, onExpanded: (Boolean) -> Unit,
    onOpen: (Session) -> Unit, onActions: (Session) -> Unit, onNewThread: (Project?) -> Unit,
    onMachines: () -> Unit, onSettings: () -> Unit, onArchived: () -> Unit,
) {
    val context = LocalContext.current
    val resources = androidx.compose.ui.platform.LocalResources.current
    val wording = rememberListWording()
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val requester = remember { FocusRequester() }
    val query = rememberTextFieldState()
    val hasQuery = query.text.isNotEmpty()
    val queryText = query.text.toString().trim()
    var searchFocused by remember { mutableStateOf(false) }
    var filtering by remember { mutableStateOf(false) }
    var handledSearch by rememberSaveable { mutableIntStateOf(0) }
    var projectHomeKey by rememberSaveable { mutableStateOf<String?>(null) }
    var projectMenuKey by remember { mutableStateOf<String?>(null) }
    var choosingBinding by rememberSaveable { mutableStateOf(false) }
    var addingProject by rememberSaveable { mutableStateOf(false) }
    var renameProject by remember { mutableStateOf<Project?>(null) }
    var result by remember { mutableStateOf<SidebarResult?>(null) }
    var settledLimit by rememberSaveable { mutableIntStateOf(10) }
    val usableCores = remember(state.cores) { state.cores.filter { it.available } }
    val activeCores = remember(usableCores) { usableCores.mapTo(hashSetOf()) { it.coreId } }
    val projects = data.projects
    val atRest = presentation.expandedAtRest
    var expandedMode by remember { mutableStateOf(atRest) }
    SideEffect { if (!presentation.moving) expandedMode = atRest }

    // Hold what was already on screen, including if a daemon update arrives in the down frame.
    val current = buckets to data.recentProjects
    var lastIdle by remember { mutableStateOf(current) }
    val (ordered, orderedProjects) = if (presentation.pointerDown) lastIdle else current
    SideEffect { if (!presentation.pointerDown) lastIdle = current }
    val filter = data.project(settings.projectFilter).takeIf { expandedMode }
    val displayed = remember(ordered, filter) {
        if (filter == null) ordered else ordered.of(filter)
    }
    val pinned = displayed.pinned
    val active = displayed.active
    val working = displayed.working
    val snoozed = displayed.snoozed
    val settled = displayed.settled
    val searching = expandedMode && queryText.isNotEmpty()
    val byProject = expandedMode && settings.boringSidebarEnabled && !searching
    val locked = usableCores.isEmpty() && state.machines.any { it.snap.status == ConnStatus.KeyLocked }
    val byCreated = settings.sidebarThreadSortOrder == "created_at"
    val matches = remember(displayed, queryText, searching, byCreated) {
        if (!searching) emptyList() else displayed.search(queryText, byCreated)
    }
    val byProjectRows = remember(displayed, byProject) {
        if (byProject) displayed.byProject.groupBy { it.project?.key } else emptyMap()
    }
    val hasWorking = working.isNotEmpty() || pinned.any { it.session.working }
    val angle = rememberWorkingAngle(hasWorking && (wide || expandedMode || presentation.moving))
    val now = rememberSidebarClock(seconds = false, running = expandedMode || presentation.moving)
    val motion = LocalKeepMotion.current
    val animateShelves = !motion.reduced && !presentation.moving
    val projectTransition = if (byProject && animateShelves) {
        updateTransition(settings.collapsedProjectKeys, label = "Project groups")
    } else null
    val rowContent: @Composable (SidebarRow, Modifier, Boolean) -> Unit = { row, modifier, enabled ->
        val started = row.session.workingSince
        val elapsed = if (row.session.working && started != null && expandedMode) compactDuration(now.value - started).format(context) else null
        val status = elapsed?.let { stringResource(R.string.sb_sidebar_working_elapsed, it) }
        SidebarThreadRow(row, row.session.key == selected, assets, settings, app.hub, activeCores,
            onOpen = { focus.clearFocus(); keyboard?.hide(); onOpen(row.session) },
            onActions = { onActions(row.session) },
            modifier = modifier, enabled = enabled, presentation = presentation, angle = angle,
            machineTag = machineTags.of(row.session), workingLabel = status,
            age = formatTimestamp(context, row.session.ageSince, settings.timestampFormat, now.value),
            foldedNumber = row.number.takeIf { wide })
    }
    fun setFilter(project: UnifiedProject?) = app.store.updateSettings { it.copy(projectFilter = project?.key) }
    fun toggleShelf(shelf: SidebarShelf, open: Boolean) {
        val key = shelf.setting
        app.store.updateSettings { s ->
            s.copy(collapsedShelves = if (open) s.collapsedShelves - key else s.collapsedShelves + key)
        }
    }
    fun showProject(project: UnifiedProject, choosing: Boolean = false) {
        choosingBinding = choosing
        projectHomeKey = project.key
    }
    fun launchProject(project: UnifiedProject) {
        val choices = project.bindings.filter { it.coreId in activeCores && (it.isScratch || it.folder.isNotBlank()) }
        if (choices.size == 1 || project.isScratch && choices.isNotEmpty()) onNewThread(choices.first())
        else showProject(project, choosing = true)
    }
    fun focusSearch() {
        requester.requestFocus()
        keyboard?.show()
    }
    LaunchedEffect(atRest, requestSearch) {
        if (atRest && requestSearch != handledSearch) {
            handledSearch = requestSearch
            focusSearch()
        }
    }
    LaunchedEffect(atRest, presentation.moving) {
        if (!atRest && searchFocused) {
            focus.clearFocus()
            keyboard?.hide()
        }
        if (!presentation.moving && !atRest) {
            query.clearText()
            filtering = false
        }
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val showWorking = working.isNotEmpty() && !byProject
        val showSnoozed = snoozed.isNotEmpty()
        val showSettled = settled.isNotEmpty()
        val workingOpen = showWorking && SidebarShelf.Working.setting !in settings.collapsedShelves
        val snoozedOpen = showSnoozed && SidebarShelf.Snoozed.setting !in settings.collapsedShelves
        val settledOpen = showSettled && SidebarShelf.Settled.setting !in settings.collapsedShelves
        val expandedControls = Modifier.graphicsLayer { alpha = smoothstep(0.3f, 0.8f, presentation.fraction) }
        val density = LocalDensity.current
        var noticeHeight by remember { mutableIntStateOf(with(density) { ListFloorDp.dp.roundToPx() }) }
        val noticeModifier = expandedControls.onSizeChanged { noticeHeight = it.height }
        val listEmpty = pinned.isEmpty() && active.isEmpty()
        val notice: (@Composable () -> Unit)? = when {
            !expandedMode || searching -> null
            locked -> { {
                InboxEmpty(R.string.inbox_locked, R.string.inbox_unlock, noticeModifier, R.string.inbox_locked_detail, app.hub::unlockKey)
            } }
            usableCores.isEmpty() -> { {
                InboxEmpty(noCoreLabel(state.machines.map { it.snap.status }), R.string.sb_machines, noticeModifier, action = onMachines)
            } }
            listEmpty && working.isEmpty() && snoozed.isEmpty() && settled.isEmpty() -> when {
                byProject && projects.isNotEmpty() -> null
                filter != null -> { {
                    InboxEmpty(R.string.sb_no_matching_threads, R.string.j_clear_project_filter, noticeModifier) { setFilter(null) }
                } }
                else -> { {
                    InboxEmpty(R.string.sb_no_threads, R.string.sb_new_thread, noticeModifier, R.string.inbox_no_threads_detail) { onNewThread(null) }
                } }
            }
            // Only the shelves have threads, and none of the working ones asks for the user.
            !byProject && filter == null && listEmpty && displayed.asking == null -> { {
                InboxEmpty(R.string.sb_sidebar_nothing, R.string.sb_new_thread, noticeModifier, R.string.inbox_nothing_detail) { onNewThread(null) }
            } }
            else -> null
        }

        val shelvesOpen = listOf(workingOpen, snoozedOpen, settledOpen)
        val shelfTargets = with(density) {
            val row = threadRowHeight()
            val pageButton = 48.dp.roundToPx()
            val list = (if (notice != null) noticeHeight else 0) + if (byProject) {
                val shown = orderedProjects.filter { filter == null || it.key == filter.key }
                shown.size * 48.dp.roundToPx() + row * (byProjectRows[null].orEmpty().size +
                    shown.sumOf { if (it.key in settings.collapsedProjectKeys) 0 else byProjectRows[it.key].orEmpty().size })
            } else row * (pinned.size + active.size) + 1.dp.roundToPx()
            val contents = listOf(
                if (showWorking) row * working.size else 0,
                row * snoozed.size,
                row * minOf(settled.size, settledLimit) +
                    pageButton * ((if (settled.size > settledLimit) 1 else 0) + (if (settledLimit > 10) 1 else 0)),
            )
            val fixed = SidebarToolbarDp.dp.roundToPx() + FooterHeightDp.dp.roundToPx() + if (filter == null) 0 else 44.dp.roundToPx()
            val headers = ShelfHeaderDp.dp.roundToPx() * listOf(showWorking, showSnoozed, showSettled).count { it }
            val shared = shelfSpace(constraints.maxHeight - fixed, headers, list, ListFloorDp.dp.roundToPx())
            // The rail shows no other shelf than Working, not even its header.
            val rail = shelfSpace(constraints.maxHeight - fixed, ShelfHeaderDp.dp.roundToPx(), list, ListFloorDp.dp.roundToPx())
            contents.indices.map { shelfLimit(it, contents, shelvesOpen, shared).toDp() } + minOf(contents[0], rail).toDp()
        }
        val (workingLimit, snoozedLimit, settledLimitHeight, railLimit) = shelfTargets.map { target ->
            if (animateShelves) animateDpAsState(target, motion.spatial(), label = "Shelf limit") else rememberUpdatedState(target)
        }

        Column(Modifier.fillMaxSize()) {
            Row(Modifier.fillMaxWidth().height(SidebarToolbarDp.dp), verticalAlignment = Alignment.CenterVertically) {
                ChromeButton(if (atRest) Icons.Default.FirstPage else Icons.AutoMirrored.Filled.LastPage,
                    stringResource(if (atRest) R.string.sb_sidebar_collapse else R.string.sb_sidebar_expand),
                    {
                        if (atRest && searchFocused) {
                            focus.clearFocus()
                            keyboard?.hide()
                        }
                        onExpanded(!atRest)
                    }, width = RailWidthDp.dp, height = SidebarToolbarDp.dp, ink = 20.dp,
                )
                val searchLabel = stringResource(R.string.j_search_threads)
                val expandedAccessibility = if (atRest) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() }
                Row(Modifier.weight(1f).then(expandedControls).then(expandedAccessibility)
                    .heightIn(min = 44.dp).background(K.input, KShape.control)
                    .border(if (searchFocused) 2.dp else 1.dp, if (searchFocused) K.ring else K.border, KShape.control),
                    verticalAlignment = Alignment.CenterVertically) {
                    BasicTextField(query, modifier = Modifier.weight(1f).focusRequester(requester)
                        .onFocusChanged { searchFocused = it.isFocused }
                        .semantics { contentDescription = searchLabel },
                        enabled = atRest, textStyle = TextStyle(color = K.fg, fontSize = 14.sp), cursorBrush = SolidColor(K.ring),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
                        onKeyboardAction = {
                            matches.firstOrNull()?.let { row -> focus.clearFocus(); keyboard?.hide(); onOpen(row.session) }
                        }, lineLimits = TextFieldLineLimits.SingleLine,
                        decorator = { inner ->
                            Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(start = 12.dp, end = 8.dp),
                                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Icon(Icons.Default.Search, null, tint = K.muted, modifier = Modifier.size(18.dp))
                                Box(Modifier.weight(1f)) {
                                    if (!hasQuery) SidebarText(searchLabel, K.dim, 14.sp, Modifier.clearAndSetSemantics {})
                                    inner()
                                }
                            }
                        })
                    if (hasQuery) ChromeButton(Icons.Default.Close, stringResource(R.string.sb_clear_search),
                        { query.clearText(); focusSearch() }.takeIf { atRest }, width = 44.dp, height = 44.dp)
                }
                Box(expandedControls.then(expandedAccessibility)) {
                    val filterLabel = filter?.let { stringResource(R.string.sb_filter_active, wording.projectName(it)) }
                        ?: stringResource(R.string.sb_filter)
                    ChromeButton(Icons.Default.FilterList, filterLabel, {
                        focus.clearFocus()
                        keyboard?.hide()
                        filtering = true
                    }.takeIf { atRest }, width = 48.dp, height = SidebarToolbarDp.dp, ink = 20.dp,
                        tint = if (filter != null) K.accentText else K.muted)
                    DropdownMenu(filtering, { filtering = false }, shape = KShape.panel, containerColor = K.popover) {
                        ProjectFilterOption(stringResource(R.string.sb_all_projects), filter == null) { setFilter(null); filtering = false }
                        Divider()
                        val names = projects.groupingBy { wording.projectName(it) }.eachCount()
                        for (project in projects) {
                            val name = wording.projectName(project)
                            val detail = if ((names[name] ?: 0) > 1) project.bindings.firstOrNull()?.let {
                                listOf(it.machineName, it.folder).filter(String::isNotBlank).joinToString(" · ")
                            } else null
                            ProjectFilterOption(name, filter == project, detail) { setFilter(project); filtering = false }
                        }
                    }
                }
            }

            if (filter != null) {
                Row(Modifier.fillMaxWidth().then(expandedControls)
                    .then(if (atRest) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() })
                    .padding(horizontal = 4.dp).background(K.selected, KShape.control).padding(start = 12.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.sb_filter_active, wording.projectName(filter)), color = K.fg, fontSize = 13.sp,
                        modifier = Modifier.weight(1f).padding(vertical = 6.dp))
                    ChromeButton(Icons.Default.Close, stringResource(R.string.j_clear_project_filter),
                        { setFilter(null) }.takeIf { atRest }, width = 48.dp, height = 44.dp, tint = K.accentText)
                }
            }

            fun LazyListScope.rows(rows: List<SidebarRow>) {
                items(rows, key = { it.session.key }) { row ->
                    rowContent(row, if (presentation.dragging) Modifier else motion.item(this), true)
                }
            }
            LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
                if (notice != null) item("inbox-notice") { notice() }
                when {
                    searching -> {
                        rows(matches)
                        if (matches.isEmpty()) item("inbox-search-empty") {
                            InboxEmpty(R.string.j_no_matches, R.string.sb_clear_search, expandedControls) { query.clearText(); focusSearch() }
                        }
                    }
                    byProject -> {
                        for (p in orderedProjects) {
                            // By key: while the list is touched, p can be older than filter.
                            if (filter != null && p.key != filter.key) continue
                            val open = p.key !in settings.collapsedProjectKeys
                            item(key = "project:" + p.key) {
                                ProjectHeading(p, wording.projectName(p), app, settings, activeCores, open, animateShelves, atRest,
                                    onToggle = {
                                        app.store.updateSettings { s ->
                                            s.copy(collapsedProjectKeys = if (open) s.collapsedProjectKeys + p.key else s.collapsedProjectKeys - p.key)
                                        }
                                    }, onMenu = { projectMenuKey = p.key }, onLaunch = { launchProject(p) })
                            }
                            val groupRows = byProjectRows[p.key].orEmpty()
                            if (projectTransition == null) {
                                if (open) rows(groupRows)
                            } else if (open || p.key !in projectTransition.currentState) {
                                // Keep exiting rows in the lazy list only while their group is transitioning.
                                items(groupRows, key = { it.session.key }) { row ->
                                    projectTransition.AnimatedVisibility(
                                        visible = { p.key !in it },
                                        modifier = motion.item(this),
                                        enter = shelfEnter(motion),
                                        exit = shelfExit(motion),
                                    ) {
                                        rowContent(row, Modifier, open)
                                    }
                                }
                            }
                        }
                        rows(byProjectRows[null].orEmpty())
                    }
                    else -> {
                        rows(pinned)
                        if (pinned.isNotEmpty() && active.isNotEmpty()) item(key = "pinned-divider") {
                            Box(Modifier.fillMaxWidth().padding(horizontal = 8.dp).height(1.dp).background(K.border))
                        }
                        rows(active)
                    }
                }
            }

            if (!searching) {
                if (showWorking) {
                    val listState = rememberLazyListState()
                    val started = working.firstNotNullOfOrNull { it.session.workingSince }
                    val elapsed = started?.takeIf { expandedMode }?.let { compactDuration(now.value - it).format(context) }
                    val label = elapsed?.let { stringResource(R.string.sb_sidebar_working_elapsed, it) } ?: stringResource(R.string.j_working)
                    ShelfHeader(label, working.size, workingOpen, !presentation.moving, presentation, animateShelves, first = true,
                        working = true, angle = angle, asking = displayed.asking) { toggleShelf(SidebarShelf.Working, !workingOpen) }
                    ShelfBody(workingOpen, animateShelves) {
                        ShelfRows(working, {
                            lerp(railLimit.value, workingLimit.value, smoothstep(0.3f, 0.8f, presentation.fraction))
                        }, listState, presentation, workingOpen, rowContent)
                    }
                }
                if (showSnoozed) {
                    val listState = rememberLazyListState()
                    ScaledShelf(presentation) {
                        ShelfHeader(stringResource(R.string.sb_snoozed_shelf), snoozed.size, snoozedOpen, atRest, presentation, animateShelves,
                            first = !showWorking) {
                            toggleShelf(SidebarShelf.Snoozed, !snoozedOpen)
                        }
                        ShelfBody(snoozedOpen, animateShelves) {
                            ShelfRows(snoozed, { snoozedLimit.value }, listState, presentation, snoozedOpen && atRest, rowContent)
                        }
                    }
                }
                if (showSettled) {
                    val listState = rememberLazyListState()
                    ScaledShelf(presentation) {
                        ShelfHeader(stringResource(R.string.sb_settled_shelf), settled.size, settledOpen, atRest, presentation, animateShelves,
                            first = !showWorking && !showSnoozed) {
                            toggleShelf(SidebarShelf.Settled, !settledOpen)
                        }
                        ShelfBody(settledOpen, animateShelves) {
                            val visible = remember(settled, settledLimit) { settled.take(settledLimit) }
                            val enabled = settledOpen && atRest
                            ShelfRows(visible, { settledLimitHeight.value }, listState, presentation, enabled, rowContent) {
                                if (settled.size > settledLimit) item("settled-more") {
                                    val count = minOf(25, settled.size - settledLimit)
                                    ShelfPageButton(pluralStringResource(R.plurals.sb_sidebar_show_more, count, count), enabled) { settledLimit += 25 }
                                }
                                if (settledLimit > 10) item("settled-less") {
                                    ShelfPageButton(stringResource(R.string.sb_sidebar_show_less), enabled) { settledLimit = 10 }
                                }
                            }
                        }
                    }
                }
            }

            if (atRest) result?.let { feedback ->
                SidebarResultStrip(feedback, onDismiss = { result = null }, onUndo = { result = null })
            }
            val footerHeight = FooterHeightDp.dp
            Row(Modifier.fillMaxWidth().height(footerHeight), verticalAlignment = Alignment.CenterVertically) {
                ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread), { onNewThread(null) },
                    width = RailWidthDp.dp, height = footerHeight, ink = 20.dp)
                Row(Modifier.weight(1f).then(expandedControls)
                    .then(if (atRest) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() })) {
                    // The add button is centered in the rail with 4dp beside it. The same margin here spaces all four evenly.
                    @Composable
                    fun action(icon: ImageVector, label: Int, onClick: () -> Unit) =
                        Box(Modifier.weight(1f).padding(end = 4.dp), contentAlignment = Alignment.CenterEnd) {
                            ChromeButton(icon, stringResource(label), onClick.takeIf { atRest }, width = 48.dp, height = footerHeight, ink = 20.dp)
                        }
                    action(Icons.Default.CreateNewFolder, R.string.sb_add_project) {
                        if (usableCores.isEmpty()) onMachines() else addingProject = true
                    }
                    action(Icons.Default.Archive, R.string.sb_archived_threads, onArchived)
                    action(Icons.Default.SettingsIcon, R.string.sb_settings, onSettings)
                }
            }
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
    if (addingProject) AddProjectSheet(app.hub, usableCores, onDismiss = { addingProject = false }) { _, folder ->
        addingProject = false
        val name = folderName(folder)
        result = SidebarResult(resources.getString(R.string.sb_project_added, name))
    }
    projects.firstOrNull { it.key == projectHomeKey }?.let { project ->
        ProjectHomeSheet(project, choosingBinding, wording, activeCores, onDismiss = { projectHomeKey = null }, onLaunch = { binding ->
            projectHomeKey = null
            onNewThread(binding)
        }, onFilter = { projectHomeKey = null; setFilter(project) }, onMachines = {
            projectHomeKey = null
            onMachines()
        })
    }
    renameProject?.let { project ->
        RenameDialog(project.name, onDismiss = { renameProject = null }, title = stringResource(R.string.sb_rename_project)) { name ->
            renameProject = null
            if (name != null && name != project.name) scope.launch {
                try {
                    app.hub.renameProject(project, name)
                    result = SidebarResult(resources.getString(R.string.sb_project_renamed))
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
private fun ProjectFilterOption(name: String, active: Boolean, detail: String? = null, onClick: () -> Unit) {
    DropdownMenuItem(
        text = {
            Column {
                Text(name, color = K.fg, fontSize = 14.sp, fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal)
                if (detail != null) Text(detail, color = K.muted, fontSize = 12.sp)
            }
        },
        modifier = Modifier.heightIn(min = 48.dp).background(if (active) K.selected else K.popover).semantics { selected = active },
        leadingIcon = {
            Box(Modifier.size(18.dp)) {
                if (active) Icon(Icons.Default.Check, null, tint = K.accentText, modifier = Modifier.fillMaxSize())
            }
        },
        onClick = onClick,
    )
}

/** Why no machine can list its threads. */
@StringRes
internal fun noCoreLabel(machines: List<ConnStatus>): Int {
    val online = machines.filterIsInstance<ConnStatus.Online>()
    return when {
        online.isEmpty() -> R.string.sb_no_machine
        online.any { it.info.keepd.available } -> R.string.mc_connecting // Its threads are still loading.
        else -> R.string.sb_no_keep
    }
}

@Composable
private fun InboxEmpty(label: Int, actionLabel: Int, modifier: Modifier, detail: Int? = null, action: () -> Unit) {
    Column(modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 24.dp)) {
        Text(stringResource(label), color = K.fg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold,
            modifier = Modifier.semantics { heading() })
        if (detail != null) Text(stringResource(detail), color = K.muted, fontSize = 14.sp, modifier = Modifier.padding(top = 4.dp))
        Spacer(Modifier.height(16.dp))
        KButton(stringResource(actionLabel), action)
    }
}

private const val FooterHeightDp = 48
private const val ShelfHeaderDp = 48

private fun shelfEnter(motion: KeepMotion) =
    expandVertically(motion.spatial(), expandFrom = Alignment.Top) + fadeIn(motion.timing(220))

private fun shelfExit(motion: KeepMotion) =
    shrinkVertically(motion.spatial(), shrinkTowards = Alignment.Top) + fadeOut(motion.timing(200))

@Composable
private fun ShelfBody(open: Boolean, animate: Boolean, content: @Composable () -> Unit) {
    if (animate) {
        val motion = LocalKeepMotion.current
        AnimatedVisibility(open, enter = shelfEnter(motion), exit = shelfExit(motion)) { content() }
    } else if (open) content()
}

@Composable
private fun SidebarChevron(open: Boolean, animate: Boolean, modifier: Modifier) {
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val target = if (!open) 0f else if (rtl) -90f else 90f
    val rotation = if (animate) {
        animateFloatAsState(target, LocalKeepMotion.current.spatial(), label = "Sidebar chevron")
    } else null
    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = K.muted,
        modifier = modifier.graphicsLayer { rotationZ = rotation?.value ?: target })
}

@Composable
private fun ShelfHeader(
    label: String, count: Int, open: Boolean, enabled: Boolean, presentation: SidebarPresentation, animate: Boolean,
    first: Boolean, working: Boolean = false, angle: State<Float>? = null, asking: ThreadMark? = null, toggle: () -> Unit,
) {
    val state = stringResource(if (open) R.string.sb_expanded else R.string.sb_collapsed)
    // The shelf can be closed or scrolled, so its header also names the request inside.
    val description = listOfNotNull(stringResource(R.string.sb_sidebar_shelf_count, label, count), asking?.attentionWord()).joinToString(" · ")
    Row(Modifier.fillMaxWidth().height(ShelfHeaderDp.dp)
        .drawBehind { if (first) drawRect(K.border, size = size.copy(height = 1.dp.toPx())) }
        .keepClickable(enabled = enabled, immediate = true, onClick = toggle).semantics {
            contentDescription = description
            stateDescription = state
            if (!enabled) hideFromAccessibility()
        }, verticalAlignment = Alignment.CenterVertically) {
        if (working) Row(Modifier.width(RailWidthDp.dp).clearAndSetSemantics {},
            horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically) {
            if (asking == null) WorkingArc(angle, Modifier.size(14.dp), sweep = 270f) else ThreadStateBadge(asking)
            SidebarText(if (count > 99) "99+" else count.toString(), asking?.wordColor() ?: K.muted, 12.sp,
                weight = if (asking == null) FontWeight.Medium else FontWeight.SemiBold, tabular = true)
        } else Spacer(Modifier.width(RailWidthDp.dp))
        Row(Modifier.weight(1f).padding(end = 12.dp).clearAndSetSemantics {}
            .graphicsLayer { alpha = smoothstep(0.30f, 0.80f, presentation.fraction) },
            horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
            SidebarText(label, K.muted, 13.sp, Modifier.weight(1f), weight = FontWeight.Medium, tabular = true)
            // The working count is already beside the mark, where the rail shows it.
            if (!working) SidebarText(count.toString(), K.muted, 12.sp, tabular = true)
            else if (asking != null) SidebarText(asking.attentionWord().orEmpty(), asking.wordColor(), 12.sp, weight = FontWeight.Medium)
            SidebarChevron(open, animate, Modifier.size(18.dp))
        }
    }
}

@Composable
private fun ScaledShelf(presentation: SidebarPresentation, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.clipToBounds().layout { child, constraints ->
        val shelf = child.measure(constraints.copy(minHeight = 0))
        val scale = smoothstep(0.3f, 0.8f, presentation.fraction)
        layout(shelf.width, (shelf.height * scale).roundToInt()) { shelf.place(0, 0) }
    }, content = content)
}

@Composable
private fun ShelfRows(
    rows: List<SidebarRow>, limit: () -> Dp, state: LazyListState, presentation: SidebarPresentation, enabled: Boolean,
    rowContent: @Composable (SidebarRow, Modifier, Boolean) -> Unit,
    footer: LazyListScope.() -> Unit = {},
) {
    val motion = LocalKeepMotion.current
    LazyColumn(Modifier.fillMaxWidth().layout { child, constraints ->
        // Read here, so that a moving sidebar measures the shelf again without composing it.
        val rows = child.measure(constraints.copy(minHeight = 0, maxHeight = minOf(constraints.maxHeight, limit().roundToPx())))
        layout(rows.width, rows.height) { rows.place(0, 0) }
    }.then(if (enabled) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() }),
        state = state, userScrollEnabled = enabled) {
        items(rows, key = { it.session.key }) { row ->
            rowContent(row, if (presentation.dragging) Modifier else motion.item(this), enabled)
        }
        footer()
    }
}

@Composable
private fun ShelfPageButton(label: String, enabled: Boolean, action: () -> Unit) {
    Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).keepClickable(enabled = enabled, immediate = true, onClick = action)
        .padding(start = RailWidthDp.dp), contentAlignment = Alignment.CenterStart) {
        SidebarText(label, K.accentText, 14.sp, weight = FontWeight.Medium)
    }
}

@Composable
private fun ProjectHeading(project: UnifiedProject, name: String, app: KeepApp, settings: Settings,
    activeCores: Set<String>, open: Boolean, animate: Boolean, enabled: Boolean, onToggle: () -> Unit,
    onMenu: () -> Unit, onLaunch: () -> Unit) {
    val toggle = stringResource(if (open) R.string.sb_collapse_project else R.string.sb_expand_project, name)
    val state = stringResource(if (open) R.string.sb_expanded else R.string.sb_collapsed)
    Row(Modifier.fillMaxWidth()
        .then(if (enabled) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() }),
        verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f).heightIn(min = 48.dp)
            .semantics { onClick(toggle) { onToggle(); true }; stateDescription = state }
            .keepClickable(enabled = enabled, onClick = onToggle).padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically) {
            // 8 + 16 + 4 + 20 + 8 is the rail's width, so that the name lines up with the titles below it.
            SidebarChevron(open, animate, Modifier.size(16.dp))
            Spacer(Modifier.width(4.dp))
            ProjectMark(project, name, settings, app.hub, activeCores)
            Spacer(Modifier.width(8.dp))
            SidebarText(name, size = 13.sp, weight = FontWeight.SemiBold, maxLines = 2)
        }
        ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread_in, name), onLaunch.takeIf { enabled },
            width = 48.dp, height = 48.dp, ink = 18.dp)
        if (!project.isScratch) ChromeButton(Icons.Default.MoreVert, stringResource(R.string.sb_project_actions_named, name),
            onMenu.takeIf { enabled }, width = 48.dp, height = 48.dp, ink = 18.dp)
    }
}

@Composable
internal fun rememberSidebarClock(seconds: Boolean, running: Boolean = true) = produceState(System.currentTimeMillis(), seconds, running) {
    while (running) {
        val now = System.currentTimeMillis()
        value = now
        val step = if (seconds) 1_000L else 15_000L
        delay(step - now % step)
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
            ThreadAction.PIN -> ThreadAction.UNPIN.takeIf { s.shelf == Shelf.ACTIVE }
            ThreadAction.UNPIN -> ThreadAction.PIN
            ThreadAction.ARCHIVE -> ThreadAction.RESTORE
            else -> null
        }
        SidebarResult(context.getString(action.result), inverse?.let { s to it })
    }

@Composable
internal fun SidebarResultStrip(result: SidebarResult, onDismiss: () -> Unit, onUndo: () -> Unit) {
    val accessibility = androidx.compose.ui.platform.LocalAccessibilityManager.current
    LaunchedEffect(result) {
        if (!result.error && result.undo == null) {
            delay(accessibility?.calculateRecommendedTimeoutMillis(5000L, containsText = true, containsControls = true) ?: 5000L)
            onDismiss()
        }
    }
    Row(Modifier.fillMaxWidth().padding(4.dp).background(if (result.error) K.errorSurface else K.raised, KShape.control).padding(start = 12.dp)
        .semantics { liveRegion = LiveRegionMode.Polite }, verticalAlignment = Alignment.CenterVertically) {
        SidebarText(result.message, if (result.error) K.error else K.fg, 13.sp,
            Modifier.weight(1f).padding(vertical = 8.dp), maxLines = 3)
        if (result.undo != null) KButton(stringResource(R.string.sb_undo), onUndo, tone = Tone.Quiet)
        KIcon(Icons.Default.Close, stringResource(R.string.sb_dismiss), onDismiss, target = 48.dp)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProjectHomeSheet(
    project: UnifiedProject,
    forLaunch: Boolean,
    wording: ListWording,
    activeCores: Set<String>,
    onDismiss: () -> Unit,
    onLaunch: (Project) -> Unit,
    onFilter: () -> Unit,
    onMachines: () -> Unit,
) {
    val name = wording.projectName(project)
    ThreadSheet(onDismiss) {
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 24.dp)) {
            Text(stringResource(if (forLaunch) R.string.sb_new_thread_in else R.string.sb_project_home_named, name),
                color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.semantics { heading() })
            project.remoteSlug?.let { SidebarText(it, K.muted, 13.sp, Modifier.padding(top = 4.dp)) }
            Spacer(Modifier.height(12.dp))
            if (!forLaunch) {
                KButton(stringResource(R.string.sb_filter), onFilter, icon = Icons.Default.FilterList)
                Spacer(Modifier.height(12.dp))
            }
            for (binding in project.bindings) {
                val online = binding.coreId in activeCores
                Divider()
                Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(binding.machineName, color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                        Text(binding.folder.ifBlank { stringResource(R.string.sb_folder_unavailable) },
                            color = K.muted, fontSize = 12.sp, fontFamily = Mono)
                        if (!online) Text(stringResource(R.string.sb_machine_unavailable), color = K.attentionWord, fontSize = 12.sp)
                    }
                    if (online && (binding.isScratch || binding.folder.isNotBlank())) {
                        KIcon(Icons.Default.Add, stringResource(R.string.sb_new_on_machine, binding.machineName),
                            { onLaunch(binding) }, tint = K.fg, target = 48.dp)
                    }
                }
            }
            if (project.bindings.any { it.coreId !in activeCores }) {
                KButton(stringResource(R.string.sb_machines), onMachines, tone = Tone.Quiet)
            }
        }
    }
}

