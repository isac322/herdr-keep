package io.github.isac322.keep

import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.SystemClock
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.core.graphics.Insets
import androidx.core.graphics.createBitmap
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.core.app.ApplicationProvider
import io.github.isac322.keep.core.AttachRequest
import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.NoHandle
import io.github.isac322.keep.core.TermFrame
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.core.TermLine
import io.github.isac322.keep.core.TermRun
import io.github.isac322.keep.core.TermTheme
import io.github.isac322.keep.core.TerminalListener
import io.github.isac322.keep.core.TerminalSession
import io.github.isac322.keep.data.ConnSnapshot
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.Hub
import io.github.isac322.keep.data.MachineConn
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.data.PaneRef
import io.github.isac322.keep.data.Store
import io.github.isac322.keep.data.TabLayout
import io.github.isac322.keep.data.TermRecord
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.str
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.JsonObject
import org.robolectric.Robolectric
import org.robolectric.RuntimeEnvironment
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowLooper
import java.util.concurrent.TimeUnit

const val WIDE = "w875dp-h971dp-320dpi"
const val COVER = "w411dp-h900dp-420dpi"

/** The Rust library is only built for arm64 Android. */
@Implements(className = "io.github.isac322.keep.core.Keep_mobile_coreKt", isInAndroidSdk = false)
class ShadowCore {
    companion object {
        @JvmStatic
        @Implementation
        fun initCore() = Unit
    }
}

/** Records what the app sends to one attached terminal. */
class FakeTerminal(first: GridSizeArgs, private val word: String = "word", private val link: String? = null) : TerminalSession(NoHandle) {
    data class GridSizeArgs(val cols: Int, val rows: Int)

    var size = first
    val resizes = mutableListOf<GridSizeArgs>()
    val sent = mutableListOf<String>()

    /** Input sent with a modifier, such as `ctrl+c`. It is in [sent] too, without the modifiers. */
    val chords = mutableListOf<String>()
    var scrolled = 0
    var selections = 0
    var detached = false

    override fun address() = "t1"
    override fun clearSelection() = Unit
    override fun detach() { detached = true }
    override fun isClosed() = detached
    override fun paste(text: String) { sent += text }
    override fun resize(cols: UShort, rows: UShort) {
        size = GridSizeArgs(cols.toInt(), rows.toInt())
        resizes += size
    }
    override fun scroll(lines: Int) { scrolled += lines }
    override fun scrollToBottom() = Unit
    override fun select(startRow: Int, startCol: UShort, endRow: Int, endCol: UShort) { selections++ }
    override fun selectionText() = ""
    override fun sendKey(key: TermKey, ctrl: Boolean, alt: Boolean, shift: Boolean) = record("<$key>", ctrl, alt, shift)
    override fun sendText(text: String, ctrl: Boolean, alt: Boolean) = record(text, ctrl, alt)
    private fun record(input: String, ctrl: Boolean, alt: Boolean, shift: Boolean = false) {
        sent += input
        if (ctrl || alt || shift) {
            chords += (if (ctrl) "ctrl+" else "") + (if (alt) "alt+" else "") + (if (shift) "shift+" else "") + input
        }
    }
    override fun setLocalSize(cols: UShort, rows: UShort) = Unit
    override fun setTheme(theme: TermTheme) = Unit
    override fun snapshot() = TermFrame(
        cols = size.cols.toUShort(), rows = size.rows.toUShort(),
        // Words on every row: a long press selects the one under the finger.
        lines = List(size.rows) {
            TermLine(listOf(TermRun(0u, size.cols.toUShort(), "$word ".repeat(size.cols).take(size.cols), 0xffffffffu, 0xff000000u, 0u, link)), false)
        },
        cursorRow = 0, cursorCol = 0u,
        displayOffset = 0u, historySize = 0u, altScreen = false, bracketedPaste = false, mouseMode = false, selection = null,
    )
}

class FakeMachine(private val onAttach: () -> Unit = {}) : Machine(NoHandle) {
    val attached = mutableListOf<FakeTerminal>()

    /** What the app asked herdr-keepd: method and parameters. */
    val keepCalls = mutableListOf<Pair<String, String>>()

    /** Holds the answers of herdr-keepd back until it completes. */
    var keepGate: CompletableDeferred<Unit>? = null

    /** Holds an attach back until it completes. */
    var attachGate: CompletableDeferred<Unit>? = null

    /** The URL under all text of the terminals attached from now on. */
    var link: String? = null
    override suspend fun attach(request: AttachRequest, theme: TermTheme, listener: TerminalListener): TerminalSession {
        attachGate?.await()
        return FakeTerminal(FakeTerminal.GridSizeArgs(request.cols.toInt(), request.rows.toInt()), request.terminal, link).also {
            onAttach()
            attached += it
            listener.onFrame()
        }
    }
    override suspend fun disconnect() = Unit
    override suspend fun hcCall(method: String, paramsJson: String) = "{}"
    override suspend fun keepCall(method: String, paramsJson: String): String {
        keepCalls += method to paramsJson
        keepGate?.await()
        return "{}"
    }
    override suspend fun ping(timeoutMs: UInt) = true
    override fun isConnected() = true
    override suspend fun reopenKeepd() = KeepdInfo(true, null, null, false)
}

/**
 * Runs the real activity over a machine that is already online, without a core or network.
 * Everything above the UniFFI objects is production code.
 */
