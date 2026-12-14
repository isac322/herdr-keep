package io.github.isac322.keep

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.dp
import io.github.isac322.keep.ui.CenterNote
import io.github.isac322.keep.ui.InboxScreen
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KeepTheme
import io.github.isac322.keep.ui.MachinesScreen
import io.github.isac322.keep.ui.NewThreadSheet
import io.github.isac322.keep.ui.SessionScreen
import io.github.isac322.keep.ui.SettingsScreen
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val openRequest = MutableStateFlow<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(K.chrome.toArgb()),
            navigationBarStyle = SystemBarStyle.dark(K.chrome.toArgb()),
        )
        super.onCreate(savedInstanceState)
        openRequest.value = intent.getStringExtra(EXTRA_SESSION)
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
            KeepTheme {
                Box(
                    Modifier.fillMaxSize().background(K.chrome)
                        .windowInsetsPadding(WindowInsets.safeDrawing)
                        .imePadding(),
                ) {
                    KeepRoot(app, openRequest)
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

private enum class Route { Inbox, Machines, Settings }

@Composable
private fun KeepRoot(app: KeepApp, openRequest: MutableStateFlow<String?>) {
    val state by app.hub.state.collectAsState()
    val machines by app.store.machines.collectAsState()
    var route by rememberSaveable { mutableStateOf(Route.Inbox) }
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    var newThread by remember { mutableStateOf(false) }
    var pendingOpen by remember { mutableStateOf<String?>(null) }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val toast: (String) -> Unit = { msg -> scope.launch { snackbar.showSnackbar(msg) } }

    val req by openRequest.collectAsState()
    LaunchedEffect(req) {
        req?.let {
            selected = it
            route = Route.Inbox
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

    if (machines.isEmpty() && route != Route.Settings) {
        MachinesScreen(app, onBack = null)
        return
    }
    when (route) {
        Route.Machines -> {
            BackHandler { route = Route.Inbox }
            MachinesScreen(app, onBack = { route = Route.Inbox })
            return
        }
        Route.Settings -> {
            BackHandler { route = Route.Inbox }
            SettingsScreen(app, onBack = { route = Route.Inbox }, onMachines = { route = Route.Machines })
            return
        }
        Route.Inbox -> {}
    }

    val session = state.sessions.firstOrNull { it.key == selected }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val wide = maxWidth >= 700.dp
        val inboxWidth = if (maxWidth >= 900.dp) 400.dp else 340.dp
        val inbox = @Composable {
            InboxScreen(
                state = state,
                projectOf = { app.hub.projectFor(it, state.projects) },
                selected = selected,
                onOpen = { selected = it.key },
                onNewThread = { newThread = true },
                onMachines = { route = Route.Machines },
                onSettings = { route = Route.Settings },
            )
        }
        if (wide) {
            Row(Modifier.fillMaxSize()) {
                Box(Modifier.width(inboxWidth).fillMaxHeight()) { inbox() }
                Box(Modifier.width(1.dp).fillMaxHeight().background(K.border))
                Box(Modifier.weight(1f).fillMaxHeight()) {
                    if (session != null) {
                        SessionScreen(app, session, showBack = false, onBack = { selected = null }, toast = toast)
                    } else {
                        CenterNote(if (selected != null) "Waiting for the thread…" else "Pick a thread")
                    }
                }
            }
        } else if (selected != null) {
            BackHandler { selected = null }
            if (session != null) {
                SessionScreen(app, session, showBack = true, onBack = { selected = null }, toast = toast)
            } else {
                CenterNote("Waiting for the thread…")
            }
        } else {
            inbox()
        }
        SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter))
    }
    if (newThread) {
        NewThreadSheet(app, onDismiss = { newThread = false }) { _, core, tab ->
            newThread = false
            pendingOpen = "$core/$tab"
            toast("Starting thread…")
        }
    }
}

