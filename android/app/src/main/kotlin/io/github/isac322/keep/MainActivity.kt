package io.github.isac322.keep

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.fragment.app.FragmentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.SnackbarDuration
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.updateTransition
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.SnackbarResult
import androidx.compose.ui.platform.LocalContext
import io.github.isac322.keep.ui.*
import io.github.isac322.keep.ui.sidebar.*
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.Project
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.ui.EmphasizedAccelerate
import io.github.isac322.keep.ui.EmphasizedDecelerate
import io.github.isac322.keep.ui.FadeThroughInMillis
import io.github.isac322.keep.ui.FadeThroughOutMillis
import io.github.isac322.keep.ui.InboxScreen
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KeepTheme
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.MachinesScreen
import io.github.isac322.keep.ui.NewThreadSheet
import io.github.isac322.keep.ui.SessionScreen
import io.github.isac322.keep.ui.SettingsCategory
import io.github.isac322.keep.ui.SettingsScreen
import io.github.isac322.keep.ui.rememberKeepMotion
import io.github.isac322.keep.ui.rememberMachineTags
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

class MainActivity : FragmentActivity() {
    private val openRequest = MutableStateFlow<String?>(null)
    private var attachedLanguage = "system"

    override fun attachBaseContext(newBase: Context) {
        attachedLanguage = (newBase.applicationContext as KeepApp).store.settings.value.language
        super.attachBaseContext(LocaleSupport.wrap(newBase, attachedLanguage))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        WindowCompat.enableEdgeToEdge(window)
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) openRequest.value = threadLink(intent)
        val app = application as KeepApp
        setContent {
            val settings by app.store.settings.collectAsState()
            LaunchedEffect(settings.language) {
                if (Build.VERSION.SDK_INT < 33 && settings.language != attachedLanguage) recreate()
            }
            KeepTheme(settings) {
                val light = K.isLight
                LaunchedEffect(light) {
                    window.matchSystemBars(light)
                }
                Box(
                    Modifier.fillMaxSize().background(K.chrome)
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .imePadding(),
                ) {
                    KeepRoot(app, settings, openRequest)
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        threadLink(intent)?.let { openRequest.value = it }
    }

    companion object {
        const val EXTRA_SESSION = "session"

        /** Non-exported alias of this activity in the manifest. */
        const val THREAD_LINK = "io.github.isac322.keep.ThreadLink"

        /** The launcher entry is open to every app, so its extras don't count. */
        private fun threadLink(intent: Intent): String? =
            if (intent.component?.className == THREAD_LINK) intent.getStringExtra(EXTRA_SESSION) else null
    }
}

@Composable
private fun KeepRoot(app: KeepApp, settings: Settings, openRequest: MutableStateFlow<String?>) {
    val state by app.hub.state.collectAsState()
    val machines by app.store.machines.collectAsState()
    var settingsOpen by rememberSaveable { mutableStateOf(false) }
    var settingsCategory by rememberSaveable { mutableStateOf<SettingsCategory?>(null) }
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    var keyBarPreviewWidth by rememberSaveable { mutableStateOf<Float?>(null) }
    var newThread by remember { mutableStateOf(false) }
    var newThreadProject by remember { mutableStateOf<Project?>(null) }
    var listSearch by rememberSaveable { mutableIntStateOf(0) }
    var pendingDeletes by remember { mutableStateOf(emptySet<String>()) }
    var actionKey by rememberSaveable { mutableStateOf<String?>(null) }
    var childAddress by rememberSaveable { mutableStateOf<String?>(null) }
    val controls = remember { SessionActions() }
    var pendingOpen by rememberSaveable { mutableStateOf<String?>(null) }
    val screenState = rememberSaveableStateHolder()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val toast: (String) -> Unit = { msg -> scope.launch { snackbar.showSnackbar(msg) } }
    val startingThread = stringResource(R.string.ss_starting_thread)
    val undoLabel = stringResource(R.string.sb_undo)
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val motion = rememberKeepMotion()
    val context = LocalContext.current
    val assets = rememberSidebarAssets()
    val data = rememberThreadListData(state, settings, assets)
    val machineTags = rememberMachineTags(state, settings)
    val buckets = remember(data.live, pendingDeletes, settings.sidebarThreadSortOrder) {
        bucketThreads(data.live, pendingDeletes, settings.sidebarThreadSortOrder == "created_at", SidebarRow::session)
    }
    val available = remember(state.cores) { state.cores.filter { it.available }.mapTo(hashSetOf()) { it.coreId } }
    // Working threads whose helper needs an answer.
    val asking = remember(buckets) { buckets.working.count { threadMark(it.session).needsYou } }
    val attentionCount = remember(buckets) {
        asking > 0 || buckets.pinned.any { threadMark(it.session).needsYou || it.session.unread && !it.session.working } ||
            buckets.active.any { threadMark(it.session).needsYou || it.session.unread }
    }
    val ime = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    var undo by remember { mutableStateOf<Pair<io.github.isac322.keep.data.Session, ThreadAction>?>(null) }
    val dispatch = rememberThreadActions(app, settings, onDeleting = { pendingDeletes = pendingDeletes + it.key }) { s, action, error ->
        // The selected thread already shows the reason and the Resume action in place.
        if (action == ThreadAction.Unload && error == null && selected == s.key && !settingsOpen) {
            return@rememberThreadActions
        }
        val result = threadResult(context, s, action, error)
        if (action == ThreadAction.Delete && error != null) pendingDeletes = pendingDeletes - s.key
        if ((action == ThreadAction.Archive || action == ThreadAction.Delete) && error == null && selected == s.key) selected = null
        scope.launch {
            snackbar.currentSnackbarData?.dismiss()
            val response = snackbar.showSnackbar(
                result.message,
                actionLabel = result.undo?.let { undoLabel },
                withDismissAction = true,
                duration = SnackbarDuration.Long,
            )
            if (response == SnackbarResult.ActionPerformed) undo = result.undo
        }
    }
    LaunchedEffect(undo) { undo?.let { (s, action) -> undo = null; dispatch(s, action) } }
    LaunchedEffect(state.sessions) {
        if (pendingDeletes.isNotEmpty()) {
            pendingDeletes = pendingDeletes.filterTo(hashSetOf()) { key -> state.sessions.any { it.key == key } }
        }
    }

    fun expandList(expanded: Boolean) {
        if (app.store.settings.value.sidebarExpanded != expanded) app.store.updateSettings { it.copy(sidebarExpanded = expanded) }
    }
    fun searchList() {
        listSearch++
        expandList(true)
    }

    fun openSettings(category: SettingsCategory? = null, sessionWidth: Dp? = null) {
        focus.clearFocus(force = true)
        keyboard?.hide()
        settingsCategory = category
        keyBarPreviewWidth = sessionWidth?.value
        settingsOpen = true
    }

    CompositionLocalProvider(LocalKeepMotion provides motion) {
        BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
            val wide = maxWidth >= WideMinDp.dp
            val listOpen = settings.sidebarExpanded
            fun openThread(key: String, child: String? = null) {
                selected = key
                childAddress = child
                // On a narrow screen the list covers the thread.
                if (!wide) expandList(false)
            }
            val req by openRequest.collectAsState()
            LaunchedEffect(req) {
                req?.let {
                    openThread(it)
                    actionKey = null
                    settingsOpen = false
                    openRequest.value = null
                }
            }
            LaunchedEffect(pendingOpen, state.sessions) {
                val p = pendingOpen ?: return@LaunchedEffect
                if (state.sessions.any { it.key == p }) {
                    openThread(p)
                    pendingOpen = null
                }
            }
            val distance = with(LocalDensity.current) { 30.dp.roundToPx() } *
                if (LocalLayoutDirection.current == LayoutDirection.Ltr) 1 else -1
            val route = updateTransition(settingsOpen, label = "Keep route")
            val mainObscured = settingsOpen && route.currentState && !route.isRunning
            // Keep the terminal mounted and stationary; only the Settings scene and its cover move.
            Box(
                Modifier.fillMaxSize().layout { measurable, constraints ->
                    val main = measurable.measure(constraints)
                    layout(main.width, main.height) { if (!mainObscured) main.place(0, 0) }
                }.then(if (settingsOpen) Modifier.semantics { hideFromAccessibility() } else Modifier),
            ) {
                Box(Modifier.fillMaxSize()) {
                    val row = data.live.firstOrNull { it.session.key == selected }
                    val session = row?.session
                    val machine = state.machines.firstOrNull { it.entry.id == session?.connId }?.snap?.status
                    fun newThread(project: Project? = null) {
                        if (machines.isEmpty()) openSettings(SettingsCategory.Machines)
                        else { newThreadProject = project; newThread = true }
                    }
                    fun openActions(s: io.github.isac322.keep.data.Session) {
                        focus.clearFocus(force = true)
                        keyboard?.hide()
                        actionKey = s.key
                    }
                    val header: @Composable (@Composable () -> Unit, Boolean) -> Unit = { tabs, showTabs ->
                        SessionChrome(wide, row, assets, machine, session?.coreId in available,
                            buckets.needsFocus + asking, attentionCount, settings, listOpen, { expandList(!listOpen) }, ::searchList, { newThread() },
                            { action -> if (session != null) dispatch(session, action) }, { if (session != null) openActions(session) },
                            onReconnect = { session?.let {
                                if (machine == io.github.isac322.keep.data.ConnStatus.KeyUnavailable) app.hub.retryKeys()
                                else app.hub.conn(it.connId)?.verify()
                            } }, onUnlock = app.hub::unlockKey, onMachines = { openSettings(SettingsCategory.Machines) },
                            tabs = tabs, showTabs = showTabs, machineTag = session?.let(machineTags::of))
                    }
                    ThreadListFrame(
                        wide, listOpen, settings.sidebarWidthDp,
                        gesturesEnabled = !newThread && !settingsOpen && actionKey == null,
                        onOpened = ::expandList,
                        onResize = { width -> app.store.updateSettings { it.copy(sidebarWidthDp = width) } },
                        sidebar = { presentation ->
                            InboxScreen(app, state, data, buckets, assets, settings, machineTags, presentation, selected, wide, listSearch,
                                onExpanded = ::expandList,
                                onOpen = { openThread(it.key) },
                                onActions = ::openActions, onNewThread = ::newThread,
                                onMachines = { openSettings(SettingsCategory.Machines) }, onSettings = { openSettings() },
                                onArchived = { openSettings(SettingsCategory.Archived) })
                        },
                        session = {
                            if (session == null) {
                                Column(Modifier.fillMaxSize()) {
                                    header({}, false)
                                    if (machines.isEmpty()) {
                                        Box(Modifier.weight(1f).fillMaxWidth()) { MachinesScreen(app, onBack = null) }
                                    } else {
                                        Column(Modifier.verticalScroll(rememberScrollState())) {
                                            for (m in state.machines) {
                                                val status = m.snap.status
                                                if (status is ConnStatus.Online || status == ConnStatus.Connecting) continue
                                                ConnectionLine(
                                                    m.entry.label, status,
                                                    onReconnect = {
                                                        if (status == ConnStatus.KeyUnavailable) app.hub.retryKeys()
                                                        else app.hub.conn(m.entry.id)?.verify()
                                                    },
                                                    onUnlock = app.hub::unlockKey,
                                                    onMachines = { openSettings(SettingsCategory.Machines) },
                                                )
                                            }
                                        }
                                        Box(Modifier.weight(1f)) {
                                            CenterNote(stringResource(if (selected == null) R.string.ss_pick_thread else R.string.ss_waiting_thread))
                                        }
                                    }
                                }
                            } else screenState.SaveableStateProvider("session:" + session.key) {
                                key(session.key) {
                                    SessionScreen(app, session, settings, header, controls, childAddress,
                                        onChildOpened = { childAddress = null }, ime = ime, toast = toast,
                                        onEditKeyBar = { width -> openSettings(SettingsCategory.KeyBar, width) },
                                        visible = !settingsOpen && (wide || !listOpen))
                                }
                            }
                        },
                    )
                    if (!settingsOpen && actionKey != null) {
                        val actionRow = data.live.firstOrNull { it.session.key == actionKey }
                            ?: data.archived.firstOrNull { it.session.key == actionKey }
                        if (actionRow != null) ThreadActionsSheet(app, actionRow, settings, controls, scope, onDismiss = { actionKey = null },
                            onOpenChild = { target, child -> openThread(target.key, child.address) },
                            onAction = dispatch, toast = toast)
                    }
                    val feedbackInset = when {
                        !wide -> 0.dp
                        listOpen -> clampSidebarWidth(settings.sidebarWidthDp).dp
                        else -> RailWidthDp.dp
                    }
                    SnackbarHost(snackbar, Modifier.align(Alignment.TopCenter).padding(start = feedbackInset, top = 52.dp))
                }
            }

            val cover = route.animateFloat(transitionSpec = {
                when {
                    !wide -> motion.timing(0)
                    targetState -> motion.timing(FadeThroughOutMillis, EmphasizedAccelerate)
                    else -> motion.timing(FadeThroughInMillis, EmphasizedDecelerate, FadeThroughOutMillis)
                }
            }, label = "Settings cover") { if (wide && it) 1f else 0f }
            val canvas = K.canvas
            val modal = settingsOpen || route.currentState || route.isRunning
            route.AnimatedContent(
                modifier = Modifier.fillMaxSize().drawBehind {
                    val opacity = cover.value
                    if (opacity > 0f) drawRect(canvas, alpha = opacity)
                }.then(if (modal) Modifier.pointerInput(Unit) {
                    // Non-interactive parts of the scene must not hit the terminal underneath.
                    awaitPointerEventScope { while (true) awaitPointerEvent() }
                } else Modifier),
                transitionSpec = {
                    when {
                        wide -> motion.fadeThrough()
                        targetState -> motion.route(motion.axisEnter(distance), ExitTransition.None)
                        else -> motion.route(EnterTransition.None, motion.axisExit(distance))
                    }
                },
            ) { showSettings ->
                if (showSettings) SettingsScreen(
                    app = app,
                    selected = settingsCategory,
                    onSelect = { category ->
                        if (category != SettingsCategory.KeyBar) keyBarPreviewWidth = null
                        settingsCategory = category
                    },
                    onBack = { settingsOpen = false },
                    keyBarPreviewWidth = keyBarPreviewWidth?.dp,
                    routeActive = settingsOpen,
                )
                else Box(Modifier.fillMaxSize())
            }
        }

        if (newThread && !settingsOpen && machines.isNotEmpty()) {
            NewThreadSheet(
                app, initialProject = newThreadProject,
                onMachines = { newThread = false; newThreadProject = null; openSettings(SettingsCategory.Machines) },
                onDismiss = { newThread = false; newThreadProject = null },
            ) { _, core, tab ->
                newThread = false
                newThreadProject = null
                pendingOpen = "$core/$tab"
                toast(startingThread)
            }
        }
    }
}

