package io.github.isac322.keep.term

import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import io.github.isac322.keep.core.AttachRequest
import io.github.isac322.keep.core.TermFrame
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.core.TermTheme
import io.github.isac322.keep.core.TerminalListener
import io.github.isac322.keep.core.TerminalSession
import io.github.isac322.keep.diag.Diag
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
import java.lang.ref.WeakReference

sealed interface AttachState {
    data object Connecting : AttachState
    data object Live : AttachState
    data class Ended(val reason: String, val exitCode: Long?) : AttachState
    data class Error(val message: String) : AttachState
}

/** The remote size claimed by this attachment, independent of the view's lifetime. */
internal class TerminalGridReport {
    private var sentCols = 0
    private var sentRows = 0

    fun reset(cols: Int = 0, rows: Int = 0) {
        sentCols = cols
        sentRows = rows
    }

    fun sendIfChanged(cols: Int, rows: Int, send: (Int, Int) -> Unit): Boolean {
        if (cols == sentCols && rows == sentRows) return false
        send(cols, rows)
        reset(cols, rows)
        return true
    }
}

private fun currentTerminalTheme() = TermTheme(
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
    private var gridReason = GridReason.Size
    private val gridReport = TerminalGridReport()
    private var canvas: WeakReference<TerminalCanvasView>? = null
    var fit: FitMode = initialFit
        private set

    val ctrlLatched = MutableStateFlow(false)
    val altLatched = MutableStateFlow(false)

    /**
     * Bumped whenever input that did not come from the live field reaches the PTY
     * (keys, key bar text, canvas typing, chords, pastes). The field mirrors only the run typed since then.
     */
    private val _lineEpoch = MutableStateFlow(0)
    val lineEpoch: StateFlow<Int> = _lineEpoch.asStateFlow()

    val cellWidthPx: Float? get() = canvas?.get()?.takeIf { it.isAttachedToWindow }?.cellW

    internal fun bindCanvas(view: TerminalCanvasView) {
        canvas = WeakReference(view)
    }

    internal fun toggleKeyboard() {
        val view = canvas?.get()?.takeIf { it.isAttachedToWindow } ?: return
        if (ViewCompat.getRootWindowInsets(view)?.isVisible(WindowInsetsCompat.Type.ime()) == true) {
            view.hideKeyboard()
        } else {
            view.showKeyboard()
        }
    }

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
                    clearModifiers()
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
                val wasLight = K.isLight
                val s = m.attach(
                    AttachRequest(address, cols.toUShort(), rows.toUShort(), observe = false, resumed = !phone),
                    currentTerminalTheme(),
                    listener,
                )
                session = s
                // A phone attach already claims its requested grid. A resumed desktop attach does not.
                if (phone && fit == FitMode.Phone) gridReport.reset(cols, rows) else gridReport.reset()
                if (phone) logGrid(cols, rows, GridReason.Size, remote = true)
                // A committed pane resize or fit change can arrive while the attach is suspended.
                if (fit == FitMode.Phone && sendPhoneGrid(s)) logGrid(phoneCols, phoneRows, gridReason, remote = true)
                if (K.isLight != wasLight) applyTheme()
                _state.value = AttachState.Live
                _frame.value = s.snapshot()
                if (fit == FitMode.Desktop) followDesktopSize()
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
        clearModifiers()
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

    /** Apply fit and geometry together once the view has stopped changing. */
    internal fun onGrid(size: GridSize, mode: FitMode, reason: GridReason) {
        phoneCols = size.cols
        phoneRows = size.rows
        gridReason = reason
        val fitChanged = mode != fit
        fit = mode
        val s = session
        if (s != null && fitChanged) {
            if (mode == FitMode.Phone) {
                followJob?.cancel()
            } else {
                // Desktop follows external sizes; the next phone grid must claim control again.
                gridReport.reset()
                conn.state.value.terminals[address]?.let { s.setLocalSize(it.cols.toUShort(), it.rows.toUShort()) }
                followDesktopSize()
            }
        }
        val remote = s != null && mode == FitMode.Phone && sendPhoneGrid(s)
        logGrid(size.cols, size.rows, reason, remote)
    }

    private fun logGrid(cols: Int, rows: Int, reason: GridReason, remote: Boolean) {
        Diag.event("term.grid", "cols" to cols, "rows" to rows, "reason" to reason.wire, "remote" to remote)
    }

    private fun sendPhoneGrid(s: TerminalSession): Boolean =
        gridReport.sendIfChanged(phoneCols, phoneRows) { cols, rows -> s.resize(cols.toUShort(), rows.toUShort()) }

    /** Repaint the live terminal without changing its grid or claiming the PTY size. */
    fun applyTheme() {
        session?.setTheme(currentTerminalTheme())
    }

    fun takeModifiers(): Pair<Boolean, Boolean> {
        val c = ctrlLatched.value
        val a = altLatched.value
        if (c) ctrlLatched.value = false
        if (a) altLatched.value = false
        return c to a
    }

    private fun clearModifiers() {
        ctrlLatched.value = false
        altLatched.value = false
    }

    internal fun barKey(k: TermKey, ctrl: Boolean, alt: Boolean, shift: Boolean) {
        val (latchedCtrl, latchedAlt) = takeModifiers()
        key(k, ctrl || latchedCtrl, alt || latchedAlt, shift)
    }

    internal fun barCharacter(value: String, ctrl: Boolean, alt: Boolean) {
        val (latchedCtrl, latchedAlt) = takeModifiers()
        text(value, ctrl || latchedCtrl, alt || latchedAlt)
    }

    fun text(t: String, ctrl: Boolean = false, alt: Boolean = false) {
        _lineEpoch.value++
        session?.sendText(t, ctrl, alt)
    }

    fun key(k: TermKey, ctrl: Boolean = false, alt: Boolean = false, shift: Boolean = false) {
        _lineEpoch.value++
        session?.sendKey(k, ctrl, alt, shift)
    }

    /**
     * Live field edits: the field already shows them, so they must not reset it.
     * Latched Ctrl/Alt turns the first inserted character into a chord and resets the field.
     * Returns false when nothing is attached, so the field can keep its text.
     */
    internal fun fieldEdit(backspaces: Int, inserted: String): Boolean {
        val s = session ?: return false
        repeat(backspaces) { s.sendKey(TermKey.BACKSPACE, false, false, false) }
        if (inserted.isEmpty()) return true
        val (ctrl, alt) = takeModifiers()
        if (ctrl || alt) {
            val first = inserted.offsetByCodePoints(0, 1)
            _lineEpoch.value++
            s.sendText(inserted.substring(0, first), ctrl, alt)
            if (first < inserted.length) s.sendText(inserted.substring(first), false, false)
        } else if (inserted.length > 1 && inserted.contains('\n')) {
            s.paste(inserted)
        } else {
            s.sendText(inserted, false, false)
        }
        return true
    }

    internal fun fieldKey(k: TermKey): Boolean {
        val s = session ?: return false
        val (ctrl, alt) = takeModifiers()
        s.sendKey(k, ctrl, alt, false)
        return true
    }

    fun scroll(lines: Int) = session?.scroll(lines)
    fun scrollToBottom() = session?.scrollToBottom()
    internal fun copyScreen(): String? = canvas?.get()?.screenText()
    internal fun dismissSelection() { canvas?.get()?.clearSelection() }

    internal fun select(range: TerminalRange) {
        session?.select(range.start.row, range.start.col.toUShort(), range.end.row, range.end.col.toUShort())
    }

    internal fun clearSelection() { session?.clearSelection() }
    internal fun selectionText(): String = session?.selectionText().orEmpty()

    internal fun barPaste(message: String, enter: Boolean = false): Boolean {
        val s = session ?: return false
        clearModifiers()
        _lineEpoch.value++
        if (enter) pasteThenEnter(s, message) else s.paste(message)
        return true
    }

    private fun pasteThenEnter(s: TerminalSession, message: String) {
        scope.launch {
            s.paste(message)
            delay(60)
            if (session === s) s.sendKey(TermKey.ENTER, false, false, false)
        }
    }

    fun paste(text: String) {
        _lineEpoch.value++
        session?.paste(text)
    }

    fun isLive() = session != null

    fun close() {
        scope.cancel()
        session?.detach()
        session = null
        canvas = null
        clearModifiers()
    }
}