class KeepAppHarness(private val rule: ComposeTestRule) {
    val app: KeepApp = ApplicationProvider.getApplicationContext()
    lateinit var activity: ActivityController<MainActivity>
        private set
    val machines = mutableMapOf<String, FakeMachine>()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    init {
        // The app's own hub works on background threads, which a test cannot wait for. Run one on the main looper.
        app.scope.coroutineContext.cancelChildren()
        set(app, "hub", Hub(app.store, scope))
        ShadowLooper.idleMainLooper()
    }

    /** Adds an online machine whose daemon reports [sessions]; each thread gets the terminal `<id>-term`. */
    fun addMachine(core: String, sessions: List<String>) {
        val entry = MachineEntry(core, "Machine $core", "$core.test", user = "me", pinnedHostKey = "SHA256:$core")
        val conn = MachineConn(entry, app.store, scope, unlock = { false }, onPinned = {})
        val views = views(sessions)
        val machine = FakeMachine().also { machines[core] = it }
        set(conn, "machine", machine)
        flow<ConnSnapshot>(conn, "_state").value = ConnSnapshot(
            status = ConnStatus.Online(ConnectInfo("SHA256:$core", false, core, core, "0", emptyList(), KeepdInfo(true, "0", null, false))),
            localCoreId = core,
            keep = mapOf(core to JsonObject(mapOf("sessions" to views))),
            aliases = mapOf(core to null),
            names = mapOf(core to entry.label),
            terminals = views.keys.associate { "$it-term" to TermRecord("$it-term", null, null, "live", 80, 24, null, emptyMap()) },
            layouts = mapOf(core to views.keys.associateWith { id ->
                TabLayout("space", "tool", "/work/tool", id, id, listOf(PaneRef("$id-pane", "$id-term")))
            }),
        )
        // The hub leaves a connection it already has alone, so nothing dials.
        val conns = flow<Map<String, MachineConn>>(app.hub, "conns")
        conns.value += entry.id to conn
        app.store.upsertMachine(entry)
    }

    /** The phone changed networks: [core] is reached over a second connection while the first still works. */
    fun moveToNewConnection(core: String, onAttach: () -> Unit): FakeMachine {
        val conn = checkNotNull(app.hub.conn(core))
        val machine = FakeMachine(onAttach).also { machines[core] = it }
        set(conn, "machine", machine)
        val state = flow<ConnSnapshot>(conn, "_state")
        val online = state.value.status as ConnStatus.Online
        state.value = state.value.copy(status = online.copy(generation = online.generation + 1))
        settle()
        return machine
    }

    /** [core] can no longer be reached; the app keeps what it reported last. */
    fun loseConnection(core: String) {
        val state = flow<ConnSnapshot>(checkNotNull(app.hub.conn(core)), "_state")
        state.value = state.value.copy(status = ConnStatus.Failed("gone", null))
    }

    /** The daemon reports a new state of the threads on [core]. */
    fun update(core: String, sessions: List<String>) {
        val state = flow<ConnSnapshot>(checkNotNull(app.hub.conn(core)), "_state")
        state.value = state.value.copy(keep = mapOf(core to JsonObject(mapOf("sessions" to views(sessions)))))
    }

    private fun views(sessions: List<String>) = JsonObject(sessions.associate { text ->
        val view = json.parseToJsonElement(text) as JsonObject
        view["id"].str()!! to view
    })

    fun launch() {
        activity = Robolectric.buildActivity(MainActivity::class.java).setup()
        settle()
    }

    /** The app's process starts again: only what it saved survives. */
    fun restart() {
        activity.pause().stop().destroy()
        val conns = flow<Map<String, MachineConn>>(app.hub, "conns").value
        scope.coroutineContext.cancelChildren()
        val store = Store(app)
        set(app, "store", store)
        set(app, "hub", Hub(store, scope))
        flow<Map<String, MachineConn>>(app.hub, "conns").value = conns
        launch()
    }

    fun screenshot(): Bitmap = activity.get().window.decorView.let { screen ->
        createBitmap(screen.width, screen.height).also { screen.draw(Canvas(it)) }
    }

    /** Lets animations and delayed grid reports finish, and draws: a terminal takes input after its first drawn frame. */
    fun settle() {
        repeat(2) {
            rule.waitForIdle()
            ShadowLooper.idleMainLooper(500, TimeUnit.MILLISECONDS)
            rule.waitForIdle()
            screenshot()
        }
        // Touches carry the Compose clock; a lag behind the system clock would read as a long press.
        rule.mainClock.advanceTimeBy((SystemClock.uptimeMillis() - rule.mainClock.currentTime).coerceAtLeast(0))
    }

    fun back() {
        activity.get().onBackPressedDispatcher.onBackPressed()
        settle()
    }

    fun resizeTo(qualifiers: String) {
        RuntimeEnvironment.setQualifiers(qualifiers)
        activity.configurationChange(Configuration(app.resources.configuration))
        settle()
    }

    fun showKeyboard(height: Int) {
        val insets = WindowInsetsCompat.Builder()
            .setInsets(WindowInsetsCompat.Type.ime(), Insets.of(0, 0, 0, height))
            .setVisible(WindowInsetsCompat.Type.ime(), height > 0)
            .build()
        ViewCompat.dispatchApplyWindowInsets(activity.get().window.decorView, insets)
        settle()
    }

    private fun set(target: Any, field: String, value: Any?) =
        target.javaClass.getDeclaredField(field).apply { isAccessible = true }.set(target, value)

    @Suppress("UNCHECKED_CAST")
    private fun <T> flow(target: Any, field: String) =
        target.javaClass.getDeclaredField(field).apply { isAccessible = true }.get(target) as MutableStateFlow<T>
}
