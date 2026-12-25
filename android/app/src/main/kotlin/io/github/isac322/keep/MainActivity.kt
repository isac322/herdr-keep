package io.github.isac322.keep

import io.github.isac322.keep.core.SessionCommand
import io.github.isac322.keep.core.ThreadAction
import io.github.isac322.keep.core.putBack
import io.github.isac322.keep.core.Shelf
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.fragment.app.FragmentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarDuration
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.AnimationVector1D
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
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.core.Session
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
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.mapNotNull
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
                    CompositionLocalProvider(LocalKeepMotion provides rememberKeepMotion()) {
                        KeepRoot(app, settings, openRequest)
                    }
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

/**
 * [back] puts a settled or snoozed thread back without asking; any other inverse asks as the action itself does.
 * [reopens]: the thread was open when it was put away.
 */
private data class Undo(
    val session: Session, val action: ThreadAction, val back: SessionCommand? = null, val reopens: Boolean = false,
)

/** How the content of the session area arrives: [shown] goes from 0 to 1. */
private class Scene(val shown: Animatable<Float, AnimationVector1D>, val slides: Boolean)

@Composable
private fun KeepRoot(app: KeepApp, settings: Settings, openRequest: MutableStateFlow<String?>) {
    val state by app.hub.state.collectAsState()
    val machines by app.store.machines.collectAsState()
    var settingsOpen by rememberSaveable { mutableStateOf(false) }
    var settingsCategory by rememberSaveable { mutableStateOf<SettingsCategory?>(null) }
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    var newThread by remember { mutableStateOf(false) }
    var newThreadAt by remember { mutableStateOf<NewThreadAt?>(null) }
    var listSearch by rememberSaveable { mutableIntStateOf(0) }
    var pendingDeletes by remember { mutableStateOf(emptySet<String>()) }
    var actionKey by rememberSaveable { mutableStateOf<String?>(null) }
    var actionsFromList by rememberSaveable { mutableStateOf(false) }
    var childAddress by rememberSaveable { mutableStateOf<String?>(null) }
    val controls = remember { SessionActions() }
    var pendingOpen by rememberSaveable { mutableStateOf<String?>(null) }
    val screenState = rememberSaveableStateHolder()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val toast: (String) -> Unit = { msg -> scope.launch { snackbar.showSnackbar(msg) } }
    val startingThread = stringResource(R.string.ss_starting_thread)
    val undoLabel = stringResource(R.string.sb_undo)
    val cancelLabel = stringResource(R.string.sb_cancel)
    val deletedLabel = stringResource(R.string.sb_deleted)
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val motion = LocalKeepMotion.current
    val context = LocalContext.current
    val assets = rememberSidebarAssets()
    val data = rememberThreadListData(state, settings)
    val machineTags = rememberMachineTags(state, settings)
    val startCancel by app.hub.startCancel.collectAsState()
    val hidden = remember(pendingDeletes, startCancel) { pendingDeletes + setOfNotNull(startCancel?.key) }
    val buckets = remember(data, hidden, settings.sidebarThreadSortOrder) {
        data.buckets(hidden, settings.sidebarThreadSortOrder == "created_at")
    }
    val available = remember(state.cores) { state.cores.filter { it.available }.mapTo(hashSetOf()) { it.coreId } }
    val ime = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    var undo by remember { mutableStateOf<Undo?>(null) }
    // The first screen of this run has been shown, so the focus home no longer makes an entrance.
    var homeEntered by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(selected) { if (selected != null) homeEntered = true }
    // Threads that the daemon agreed to put away, with the last state it reported before that. Until it reports
    // a new one, they still look open, and the way to the next thread must not lead back to them.
    var putAway by remember { mutableStateOf(emptyMap<String, ULong>()) }
    fun leaving(s: Session) = putAway[s.key] == s.report
    val homeBuckets = remember(buckets, data, putAway) {
        val left = putAway.keys.filterTo(hashSetOf()) { key -> data.row(key)?.session?.let(::leaving) == true }
        if (left.isEmpty()) buckets else data.buckets(hidden + left, settings.sidebarThreadSortOrder == "created_at")
    }
    val waitingNow by rememberUpdatedState(buckets.waiting)
    // The thread that took the place of a handled one.
    var advancedTo by remember { mutableStateOf<String?>(null) }
    /**
     * [advance]: the action came from the open thread itself, so the next thread that waits takes its place.
     * [undone]: it put a thread back, which leaves nothing to undo.
     */
    fun finished(s: Session, action: ThreadAction, error: Throwable?, advance: Boolean = false, undone: Boolean = false) {
        // The selected thread already shows the reason and the Resume action in place.
        if (action == ThreadAction.UNLOAD && error == null && selected == s.key && !settingsOpen) return
        val result = threadResult(context, s, action, error)
        if (action == ThreadAction.DELETE && error != null) pendingDeletes = pendingDeletes - s.key
        if ((action == ThreadAction.ARCHIVE || action == ThreadAction.DELETE) && error == null && selected == s.key) selected = null
        val handled = !undone && error == null && (action == ThreadAction.SETTLE || action == ThreadAction.SNOOZE)
        val advanced = handled && advance && selected == s.key
        val inverse = when {
            undone -> null
            handled -> putBack(s, action, System.currentTimeMillis()).let { Undo(s, it.action, it.command, reopens = advanced) }
            else -> result.undo?.let { (thread, inverse) -> Undo(thread, inverse) }
        }
        val sessions = app.hub.state.value.sessions
        if (handled) sessions.firstOrNull { it.key == s.key }?.let { putAway = putAway + (it.key to it.report) }
        if (advanced) {
            focus.clearFocus(force = true)
            keyboard?.hide()
            val next = waitingNow.firstNotNullOfOrNull { row ->
                sessions.firstOrNull { it.key == row.session.key && it.key != s.key && it.mark.needsYou && !leaving(it) }
            }
            childAddress = next?.askingHelper
            selected = next?.key
            advancedTo = next?.key
        }
        scope.launch {
            snackbar.currentSnackbarData?.dismiss()
            val response = snackbar.showSnackbar(
                result.message,
                actionLabel = inverse?.let { undoLabel },
                withDismissAction = true,
                // After an advance it covers the first lines of the next terminal.
                duration = if (advanced) SnackbarDuration.Short else SnackbarDuration.Long,
            )
            if (response == SnackbarResult.ActionPerformed) undo = inverse
        }
    }
    val dispatch = rememberThreadActions(app, settings, onDeleting = { pendingDeletes = pendingDeletes + it.key }) { s, action, error ->
        finished(s, action, error)
    }
    fun act(s: Session, action: ThreadAction, fromList: Boolean) =
        dispatch(s, action) { thread, done, error -> finished(thread, done, error, advance = !fromList) }
    LaunchedEffect(undo) {
        val request = undo ?: return@LaunchedEffect
        undo = null
        if (request.back == null) {
            dispatch(request.session, request.action)
            return@LaunchedEffect
        }
        val from = selected
        dispatch.restore(request.session, request.action, request.back) { s, action, error ->
            finished(s, action, error, undone = true)
            if (error == null) {
                putAway = putAway - s.key
                // Unless the user has gone elsewhere meanwhile.
                if (request.reopens && selected == from) openRequest.value = s.key
            }
        }
    }
    val started by app.hub.started.collectAsState()
    LaunchedEffect(started) {
        val start = started ?: return@LaunchedEffect
        if (!app.hub.canCancel(start)) {
            app.hub.started.compareAndSet(start, null)
            return@LaunchedEffect
        }
        snackbar.currentSnackbarData?.dismiss()
        val response = snackbar.showSnackbar(
            startingThread, actionLabel = cancelLabel, withDismissAction = true, duration = SnackbarDuration.Long,
        )
        if (response == SnackbarResult.ActionPerformed) {
            if (pendingOpen == start.key) pendingOpen = null
            // Unless the user has gone elsewhere meanwhile.
            if (selected == start.key) {
                selected = null
                openRequest.value = start.from
            }
            app.hub.cancelStart(start)
        }
        app.hub.started.compareAndSet(start, null)
    }
    LaunchedEffect(startCancel) {
        val cancel = startCancel?.takeIf { it.done } ?: return@LaunchedEffect
        if (cancel.error == null) pendingDeletes = pendingDeletes + cancel.key
        app.hub.startCancel.compareAndSet(cancel, null)
        toast(if (cancel.error == null) deletedLabel
            else sidebarError(context, ThreadAction.DELETE.label, cancel.error).message)
    }
    LaunchedEffect(state.sessions) {
        if (pendingDeletes.isNotEmpty()) {
            pendingDeletes = pendingDeletes.filterTo(hashSetOf()) { key -> state.sessions.any { it.key == key } }
        }
        if (putAway.isNotEmpty()) {
            val still = state.sessions.filter(::leaving).mapTo(hashSetOf()) { it.key }
            putAway = putAway.filterKeys(still::contains)
        }
    }

    fun expandList(expanded: Boolean) {
        if (app.store.settings.value.sidebarExpanded != expanded) app.store.updateSettings { it.copy(sidebarExpanded = expanded) }
    }
    fun searchList() {
        listSearch++
        expandList(true)
    }

    fun openSettings(category: SettingsCategory? = null) {
        focus.clearFocus(force = true)
        keyboard?.hide()
        settingsCategory = category
        settingsOpen = true
    }

    BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
        val wide = maxWidth >= WideMinDp.dp
        val listOpen = settings.sidebarExpanded
        fun openThread(key: String, child: String? = null) {
            selected = key
            advancedTo = null
            childAddress = child ?: app.hub.state.value.sessions.firstOrNull { it.key == key }?.askingHelper
            // On a narrow screen the list covers the thread.
            if (!wide) expandList(false)
        }
        // A notification can start the app before its thread, and the helper that asks, are known.
        var unknownThread by remember { mutableStateOf<String?>(null) }
        val req by openRequest.collectAsState()
        LaunchedEffect(req) {
            req?.let {
                openThread(it)
                actionKey = null
                settingsOpen = false
                openRequest.value = null
                if (app.hub.state.value.sessions.none { s -> s.key == it }) unknownThread = it
            }
        }
        LaunchedEffect(unknownThread, selected) {
            val key = unknownThread ?: return@LaunchedEffect
            if (selected == key) {
                val thread = app.hub.state.mapNotNull { hub -> hub.sessions.firstOrNull { it.key == key } }.first()
                if (childAddress == null) childAddress = thread.askingHelper
            }
            unknownThread = null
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
                val row = data.row(selected)?.takeIf { it.session.shelf != Shelf.ARCHIVED }
                val session = row?.session
                val machine = state.machines.firstOrNull { it.entry.id == session?.connId }?.snap?.status
                // Created with the new content, so that no frame shows it in full before it fades in.
                val sceneShown = remember { booleanArrayOf(false) }
                val scene = remember(session?.key) {
                    Scene(Animatable(if (motion.reduced || !sceneShown[0]) 1f else 0f), slides = advancedTo != null && session?.key == advancedTo)
                }
                SideEffect { sceneShown[0] = true }
                LaunchedEffect(scene) { scene.shown.animateTo(1f, motion.timing(150, EmphasizedDecelerate)) }
                val slide = distance * 0.4f
                val arriving = Modifier.graphicsLayer {
                    alpha = scene.shown.value
                    if (scene.slides) translationX = (1f - scene.shown.value) * slide
                }
                fun newThread(at: NewThreadAt? = null) {
                    if (machines.isEmpty()) openSettings(SettingsCategory.Machines)
                    else { newThreadAt = at; newThread = true }
                }
                fun openActions(s: Session, fromList: Boolean) {
                    focus.clearFocus(force = true)
                    keyboard?.hide()
                    actionKey = s.key
                    actionsFromList = fromList
                }
                val header: @Composable (@Composable () -> Unit, Boolean) -> Unit = { tabs, showTabs ->
                    SessionChrome(wide, row, assets, app.hub, available, machine, session?.coreId in available,
                        buckets.focusCount, buckets.waiting.size, buckets.mostUrgent, settings, listOpen, { expandList(!listOpen) }, ::searchList, { newThread() },
                        { action -> if (session != null) act(session, action, fromList = false) }, { if (session != null) openActions(session, fromList = false) },
                        onReconnect = { session?.let {
                            if (machine == ConnStatus.KeyUnavailable) app.hub.retryKeys()
                            else app.hub.conn(it.connId)?.verify()
                        } }, onUnlock = app.hub::unlockKey, onMachines = { openSettings(SettingsCategory.Machines) },
                        tabs = tabs, showTabs = showTabs, machineTag = session?.let(machineTags::of), scene = arriving)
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
                            onActions = { openActions(it, fromList = true) }, onNewThread = ::newThread,
                            onMachines = { openSettings(SettingsCategory.Machines) }, onSettings = { openSettings() },
                            onArchived = { openSettings(SettingsCategory.Archived) })
                    },
                    session = {
                        if (session == null) {
                            // The list covers everything below the bar of the cover, as it does a terminal.
                            val covered = if (!wide && listOpen) Modifier.clearAndSetSemantics { hideFromAccessibility() } else Modifier
                            Column(Modifier.fillMaxSize()) {
                                header({}, false)
                                if (machines.isEmpty()) {
                                    Box(Modifier.weight(1f).fillMaxWidth().then(covered)) { MachinesScreen(app, onBack = null) }
                                } else {
                                    Column(covered.verticalScroll(rememberScrollState())) {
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
                                    Box(Modifier.weight(1f).then(arriving).then(covered)) {
                                        val loading = state.machines.isEmpty() || state.machines.any { (_, snap) ->
                                            when (val status = snap.status) {
                                                ConnStatus.Idle, ConnStatus.Connecting -> true
                                                is ConnStatus.Online -> status.info.keepd.available
                                                else -> false
                                            }
                                        }
                                        val offline = when {
                                            available.isNotEmpty() -> null
                                            loading -> stringResource(R.string.mc_connecting)
                                            else -> stringResource(noCoreLabel(state.machines.map { it.snap.status }))
                                        }
                                        val unreachable = remember(state.machines, state.cores) {
                                            val known = state.cores.mapTo(hashSetOf()) { it.coreId }
                                            (state.cores.filterNot { it.available }.map { it.machineName } +
                                                state.machines.filter { it.localCoreId?.let(known::contains) != true }
                                                    .map { it.entry.label }).distinct()
                                        }
                                        when {
                                            selected != null -> CenterNote(stringResource(R.string.ss_waiting_thread))
                                            offline == null || data.hasLive -> FocusHome(
                                                homeBuckets, settings, app.hub, available, machineTags, wide,
                                                offline, unreachable, entering = !homeEntered, onEntered = { homeEntered = true },
                                                onOpen = { openThread(it.session.key) }, onNew = { newThread() },
                                            )
                                            loading -> CenterNote(stringResource(R.string.home_loading))
                                            else -> CenterNote(offline)
                                        }
                                    }
                                }
                            }
                        } else screenState.SaveableStateProvider("session:" + session.key) {
                            key(session.key) {
                                SessionScreen(app, session, settings, header, controls, childAddress,
                                    onChildOpened = { childAddress = null }, ime = ime, toast = toast,
                                    onEditKeyBar = { openSettings(SettingsCategory.KeyBar) },
                                    visible = !settingsOpen && (wide || !listOpen), scene = arriving)
                            }
                        }
                    },
                )
                if (!settingsOpen && actionKey != null) {
                    val actionRow = data.row(actionKey)
                    if (actionRow != null) ThreadActionsSheet(app, actionRow, settings, controls, scope, onDismiss = { actionKey = null },
                        onOpenChild = { target, child -> openThread(target.key, child.address) },
                        onAction = { s, action -> act(s, action, actionsFromList) }, toast = toast)
                }
                val feedbackInset = when {
                    !wide -> 0.dp
                    listOpen -> clampSidebarWidth(settings.sidebarWidthDp).dp
                    else -> RailWidthDp.dp
                }
                SnackbarHost(snackbar, Modifier.align(Alignment.TopCenter)
                    .padding(start = feedbackInset, top = if (wide) 48.dp else compactSessionBarHeight()).widthIn(max = 480.dp)) {
                    Snackbar(it, shape = KShape.control)
                }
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
                    settingsCategory = category
                },
                onBack = { settingsOpen = false },
                routeActive = settingsOpen,
            )
            else Box(Modifier.fillMaxSize())
        }
    }

    if (newThread && !settingsOpen && machines.isNotEmpty()) {
        val close = {
            newThread = false
            newThreadAt = null
        }
        NewThreadSheet(
            app, state, data, settings, machineTags, assets, at = newThreadAt, open = selected, hidden = hidden,
            onMachines = { close(); openSettings(SettingsCategory.Machines) },
            onOpen = { close(); openRequest.value = it },
            onDismiss = close,
        ) { key ->
            close()
            pendingOpen = key
        }
    }
}
