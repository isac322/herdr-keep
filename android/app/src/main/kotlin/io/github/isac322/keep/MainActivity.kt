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
import io.github.isac322.keep.data.Shelf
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
import io.github.isac322.keep.ui.SessionPlaceholder
import io.github.isac322.keep.ui.SessionScreen
import io.github.isac322.keep.ui.SettingsCategory
import io.github.isac322.keep.ui.SettingsScreen
import io.github.isac322.keep.ui.rememberKeepMotion
import io.github.isac322.keep.ui.sidebar.SidebarFrame
import io.github.isac322.keep.ui.sidebar.sidebarOrder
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
    var visibleOrder by remember { mutableStateOf<List<String>?>(null) }
    var pendingOpen by rememberSaveable { mutableStateOf<String?>(null) }
    val screenState = rememberSaveableStateHolder()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val toast: (String) -> Unit = { msg -> scope.launch { snackbar.showSnackbar(msg) } }
    val startingThread = stringResource(R.string.ss_starting_thread)
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val motion = rememberKeepMotion()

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
            selected = it
            settingsOpen = false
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

    CompositionLocalProvider(LocalKeepMotion provides motion) {
        BoxWithConstraints(Modifier.fillMaxSize().clipToBounds()) {
            val wide = maxWidth >= 700.dp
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
                    val session = state.sessions.firstOrNull { it.key == selected }
                    val order = remember(state, settings, app, visibleOrder) {
                        // The desktop tab cycle wraps and skips settled tabs.
                        val settled = state.sessions.asSequence().filter { it.shelf == Shelf.Settled }.map { it.key }.toHashSet()
                        (visibleOrder ?: sidebarOrder(state, settings, app)).filterNot { it in settled }
                    }
                    val index = selected?.let(order::indexOf) ?: -1
                    val previous = (order.getOrNull(index - 1) ?: order.lastOrNull()).takeUnless { it == selected }
                    val next = (order.getOrNull(index + 1) ?: order.firstOrNull()).takeUnless { it == selected }
                    SidebarFrame(
                        settings = settings,
                        selected = selected,
                        gesturesEnabled = !newThread && !settingsOpen,
                        onCollapsed = { hidden -> app.store.updateSettings { it.copy(sidebarCollapsed = hidden) } },
                        onResize = { width -> app.store.updateSettings { it.copy(sidebarWidthDp = width) } },
                        onBack = { if (!settingsOpen) selected = null },
                        onPrevious = previous?.let { { selected = it } },
                        onNext = next?.let { { selected = it } },
                        inbox = { allowDock ->
                            screenState.SaveableStateProvider("inbox") {
                                InboxScreen(
                                    app = app,
                                    state = state,
                                    settings = settings,
                                    selected = selected,
                                    onOpen = { selected = it.key },
                                    onNewThread = { newThreadProject = it; newThread = true },
                                    onMachines = { openSettings(SettingsCategory.Machines) },
                                    onSettings = { openSettings() },
                                    onArchived = { openSettings(SettingsCategory.Archived) },
                                    allowDock = allowDock,
                                    onOrderChanged = { visibleOrder = it },
                                )
                            }
                        },
                        session = { leading, onLeading ->
                            if (session == null) {
                                val note = stringResource(if (selected == null) R.string.ss_pick_thread else R.string.ss_waiting_thread)
                                SessionPlaceholder(note, leading, onLeading)
                            } else {
                                screenState.SaveableStateProvider("session") {
                                    key(session.key) {
                                        SessionScreen(
                                            app, session, settings, leading, onLeading, toast,
                                            onEditKeyBar = { width -> openSettings(SettingsCategory.KeyBar, width) },
                                            visible = !settingsOpen,
                                        )
                                    }
                                }
                            }
                        },
                    )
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

