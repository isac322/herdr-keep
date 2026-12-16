package io.github.isac322.keep

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.fragment.app.FragmentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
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
        if (savedInstanceState == null) openRequest.value = intent.getStringExtra(EXTRA_SESSION)
        val wanted = buildList {
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
            if (Build.VERSION.SDK_INT >= 37) add(Manifest.permission.ACCESS_LOCAL_NETWORK)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (wanted.isNotEmpty()) {
            registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
                (application as KeepApp).hub.verifyAll()
            }.launch(wanted.toTypedArray())
        }
        val app = application as KeepApp
        setContent {
            val settings by app.store.settings.collectAsState()
            LaunchedEffect(settings.language) {
                if (Build.VERSION.SDK_INT < 33 && settings.language != attachedLanguage) recreate()
            }
            KeepTheme(settings) {
                val light = K.isLight
                LaunchedEffect(light) {
                    WindowCompat.getInsetsController(window, window.decorView).apply {
                        isAppearanceLightStatusBars = light
                        isAppearanceLightNavigationBars = light
                    }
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
        intent.getStringExtra(EXTRA_SESSION)?.let { openRequest.value = it }
    }

    companion object {
        const val EXTRA_SESSION = "session"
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
    var listOpenInWide by rememberSaveable { mutableStateOf<Boolean?>(null) }
    var listSearch by rememberSaveable { mutableStateOf(false) }
    var actionKey by rememberSaveable { mutableStateOf<String?>(null) }
    var childAddress by rememberSaveable { mutableStateOf<String?>(null) }
    val controls = remember { SessionActions() }
    var pendingOpen by rememberSaveable { mutableStateOf<String?>(null) }
    val screenState = rememberSaveableStateHolder()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val toast: (String) -> Unit = { msg -> scope.launch { snackbar.showSnackbar(msg) } }
    val startingThread = stringResource(R.string.ss_starting_thread)
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val motion = rememberKeepMotion()
    val context = LocalContext.current
    val assets = rememberSidebarAssets()
    val data = rememberThreadListData(state, settings, assets)
    val available = remember(state.cores) { state.cores.filter { it.available }.mapTo(hashSetOf()) { it.coreId } }
    val attentionCount = remember(data.active) { data.active.any { threadMark(it.session).needsYou } }
    val ime = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    var undo by remember { mutableStateOf<Pair<io.github.isac322.keep.data.Session, ThreadAction>?>(null) }
    val dispatch = rememberThreadActions(app, settings) { s, action, error ->
        val result = threadResult(context, s, action, error)
        if (action == ThreadAction.Archive && error == null && selected == s.key) selected = null
        scope.launch {
            if (snackbar.showSnackbar(result.message, actionLabel = result.undo?.let { context.getString(R.string.sb_undo) }, withDismissAction = true) == SnackbarResult.ActionPerformed) {
                undo = result.undo
            }
        }
    }
    LaunchedEffect(undo) { undo?.let { (s, action) -> undo = null; dispatch(s, action) } }

    fun openList(wide: Boolean, search: Boolean = false) {
        focus.clearFocus(force = true)
        keyboard?.hide()
        listSearch = search
        listOpenInWide = wide
    }
    fun closeList() {
        focus.clearFocus(force = true)
        keyboard?.hide()
        listSearch = false
        listOpenInWide = null
    }
    fun pinList() {
        closeList()
        app.store.updateSettings { it.copy(threadListDocked = true) }
    }
    fun select(key: String) {
        selected = key
        childAddress = null
        closeList()
    }

    fun openSettings(category: SettingsCategory? = null, sessionWidth: Dp? = null) {
        focus.clearFocus(force = true)
        keyboard?.hide()
        settingsCategory = category
        keyBarPreviewWidth = sessionWidth?.value
        settingsOpen = true
    }

    val req by openRequest.collectAsState()
    LaunchedEffect(req) {
        req?.let {
            select(it)
            actionKey = null
            settingsOpen = false
            openRequest.value = null
        }
    }
    LaunchedEffect(pendingOpen, state.sessions) {
        val p = pendingOpen ?: return@LaunchedEffect
        if (state.sessions.any { it.key == p }) {
            select(p)
            pendingOpen = null
        }
    }

    CompositionLocalProvider(LocalKeepMotion provides motion) {
        BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
            val wide = maxWidth >= WideMinDp.dp
            val listOpen = listOpenInWide == wide
            LaunchedEffect(wide) {
                if (listOpenInWide != null && listOpenInWide != wide) closeList()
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
                if (machines.isEmpty()) {
                    MachinesScreen(app, onBack = null)
                } else {
                    val row = data.active.firstOrNull { it.session.key == selected }
                    val session = row?.session
                    val machine = state.machines.firstOrNull { it.entry.id == session?.connId }?.snap?.status
                    fun newThread(project: Project? = null) { newThreadProject = project; newThread = true }
                    fun openActions(s: io.github.isac322.keep.data.Session) {
                        focus.clearFocus(force = true)
                        keyboard?.hide()
                        actionKey = s.key
                    }
                    val docked = wide && settings.threadListDocked
                    val header: @Composable (@Composable () -> Unit, Boolean) -> Unit = { tabs, showTabs ->
                        SessionChrome(wide, row, assets, machine, session?.coreId in available,
                            data.active.size, attentionCount, settings, { openList(wide) }, { openList(wide, search = true) }, { newThread() },
                            { action -> if (session != null) dispatch(session, action) }, { if (session != null) openActions(session) },
                            onReconnect = { session?.let {
                                if (machine == io.github.isac322.keep.data.ConnStatus.KeyUnavailable) app.hub.retryKeys()
                                else app.hub.conn(it.connId)?.verify()
                            } }, onUnlock = app.hub::unlockKey, onMachines = { openSettings(SettingsCategory.Machines) },
                            tabs = tabs, showTabs = showTabs)
                    }
                    ThreadListFrame(
                        wide, listOpen && !docked, docked, gesturesEnabled = !newThread && !settingsOpen && actionKey == null,
                        onOpened = { if (it) openList(wide) else closeList() },
                        onPin = ::pinList,
                        rail = {
                            ThreadRail(data.active, selected, available, assets, ime, { openList(wide) }, { openList(wide, search = true) },
                                { select(it.key) }, ::openActions, { openSettings() }, { newThread() })
                        },
                        list = { pinned ->
                            InboxScreen(app, state, data, assets, settings, selected, pinned, ime, listSearch,
                                onClose = {
                                    if (pinned) app.store.updateSettings { it.copy(threadListDocked = false) }
                                    closeList()
                                }, onOpen = { select(it.key) }, onActions = ::openActions, onNewThread = ::newThread,
                                onMachines = { openSettings(SettingsCategory.Machines) }, onSettings = { openSettings() },
                                onArchived = { openSettings(SettingsCategory.Archived) },
                                onPin = if (wide) ::pinList else null)
                        },
                        session = {
                            if (session == null) {
                                Column(Modifier.fillMaxSize()) {
                                    header({}, false)
                                    // Nothing selected: still say which machines cannot connect and how to fix it.
                                    state.machines.filter { it.snap.status !is io.github.isac322.keep.data.ConnStatus.Online &&
                                        it.snap.status != io.github.isac322.keep.data.ConnStatus.Connecting }.forEach { m ->
                                        ConnectionLine(m.entry.label, m.snap.status,
                                            onReconnect = {
                                                if (m.snap.status == io.github.isac322.keep.data.ConnStatus.KeyUnavailable) app.hub.retryKeys()
                                                else app.hub.conn(m.entry.id)?.verify()
                                            },
                                            onUnlock = app.hub::unlockKey, onMachines = { openSettings(SettingsCategory.Machines) })
                                    }
                                    CenterNote(stringResource(if (selected == null) R.string.ss_pick_thread else R.string.ss_waiting_thread))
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
                        val actionRow = data.active.firstOrNull { it.session.key == actionKey }
                            ?: data.archived.firstOrNull { it.session.key == actionKey }
                        if (actionRow != null) ThreadActionsSheet(app, actionRow, settings, controls, scope, onDismiss = { actionKey = null },
                            onOpenChild = { target, child -> select(target.key); childAddress = child.address },
                            onAction = dispatch, toast = toast)
                    }
                    SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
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

