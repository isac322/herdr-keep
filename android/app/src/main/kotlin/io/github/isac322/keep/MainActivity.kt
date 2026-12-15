package io.github.isac322.keep

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import io.github.isac322.keep.data.Project
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.ui.ArchivedScreen
import io.github.isac322.keep.ui.InboxScreen
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KeepTheme
import io.github.isac322.keep.ui.MachinesScreen
import io.github.isac322.keep.ui.NewThreadSheet
import io.github.isac322.keep.ui.SessionPlaceholder
import io.github.isac322.keep.ui.SessionScreen
import io.github.isac322.keep.ui.SettingsScreen
import io.github.isac322.keep.ui.keybar.KeyBarEditorScreen
import io.github.isac322.keep.ui.sidebar.SidebarFrame
import io.github.isac322.keep.ui.sidebar.SidebarLeadingAction
import io.github.isac322.keep.ui.sidebar.sidebarOrder
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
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

private enum class Route { Inbox, Machines, Settings, Archived, KeyBar }

@Composable
private fun KeepRoot(app: KeepApp, settings: Settings, openRequest: MutableStateFlow<String?>) {
    val state by app.hub.state.collectAsState()
    val machines by app.store.machines.collectAsState()
    var route by rememberSaveable { mutableStateOf(Route.Inbox) }
    var returnRoute by rememberSaveable { mutableStateOf(Route.Inbox) }
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    var keyBarPreviewWidth by rememberSaveable { mutableStateOf<Float?>(null) }
    var newThread by remember { mutableStateOf(false) }
    var newThreadProject by remember { mutableStateOf<Project?>(null) }
    var visibleOrder by remember { mutableStateOf<List<String>?>(null) }
    var pendingOpen by rememberSaveable { mutableStateOf<String?>(null) }
    val screenState = rememberSaveableStateHolder()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val toast: (String) -> Unit = { msg -> scope.launch { snackbar.showSnackbar(msg) } }
    val startingThread = stringResource(R.string.ss_starting_thread)

    fun navigate(target: Route) {
        returnRoute = route
        route = target
    }
    val closeRoute = { route = returnRoute; returnRoute = Route.Inbox }

    val req by openRequest.collectAsState()
    LaunchedEffect(req) {
        req?.let {
            selected = it
            route = Route.Inbox
            returnRoute = Route.Inbox
            openRequest.value = null
        }
    }
    LaunchedEffect(pendingOpen, state.sessions) {
        val p = pendingOpen ?: return@LaunchedEffect
        if (state.sessions.any { it.key == p }) {
            selected = p
            pendingOpen = null
        }
    }

    if (machines.isEmpty() && route == Route.Inbox) {
        MachinesScreen(app, onBack = null)
        return
    }
    if (route != Route.Inbox) {
        BackHandler(onBack = closeRoute)
        when (route) {
            Route.Machines -> MachinesScreen(app, onBack = closeRoute)
            Route.Settings -> SettingsScreen(
                app, onBack = closeRoute,
                onMachines = { navigate(Route.Machines) },
                onKeyBar = { keyBarPreviewWidth = null; navigate(Route.KeyBar) },
                onArchived = { navigate(Route.Archived) },
            )
            Route.Archived -> ArchivedScreen(app, onBack = closeRoute)
            Route.KeyBar -> KeyBarEditorScreen(app, onBack = closeRoute, sessionWidth = keyBarPreviewWidth?.dp)
            Route.Inbox -> Unit
        }
        return
    }

    val session = state.sessions.firstOrNull { it.key == selected }
    val order = remember(state, settings, app, visibleOrder) {
        // The desktop tab cycle wraps and skips settled tabs.
        val settled = state.sessions.asSequence().filter { it.shelf == Shelf.Settled }.map { it.key }.toHashSet()
        (visibleOrder ?: sidebarOrder(state, settings, app)).filterNot { it in settled }
    }
    val index = selected?.let(order::indexOf) ?: -1
    val previous = (order.getOrNull(index - 1) ?: order.lastOrNull()).takeUnless { it == selected }
    val next = (order.getOrNull(index + 1) ?: order.firstOrNull()).takeUnless { it == selected }
    val onBack = { selected = null }
    val setCollapsed: (Boolean) -> Unit = { hidden -> app.store.updateSettings { it.copy(sidebarCollapsed = hidden) } }

    Box(Modifier.fillMaxSize()) {
        SidebarFrame(
            settings = settings,
            selected = selected,
            gesturesEnabled = !newThread,
            onCollapsed = setCollapsed,
            onResize = { width -> app.store.updateSettings { it.copy(sidebarWidthDp = width) } },
            onBack = onBack,
            onPrevious = previous?.let { { selected = it } },
            onNext = next?.let { { selected = it } },
            inbox = { wide ->
                screenState.SaveableStateProvider("inbox") {
                    InboxScreen(
                        app = app,
                        state = state,
                        settings = settings,
                        selected = selected,
                        onOpen = { selected = it.key },
                        onNewThread = { newThreadProject = it; newThread = true },
                        onMachines = { navigate(Route.Machines) },
                        onSettings = { navigate(Route.Settings) },
                        onArchived = { navigate(Route.Archived) },
                        allowDock = wide,
                        onOrderChanged = { visibleOrder = it },
                    )
                }
            },
            session = { leading ->
                val onLeading = if (leading == SidebarLeadingAction.ShowSidebar) ({ setCollapsed(false) }) else onBack
                if (session == null) {
                    val note = stringResource(if (selected == null) R.string.ss_pick_thread else R.string.ss_waiting_thread)
                    SessionPlaceholder(note, leading, onLeading)
                } else {
                    screenState.SaveableStateProvider("session") {
                        key(session.key) {
                            SessionScreen(
                                app, session, settings, leading, onLeading, toast,
                                onEditKeyBar = { width ->
                                    keyBarPreviewWidth = width.value
                                    navigate(Route.KeyBar)
                                },
                            )
                        }
                    }
                }
            },
        )
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
    }
    if (newThread) {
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

