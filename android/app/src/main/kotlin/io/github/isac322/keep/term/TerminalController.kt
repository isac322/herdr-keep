package io.github.isac322.keep.term

import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import io.github.isac322.keep.core.AttachRequest
import io.github.isac322.keep.core.TermFrame
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.core.TermTheme
import io.github.isac322.keep.core.TerminalListener
import io.github.isac322.keep.core.TerminalSession
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.MachineConn
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.str
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.long
import io.github.isac322.keep.ui.K
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

sealed interface AttachState {
    data object Connecting : AttachState
    data object Live : AttachState
    data class Ended(val reason: String, val exitCode: Long?) : AttachState
    data class Error(val message: String) : AttachState
}

val terminalTheme = TermTheme(
    fg = K.termFg.toUInt(),
    bg = K.termBg.toUInt(),
    cursor = K.termCursor.toUInt(),
    palette = K.ansi.map { it.toInt().toUInt() },
)

/**
 * Keeps one terminal attached while its screen is visible: attaches when the
 * machine is online, re-attaches after drops, and batches frames to vsync.
 */
class TerminalController(
    private val conn: MachineConn,
    val address: String,
    initialFit: FitMode,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _frame = MutableStateFlow<TermFrame?>(null)
    val frame: StateFlow<TermFrame?> = _frame.asStateFlow()
    private val _state = MutableStateFlow<AttachState>(AttachState.Connecting)
    val state: StateFlow<AttachState> = _state.asStateFlow()
    private val _title = MutableStateFlow("")
    val title: StateFlow<String> = _title.asStateFlow()

    @Volatile private var session: TerminalSession? = null
    private var attachJob: Job? = null
    private var phoneCols = 0
    private var phoneRows = 0
    var fit: FitMode = initialFit
        private set

    var ctrlLatched = MutableStateFlow(false)
    var altLatched = MutableStateFlow(false)

    private val main = Handler(Looper.getMainLooper())
    private var frameScheduled = false
    private val frameCallback = Choreographer.FrameCallback {
        frameScheduled = false
        session?.let { _frame.value = it.snapshot() }
    }

    private val listener = object : TerminalListener {
        override fun onFrame() {
            main.post {
                if (!frameScheduled) {
                    frameScheduled = true
                    Choreographer.getInstance().postFrameCallback(frameCallback)
                }
            }
        }

        override fun onTitle(title: String) {
            _title.value = title
        }

        override fun onBell() {}

        override fun onClosed(reason: String) {
            main.post { onStreamClosed(reason) }
        }
    }

    fun start() {
        scope.launch {
            conn.state.map { it.status is ConnStatus.Online }.distinctUntilChanged().collect { online ->
                if (online) attach() else if (session != null) {
                    session = null
                    _state.value = AttachState.Connecting
                }
            }
        }
    }

    private fun attach() {
        if (attachJob?.isActive == true || session != null) return
        attachJob = scope.launch {
            _state.value = AttachState.Connecting
            // Wait for the view to report its grid before claiming a size.
            while (phoneCols == 0) delay(16)
            val m = conn.machine ?: return@launch
            val rec = conn.state.value.terminals[address]
            val phone = fit == FitMode.Phone
            val cols = if (phone) phoneCols else rec?.cols ?: phoneCols
            val rows = if (phone) phoneRows else rec?.rows ?: phoneRows
            try {
                val s = m.attach(AttachRequest(address, cols.toUShort(), rows.toUShort(), observe = false, resumed = !phone), terminalTheme, listener)
                session = s
                _state.value = AttachState.Live
                _frame.value = s.snapshot()
                if (!phone) followDesktopSize()
            } catch (e: Exception) {
                _state.value = AttachState.Error(e.message ?: e.toString())
            }
        }
    }

    private var followJob: Job? = null

    private fun followDesktopSize() {
        followJob?.cancel()
        followJob = scope.launch {
            conn.state.map { it.terminals[address]?.let { r -> r.cols to r.rows } }.distinctUntilChanged().collect { size ->
                if (size != null && fit == FitMode.Desktop) {
                    session?.setLocalSize(size.first.toUShort(), size.second.toUShort())
                }
            }
        }
    }

    private fun onStreamClosed(reason: String) {
        session = null
        val v = runCatching { json.parseToJsonElement(reason) }.getOrNull()
        val why = v["reason"].str() ?: "closed"
        when (why) {
            "exited", "killed", "finished" -> _state.value = AttachState.Ended(why, v["exit_code"].long())
            "detached" -> {}
            else -> {
                // Lost line, restart, or server stop: attach again once online.
                _state.value = AttachState.Connecting
                scope.launch {
                    delay(500)
                    if (conn.state.value.status is ConnStatus.Online) attach()
                }
            }
        }
    }

    /** The view measured a new grid for the phone. */
    fun onGrid(cols: Int, rows: Int) {
        phoneCols = cols
        phoneRows = rows
        if (fit == FitMode.Phone) session?.resize(cols.toUShort(), rows.toUShort())
    }

    fun setFit(mode: FitMode) {
        if (mode == fit) return
        fit = mode
        val s = session ?: return
        if (mode == FitMode.Phone && phoneCols > 0) {
            followJob?.cancel()
            s.resize(phoneCols.toUShort(), phoneRows.toUShort())
        } else {
            conn.state.value.terminals[address]?.let { s.setLocalSize(it.cols.toUShort(), it.rows.toUShort()) }
            followDesktopSize()
        }
    }

    fun takeModifiers(): Pair<Boolean, Boolean> {
        val c = ctrlLatched.value
        val a = altLatched.value
        if (c) ctrlLatched.value = false
        if (a) altLatched.value = false
        return c to a
    }

    fun text(t: String, ctrl: Boolean = false, alt: Boolean = false) = session?.sendText(t, ctrl, alt)
    fun key(k: TermKey, ctrl: Boolean = false, alt: Boolean = false, shift: Boolean = false) =
        session?.sendKey(k, ctrl, alt, shift)
    fun scroll(lines: Int) = session?.scroll(lines)
    fun scrollToBottom() = session?.scrollToBottom()
    fun copyText(lines: Int = 500): String = session?.text(lines.toUInt()) ?: ""

    /** Send a whole message: paste (bracketed when supported) then Enter. */
    fun submit(message: String): Boolean {
        val s = session ?: return false
        scope.launch {
            s.paste(message)
            delay(60)
            s.sendKey(TermKey.ENTER, false, false, false)
        }
        return true
    }

    fun paste(text: String) = session?.paste(text)

    fun isLive() = session != null

    fun close() {
        scope.cancel()
        session?.detach()
        session = null
    }
}
