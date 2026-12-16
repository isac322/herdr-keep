package io.github.isac322.keep.ui

import android.content.Context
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
import androidx.compose.material.icons.automirrored.filled.ArrowBack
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
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.layout.layout
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.*
import io.github.isac322.keep.diag.Diag
import io.github.isac322.keep.ui.sidebar.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

@Composable
internal fun InboxScreen(
    app: KeepApp, state: HubState, data: ThreadListData, buckets: SidebarBuckets<SidebarRow>, assets: SidebarAssets,
    settings: Settings, machineTags: MachineTags, presentation: SidebarPresentation, selected: String?, wide: Boolean,
    requestSearch: Int, onExpanded: (Boolean) -> Unit,
    onOpen: (Session) -> Unit, onActions: (Session) -> Unit, onNewThread: (Project?) -> Unit,
    onMachines: () -> Unit, onSettings: () -> Unit, onArchived: () -> Unit,
) {
    val context = LocalContext.current
    val wording = rememberSidebarWording()
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val requester = remember { FocusRequester() }
    val query = rememberTextFieldState()
    val queryText = query.text.toString().trim()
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
    val projects = data.catalog.projects
    val atRest = presentation.expandedAtRest
    var expandedMode by remember { mutableStateOf(atRest) }
    SideEffect { if (!presentation.moving) expandedMode = atRest }

    // Hold what was already on screen, including if a daemon update arrives in the down frame.
    var lastIdleBuckets by remember { mutableStateOf(buckets) }
    val ordered = if (presentation.pointerDown) lastIdleBuckets else buckets
    SideEffect { if (!presentation.pointerDown) lastIdleBuckets = buckets }
    val filterKey = settings.projectFilter?.let { data.catalog.aliases[it] ?: it }.takeIf { expandedMode }
    val filter = projects.firstOrNull { it.key == filterKey }
    val displayed = remember(ordered, filter) {
        if (filter == null) ordered else ordered.copy(
            pinned = ordered.pinned.filter { it.project?.key == filter.key },
            active = ordered.active.filter { it.project?.key == filter.key },
            working = ordered.working.filter { it.project?.key == filter.key },
            snoozed = ordered.snoozed.filter { it.project?.key == filter.key },
            settled = ordered.settled.filter { it.project?.key == filter.key },
        )
    }
    val pinned = displayed.pinned
    val active = displayed.active
    val working = displayed.working
    val snoozed = displayed.snoozed
    val settled = displayed.settled
    val searching = expandedMode && queryText.isNotEmpty()
    val byProject = expandedMode && settings.boringSidebarEnabled && !searching
    val locked = usableCores.isEmpty() && state.machines.any { it.snap.status == ConnStatus.KeyLocked }
    val matches = remember(displayed, queryText, searching) {
        if (!searching) emptyList() else rankSidebarRows(pinned + active + working + snoozed + settled, queryText)
    }
    val byProjectRows = remember(displayed, byProject) {
        if (byProject) (pinned + active + working + snoozed).groupBy { it.project?.key } else emptyMap()
    }
    val hasWorking = working.isNotEmpty() || pinned.any { it.session.working }
    val angle = rememberWorkingAngle(hasWorking && (wide || expandedMode || presentation.moving))
    val now = rememberSidebarClock(seconds = false, running = expandedMode && hasWorking)
    val motion = LocalKeepMotion.current
    val animateShelves = !motion.reduced && !presentation.moving
    val projectTransition = if (byProject && animateShelves) {
        updateTransition(settings.collapsedProjectKeys, label = "Project groups")
    } else null
    val rowContent: @Composable (SidebarRow, Modifier, Boolean) -> Unit = { row, modifier, enabled ->
        val started = row.session.workingSince
        val elapsed = if (row.session.working && started != null && expandedMode) compactDuration(now.value - started).format(context) else null
        val status = elapsed?.let { stringResource(R.string.sb_sidebar_working_elapsed, it) }
        SidebarThreadRow(row, row.session.key == selected, assets, settings, app.hub,
            onOpen = { focus.clearFocus(); keyboard?.hide(); onOpen(row.session) },
            onActions = { onActions(row.session) },
            modifier = modifier, enabled = enabled, presentation = presentation, angle = angle,
            machineTag = machineTags.of(row.session), workingLabel = status)
    }
    fun setFilter(project: UnifiedProject?) = app.store.updateSettings { it.copy(projectFilter = project?.key) }
    fun toggleShelf(shelf: SidebarShelf, open: Boolean) {
        val key = shelf.setting
        app.store.updateSettings { s ->
            s.copy(collapsedShelves = if (open) s.collapsedShelves - key else s.collapsedShelves + key)
        }
        Diag.event("sidebar.shelf", "shelf" to key, "open" to open)
    }
    fun showProject(project: UnifiedProject, choosing: Boolean = false) {
        choosingBinding = choosing
        projectHomeKey = project.key
    }
    fun launchProject(project: UnifiedProject) {
        val choices = project.bindings.filter { it.coreId in activeCores && (it.isScratch || it.folder.isNotBlank()) }
        if (choices.size == 1 || project.isScratch && choices.isNotEmpty()) onNewThread(choices.first())
        else if (choices.isNotEmpty()) showProject(project, choosing = true)
    }
    LaunchedEffect(atRest, requestSearch) {
        if (atRest && requestSearch != handledSearch) {
            handledSearch = requestSearch
            requester.requestFocus()
            keyboard?.show()
        }
    }
    LaunchedEffect(atRest, presentation.moving) {
        if (!presentation.moving && !atRest) {
            query.clearText()
            filtering = false
        }
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val showWorking = working.isNotEmpty() && !byProject
        val showSnoozed = snoozed.isNotEmpty() && !byProject
        val showSettled = settled.isNotEmpty()
        val workingOpen = showWorking && SidebarShelf.Working.setting !in settings.collapsedShelves
        val snoozedOpen = showSnoozed && SidebarShelf.Snoozed.setting !in settings.collapsedShelves
        val settledOpen = showSettled && SidebarShelf.Settled.setting !in settings.collapsedShelves
        val headerHeight = (if (showWorking) 40 else 0) + (if (showSnoozed) 40 else 0) + (if (showSettled) 40 else 0)
        val openShelves = ((if (workingOpen) 1 else 0) + (if (snoozedOpen) 1 else 0) +
            (if (settledOpen) 1 else 0)).coerceAtLeast(1)
        val shelfTargetLimit = ((maxHeight - (44 + FooterHeightDp + headerHeight + 56).dp) / openShelves).coerceAtLeast(0.dp)
        val shelfLimit = if (animateShelves) {
            animateDpAsState(shelfTargetLimit, motion.spatial(), label = "Dock shelf limit")
        } else rememberUpdatedState(shelfTargetLimit)
        val expandedControls = Modifier.graphicsLayer { alpha = smoothstep(0.3f, 0.8f, presentation.fraction) }

        Column(Modifier.fillMaxSize()) {
            Row(Modifier.fillMaxWidth().height(44.dp), verticalAlignment = Alignment.CenterVertically) {
                ChromeButton(if (atRest) Icons.Default.FirstPage else Icons.AutoMirrored.Filled.LastPage,
                    stringResource(if (atRest) R.string.sb_sidebar_collapse else R.string.sb_sidebar_expand),
                    { onExpanded(!atRest) }, width = RailWidthDp.dp,
                )
                val searchLabel = stringResource(R.string.j_search_threads)
                Row(Modifier.weight(1f).then(expandedControls).height(32.dp).background(K.input),
                    verticalAlignment = Alignment.CenterVertically) {
                    BasicTextField(query, modifier = Modifier.weight(1f).focusRequester(requester)
                        .padding(horizontal = 6.dp).semantics { if (atRest) contentDescription = searchLabel else hideFromAccessibility() },
                        enabled = atRest, textStyle = TextStyle(color = K.fg, fontSize = 13.sp), cursorBrush = SolidColor(K.ring),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
                        onKeyboardAction = {
                            matches.firstOrNull()?.let { row -> focus.clearFocus(); keyboard?.hide(); onOpen(row.session) }
                        }, lineLimits = TextFieldLineLimits.SingleLine,
                        decorator = { inner -> Box { if (query.text.isEmpty()) SidebarText(searchLabel, K.muted); inner() } })
                    if (queryText.isNotEmpty()) ChromeButton(Icons.Default.Close, stringResource(R.string.sb_clear_search),
                        { query.clearText() }.takeIf { atRest }, width = 32.dp, height = 32.dp, ink = 14.dp)
                }
                Box(expandedControls) {
                    ChromeButton(Icons.Default.FilterList, stringResource(R.string.sb_filter), { filtering = true }.takeIf { atRest },
                        tint = if (filter != null) K.accentText else K.muted)
                    DropdownMenu(filtering, { filtering = false }, shape = RectangleShape, containerColor = K.popover) {
                        DropdownMenuItem(text = { SidebarText(stringResource(R.string.j_clear_project_filter)) },
                            onClick = { setFilter(null); filtering = false })
                        HorizontalDivider(color = K.border)
                        for (project in projects) DropdownMenuItem(
                            text = { SidebarText(wording.projectName(project), if (filter == project) K.accentText else K.fg) },
                            onClick = { setFilter(project); filtering = false },
                        )
                    }
                }
            }

            fun LazyListScope.rows(rows: List<SidebarRow>) {
                items(rows, key = { it.session.key }) { row ->
                    rowContent(row, if (presentation.dragging) Modifier else motion.item(this), true)
                }
            }
            LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
                if (expandedMode && !searching) {
                    when {
                        locked -> item("inbox-locked") {
                            KButton(stringResource(R.string.j_locked_unlock), app.hub::unlockKey,
                                Modifier.padding(start = RailWidthDp.dp, top = 12.dp), tone = Tone.Quiet)
                        }
                        usableCores.isEmpty() -> item("inbox-no-machine") {
                            InboxEmpty(R.string.sb_no_machine, R.string.sb_machines, onMachines)
                        }
                        pinned.isEmpty() && active.isEmpty() && working.isEmpty() && snoozed.isEmpty() && settled.isEmpty() ->
                            item("inbox-empty") { InboxEmpty(R.string.sb_sidebar_nothing, R.string.sb_new_thread) { onNewThread(null) } }
                    }
                }
                when {
                    searching -> {
                        rows(matches)
                        if (matches.isEmpty()) item("inbox-search-empty") {
                            InboxEmpty(R.string.j_no_matches, R.string.sb_clear_search) { query.clearText() }
                        }
                    }
                    byProject -> {
                        for (p in projects) {
                            if (filter != null && p != filter) continue
                            val open = p.key !in settings.collapsedProjectKeys
                            item(key = "project:" + p.key) {
                                ProjectHeading(p, wording.projectName(p), app, settings, open, animateShelves, atRest,
                                    canLaunch = p.bindings.any { it.coreId in activeCores && (it.isScratch || it.folder.isNotBlank()) },
                                    onToggle = {
                                        app.store.updateSettings { s ->
                                            s.copy(collapsedProjectKeys = if (open) s.collapsedProjectKeys + p.key else s.collapsedProjectKeys - p.key)
                                        }
                                        Diag.event("sidebar.shelf", "shelf" to "project", "open" to !open)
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
                if (expandedMode && !searching) {
                    result?.let { feedback ->
                        item("inbox-result") {
                            SidebarResultStrip(feedback, onDismiss = { result = null }, onUndo = { result = null })
                        }
                    }
                }
            }

            if (!searching) {
                if (showWorking) {
                    val listState = rememberLazyListState()
                    val started = working.first().session.workingSince
                    val elapsed = started?.takeIf { expandedMode }?.let { compactDuration(now.value - it).format(context) }
                    val label = elapsed?.let { stringResource(R.string.sb_sidebar_working_elapsed, it) } ?: stringResource(R.string.j_working)
                    ShelfHeader(label, working.size, workingOpen, !presentation.moving, presentation, animateShelves,
                        working = true, angle = angle) { toggleShelf(SidebarShelf.Working, !workingOpen) }
                    ShelfBody(workingOpen, animateShelves) {
                        ShelfRows(working, minOf(168.dp, shelfLimit.value), listState, presentation, workingOpen, rowContent)
                    }
                }
                if (showSnoozed) {
                    val listState = rememberLazyListState()
                    ScaledShelf(presentation) {
                        ShelfHeader(stringResource(R.string.sb_snoozed_shelf), snoozed.size, snoozedOpen, atRest, presentation, animateShelves) {
                            toggleShelf(SidebarShelf.Snoozed, !snoozedOpen)
                        }
                        ShelfBody(snoozedOpen, animateShelves) {
                            ShelfRows(snoozed, minOf(224.dp, shelfLimit.value), listState, presentation, snoozedOpen && atRest, rowContent)
                        }
                    }
                }
                if (showSettled) {
                    val listState = rememberLazyListState()
                    ScaledShelf(presentation) {
                        ShelfHeader(stringResource(R.string.sb_settled_shelf), settled.size, settledOpen, atRest, presentation, animateShelves) {
                            toggleShelf(SidebarShelf.Settled, !settledOpen)
                        }
                        ShelfBody(settledOpen, animateShelves) {
                            val visible = remember(settled, settledLimit) { settled.take(settledLimit) }
                            val enabled = settledOpen && atRest
                            ShelfRows(visible, minOf(224.dp, shelfLimit.value), listState, presentation, enabled, rowContent) {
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

            val footerHeight = FooterHeightDp.dp
            Row(Modifier.fillMaxWidth().height(footerHeight), verticalAlignment = Alignment.CenterVertically) {
                ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread), { onNewThread(null) },
                    width = RailWidthDp.dp, height = footerHeight)
                Row(Modifier.weight(1f).then(expandedControls)
                    .then(if (atRest) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() }),
                    horizontalArrangement = Arrangement.SpaceEvenly) {
                    ChromeButton(Icons.Default.CreateNewFolder, stringResource(R.string.sb_add_project),
                        { addingProject = true }.takeIf { atRest }, width = 48.dp, height = footerHeight)
                    ChromeButton(Icons.Default.Archive, stringResource(R.string.sb_archived_threads),
                        onArchived.takeIf { atRest }, width = 48.dp, height = footerHeight)
                    ChromeButton(Icons.Default.SettingsIcon, stringResource(R.string.sb_settings),
                        onSettings.takeIf { atRest }, width = 48.dp, height = footerHeight)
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
private fun InboxEmpty(label: Int, actionLabel: Int, action: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(start = RailWidthDp.dp, end = 8.dp, top = 12.dp)) {
        SidebarText(stringResource(label), K.muted, maxLines = 2)
        KButton(stringResource(actionLabel), action, tone = Tone.Quiet)
    }
}

private const val FooterHeightDp = 48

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
private fun SidebarChevron(open: Boolean, animate: Boolean, modifier: Modifier, label: String? = null) {
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val target = if (!open) 0f else if (rtl) -90f else 90f
    val rotation = if (animate) {
        animateFloatAsState(target, LocalKeepMotion.current.spatial(), label = "Sidebar chevron")
    } else null
    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, label, tint = K.muted,
        modifier = modifier.graphicsLayer { rotationZ = rotation?.value ?: target })
}

@Composable
private fun ShelfHeader(
    label: String, count: Int, open: Boolean, enabled: Boolean, presentation: SidebarPresentation, animate: Boolean,
    working: Boolean = false, angle: State<Float>? = null, toggle: () -> Unit,
) {
    val state = stringResource(if (open) R.string.sb_expanded else R.string.sb_collapsed)
    val description = stringResource(R.string.sb_sidebar_shelf_count, label, count)
    Row(Modifier.fillMaxWidth().height(40.dp).background(K.raised)
        .keepClickable(enabled = enabled, immediate = true, onClick = toggle).semantics {
            contentDescription = description
            stateDescription = state
            if (!enabled) hideFromAccessibility()
        }, verticalAlignment = Alignment.CenterVertically) {
        if (working) Row(Modifier.width(RailWidthDp.dp).clearAndSetSemantics {},
            horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically) {
            WorkingArc(angle, Modifier.size(14.dp), sweep = 270f)
            SidebarText(if (count > 99) "99+" else count.toString(), K.fg, 12.sp)
        } else Spacer(Modifier.width(RailWidthDp.dp))
        Row(Modifier.weight(1f).padding(end = 8.dp).clearAndSetSemantics {}
            .graphicsLayer { alpha = smoothstep(0.30f, 0.80f, presentation.fraction) },
            verticalAlignment = Alignment.CenterVertically) {
            SidebarText(label, K.fg, 13.sp, Modifier.weight(1f), weight = FontWeight.Medium)
            SidebarText(count.toString(), K.muted, 12.sp)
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
    rows: List<SidebarRow>, limit: Dp, state: LazyListState, presentation: SidebarPresentation, enabled: Boolean,
    rowContent: @Composable (SidebarRow, Modifier, Boolean) -> Unit,
    footer: LazyListScope.() -> Unit = {},
) {
    val motion = LocalKeepMotion.current
    LazyColumn(Modifier.fillMaxWidth().heightIn(max = limit)
        .then(if (enabled) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() }),
        state = state, userScrollEnabled = enabled) {
        items(rows, key = { it.session.key }) { row ->
            rowContent(row, if (presentation.dragging) Modifier else motion.item(this), enabled)
        }
        footer()
    }
}

@Composable
private fun ShelfPageButton(label: String, enabled: Boolean, action: () -> Unit) {
    Box(Modifier.fillMaxWidth().height(44.dp).keepClickable(enabled = enabled, immediate = true, onClick = action)
        .padding(start = RailWidthDp.dp), contentAlignment = Alignment.CenterStart) {
        SidebarText(label, K.accentText)
    }
}

@Composable
private fun ProjectHeading(project: UnifiedProject, name: String, app: KeepApp, settings: Settings,
    open: Boolean, animate: Boolean, enabled: Boolean, canLaunch: Boolean, onToggle: () -> Unit,
    onMenu: () -> Unit, onLaunch: () -> Unit) {
    val toggle = stringResource(if (open) R.string.sb_collapse_project else R.string.sb_expand_project, name)
    Row(Modifier.fillMaxWidth().height(44.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(28.dp, 44.dp).keepClickable(enabled = enabled, bounded = false, onClick = onToggle),
            contentAlignment = Alignment.Center) {
            SidebarChevron(open, animate, Modifier.size(14.dp), toggle)
        }
        Row(Modifier.weight(1f).fillMaxHeight().keepClickable(enabled = enabled, onClick = onToggle),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            ProjectMark(project, name, settings, app.hub, size = 16.dp)
            SidebarText(name, size = 13.sp, weight = FontWeight.Medium)
        }
        ChromeButton(Icons.Default.Add, stringResource(R.string.sb_new_thread_in, name), onLaunch.takeIf { canLaunch }, width = 34.dp, ink = 16.dp)
        if (!project.isScratch) ChromeButton(Icons.Default.MoreVert, stringResource(R.string.sb_project_actions), onMenu, width = 34.dp, ink = 16.dp)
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
                        Row(motion.item(this).fillMaxWidth().heightIn(min = 48.dp).keepClickable(enabled = !saving) {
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
