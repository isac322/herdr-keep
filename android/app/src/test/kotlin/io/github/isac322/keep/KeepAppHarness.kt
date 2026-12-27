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
import io.github.isac322.keep.core.FolderPage
import io.github.isac322.keep.core.HubView
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.MachineState
import io.github.isac322.keep.core.NewThread
import io.github.isac322.keep.core.NoHandle
import io.github.isac322.keep.core.Session
import io.github.isac322.keep.core.SessionCommand
import io.github.isac322.keep.core.TermFrame
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.core.TermLine
import io.github.isac322.keep.core.TermRun
import io.github.isac322.keep.core.TermTheme
import io.github.isac322.keep.core.TerminalListener
import io.github.isac322.keep.core.TerminalSession
import io.github.isac322.keep.core.defaultAgents
import io.github.isac322.keep.data.ConnSnapshot
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.Hub
import io.github.isac322.keep.data.MachineConn
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.data.Store
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.str
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.flow.MutableStateFlow
import org.robolectric.Robolectric
import org.robolectric.RuntimeEnvironment
import org.robolectric.android.controller.ActivityController
import org.robolectric.shadows.ShadowLooper
import java.util.concurrent.TimeUnit

const val WIDE = "w875dp-h971dp-320dpi"
const val COVER = "w411dp-h900dp-420dpi"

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

    val commands = mutableListOf<SessionCommand>()
    val started = mutableListOf<NewThread>()

    /** Holds the end of every start back until it completes. A failure it completes with is the answer. */
    var startGate: CompletableDeferred<Unit>? = null
    var agents = defaultAgents()
    /** Holds the end of every command back until it completes. */
    var commandGate: CompletableDeferred<Unit>? = null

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
    override fun activate() = Unit
    override fun retire() = Unit
    override fun refresh() = Unit
    override fun checkKeepd() = Unit
    override suspend fun disconnect() = Unit
    override suspend fun finish() = Unit
    override suspend fun ping(timeoutMs: UInt) = true
    override fun isConnected() = true
    override suspend fun runSession(view: HubView, session: Session, command: SessionCommand) {
        commands += command
        commandGate?.await()
    }
    override suspend fun preview(coreId: String, tabId: String) = emptyList<String>()
    override suspend fun readFavicon(coreId: String, path: String): ByteArray? = null
    override suspend fun probeAgents(coreId: String) = agents
    val deleted = mutableListOf<String>()

    /** Holds a deletion back until it completes. A failure it completes with is the answer. */
    var deleteGate: CompletableDeferred<Unit>? = null
    override suspend fun deleteThread(coreId: String, tabId: String) {
        deleted += tabId
        deleteGate?.await()
    }
    override suspend fun newThread(new: NewThread): String {
        started += new
        startGate?.await()
        return "new"
    }
    override suspend fun listFolders(coreId: String, path: String, query: String, offset: Int) =
        FolderPage("/work/fresh", emptyList(), false)
    override suspend fun addProject(coreId: String, folder: String) = true
}

/** Facts of herdr-keepd about project folders that are repositories; those of one name are one repository. */
fun projectFacts(folders: List<String>, now: Long = System.currentTimeMillis()) = """"projects":{${
    folders.withIndex().joinToString(",") { (i, f) -> """"$f":{"key":"$f","folder":"$f","updatedAt":${now - i * 7_200_000L}}""" }
}},"git_cache":{${
    folders.joinToString(",") { """"$it":{"root":"$it","isGit":true,"repoIdentity":"test/${it.substringAfterLast('/')}"}""" }
}},"""

/** Reports the threads [sessions] of machine [core] to this state, each with the terminal `<id>-term`. */
fun MachineState.playThreads(core: String, sessions: List<String>, project: String = "tool", facts: String = "") {
    val views = sessions.associateBy { json.parseToJsonElement(it)["id"].str()!! }
    fun <T> Iterable<T>.array(text: (T) -> String) = joinToString(",", "[", "]", transform = text)
    val tabs = views.keys.array { """{"id":"$it","name":"$it","root":{"id":"$it-pane","content":{"terminal":"$it-term"}}}""" }
    play(
        terminals = views.keys.array { """{"address":"$it-term","cols":80,"rows":24}""" },
        docs = mapOf(core to """{"spaces":[{"id":"space","name":"$project","folder":"/work/tool","tabs":$tabs}]}"""),
        keep = """{"local_core_id":"$core","machines":[{"core_id":"$core",$facts"sessions":{${
            views.entries.joinToString(",") { (id, view) -> "\"$id\":$view" }
        }}}]}""",
    )
}

/**
 * Runs the real activity over a machine that is already online, without a network. The core's rules
 * are the real ones; only the connection and its terminals are played.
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
    fun addMachine(core: String, sessions: List<String>, project: String = "tool", facts: String = "") {
        val entry = MachineEntry(core, "Machine $core", "$core.test", user = "me", pinnedHostKey = "SHA256:$core")
        val conn = MachineConn(entry, app.store, scope, unlock = { false }, onPinned = {})
        val machine = FakeMachine().also { machines[core] = it }
        set(conn, "machine", machine)
        flow<ConnSnapshot>(conn, "_state").value = ConnSnapshot(
            status = ConnStatus.Online(ConnectInfo("SHA256:$core", false, core, core, "0", emptyList(), KeepdInfo(true, "0", null, false))),
        )
        conn.reported.playThreads(core, sessions, project, facts)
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
    fun update(core: String, sessions: List<String>, facts: String = "") {
        checkNotNull(app.hub.conn(core)).reported.playThreads(core, sessions, facts = facts)
    }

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

    /** The activity is destroyed and opened again later; the process lives on. */
    fun reopenAfter(minutes: Long) {
        activity.pause().stop().destroy()
        ShadowLooper.idleMainLooper(minutes, TimeUnit.MINUTES)
        // Otherwise the new screen would live through these minutes too.
        syncClocks()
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
            // Views time by the main looper, Compose by its own clock.
            rule.mainClock.advanceTimeBy(500)
            rule.waitForIdle()
            screenshot()
        }
        syncClocks()
    }

    /**
     * Touches carry the Compose clock, and views compare them with the system clock: a tap would read as a
     * long press if Compose is behind, and a long press as a tap if it is ahead. Either clock can be ahead:
     * drawing moves only the system clock, and waiting for another thread moves only the Compose clock.
     */
    fun syncClocks() {
        val lag = SystemClock.uptimeMillis() - rule.mainClock.currentTime
        if (lag > 0) rule.mainClock.advanceTimeBy(lag) else ShadowLooper.idleMainLooper(-lag, TimeUnit.MILLISECONDS)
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
