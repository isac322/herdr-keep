package io.github.isac322.keep.term

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Choreographer
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import io.github.isac322.keep.core.AttachRequest
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.TermFrame
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.core.TermTheme
import io.github.isac322.keep.core.TerminalListener
import io.github.isac322.keep.core.TerminalSession
import io.github.isac322.keep.diag.Diag
import io.github.isac322.keep.diag.TerminalAttachStage
import io.github.isac322.keep.diag.TerminalAttachTrace
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.MachineConn
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.str
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.long
import io.github.isac322.keep.ui.K
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.lang.ref.WeakReference

sealed interface AttachState {
    data object Connecting : AttachState
    data object Live : AttachState
    data class Ended(val reason: String, val exitCode: Long?) : AttachState
    data class Error(val message: String) : AttachState
}

internal data class TerminalDisplay(val frame: TermFrame, val preview: Boolean = false, val generation: Any? = null)

private data class CachedTerminalFrame(val frame: TermFrame, val coreId: String, val fit: FitMode, val light: Boolean)
private val previews = TerminalPreviewCache<CachedTerminalFrame>(now = SystemClock::elapsedRealtimeNanos)
private val previewHandler by lazy { Handler(Looper.getMainLooper()) }
private val expirePreviews = object : Runnable {
    override fun run() {
        previews.expire()?.let { previewHandler.postDelayed(this, nanosToDelay(it)) }
    }
}
private fun nanosToDelay(nanos: Long) = (nanos + 999_999L) / 1_000_000L

/** Hand off navigation timing once without sending the selected identity to diagnostics. */
internal object TerminalSelectionTiming {
    private var pending: Pair<String, Long>? = null

    fun selected(key: String) {
        pending = key to System.nanoTime()
    }

    internal fun consume(key: String): Long? {
        val (candidate, at) = pending ?: return null
        if (System.nanoTime() - at >= 10_000_000_000L) {
            pending = null
            return null
        }
        if (key != candidate) return null
        pending = null
        return at
    }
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
    private val coreId: String,
    private val startedAt: Long = System.nanoTime(),
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val peerAlias = address.substringBefore('/', missingDelimiterValue = "")
    private var warmMachine: Machine? = null
    private var warmPreview = onlineMachine()?.let { owner ->
        previews.get(conn, owner, address)?.takeIf { previewMatches(it.frame, initialFit) }
            ?.also { warmMachine = owner }
    }
    private val _frame = MutableStateFlow(warmPreview?.let { TerminalDisplay(it.frame.frame, preview = true) })
    internal val frame: StateFlow<TerminalDisplay?> = _frame.asStateFlow()
    private val _state = MutableStateFlow<AttachState>(AttachState.Connecting)
    val state: StateFlow<AttachState> = _state.asStateFlow()

    private var trace: TerminalAttachTrace? = null
    private var machine: Machine? = null
    private var attempt: Attempt? = null
    private var retry: Job? = null
    private var closed = false
    private var previewDrawn = false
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
        } else if (isLive()) {
            view.showKeyboard()
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var followJob: Job? = null

    private fun onlineMachine(): Machine? =
        if (conn.state.value.status is ConnStatus.Online) conn.machine else null

    private inner class Attempt(val machine: Machine, val trace: TerminalAttachTrace) : TerminalListener {
        val generation = Any()
        var session: TerminalSession? = null
        var framePending = false
        var frameScheduled = false
        var emptyFrameFallback: Job? = null
        var hasFirstFrame = false
        var drawn = false
        var themeLight = false
        var frameLight = false
        val vsync = Choreographer.FrameCallback {
            frameScheduled = false
            if (isCurrent()) publishFrame()
        }

        fun isCurrent() = attempt === this && onlineMachine() === machine

        override fun onFrame() {
            main.post {
                if (!isCurrent()) return@post
                framePending = true
                if (!hasFirstFrame) {
                    // The first real frame need not wait another display cycle.
                    publishFrame()
                } else if (!frameScheduled) {
                    frameScheduled = true
                    Choreographer.getInstance().postFrameCallback(vsync)
                }
            }
        }

        override fun onTitle(title: String) {}
        override fun onBell() {}
        override fun onClosed(reason: String) {
            main.post { if (attempt === this) onStreamClosed(this, reason) }
        }

        fun publishFrame(allowEmpty: Boolean = false) {
            val s = session ?: return
            if (s.isClosed() || (!framePending && (!allowEmpty || hasFirstFrame))) return
            val snapshot = s.snapshot()
            frameLight = themeLight
            clearPreview()
            _frame.value = TerminalDisplay(snapshot, generation = generation)
            if (!hasFirstFrame) {
                hasFirstFrame = true
                emptyFrameFallback?.cancel()
                if (!framePending) trace.mark(TerminalAttachStage.InitialSnapshot)
                trace.mark(TerminalAttachStage.FirstFrame)
            }
            framePending = false
        }

        fun activate() {
            val s = session ?: return
            if (!isCurrent() || s.isClosed()) return
            clearModifiers()
            _state.value = AttachState.Live
            trace.mark(TerminalAttachStage.Usable)
            if (fit == FitMode.Phone && sendPhoneGrid(s)) logGrid(phoneCols, phoneRows, gridReason, remote = true)
            if (K.isLight != themeLight) applyTheme()
            if (fit == FitMode.Desktop) {
                gridReport.reset()
                followDesktopSize(this)
            }
        }
    }

    fun start() {
        beginTrace(startedAt)
        warmPreview?.expiresAt?.let { expiresAt ->
            scope.launch {
                val remaining = expiresAt - SystemClock.elapsedRealtimeNanos()
                if (remaining > 0) delay(nanosToDelay(remaining))
                clearPreview()
            }
        }
        scope.launch {
            conn.state.map { onlineMachine() }.distinctUntilChanged().collect(::onMachine)
        }
    }

    private fun clearPreview() {
        if (warmPreview == null) return
        warmPreview = null
        warmMachine = null
        if (_frame.value?.preview == true) _frame.value = null
    }

    private fun previewMatches(frame: CachedTerminalFrame, mode: FitMode): Boolean {
        val snapshot = conn.state.value
        return frame.coreId == coreId && frame.fit == mode && frame.light == K.isLight &&
            snapshot.terminals.containsKey(address) &&
            (snapshot.localCoreId == coreId || (peerAlias.isNotEmpty() && snapshot.aliases[coreId] == peerAlias))
    }

    internal fun canDisplayPreview(mode: FitMode): Boolean =
        warmPreview?.let { SystemClock.elapsedRealtimeNanos() - it.expiresAt < 0 &&
            onlineMachine() === warmMachine && previewMatches(it.frame, mode) } == true

    private fun beginTrace(startedAt: Long = System.nanoTime()) {
        trace = Diag.terminalAttach(startedAt).also {
            it.mark(TerminalAttachStage.Init)
            if (phoneCols > 0) it.mark(TerminalAttachStage.Grid)
        }
    }

    private fun onMachine(online: Machine?) {
        if (online !== machine) {
            if (machine != null) {
                attempt?.let(::disposeAttempt)
                retry?.cancel()
                retry = null
                if (_state.value is AttachState.Ended) {
                    machine = online
                    return
                }
                _state.value = AttachState.Connecting
                _frame.value = null
                beginTrace()
            }
            machine = online
            if (online != null) trace?.mark(TerminalAttachStage.MachineReady)
        }
        if (online !== warmMachine) clearPreview()
        maybeAttach()
    }

    private fun maybeAttach() {
        val m = machine ?: return
        if (closed || onlineMachine() !== m || phoneCols == 0 || attempt != null ||
            retry?.isActive == true || _state.value != AttachState.Connecting) return
        val a = Attempt(m, checkNotNull(trace))
        attempt = a
        scope.launch {
            val rec = conn.state.value.terminals[address]
            val phone = fit == FitMode.Phone
            val cols = if (phone) phoneCols else rec?.cols ?: phoneCols
            val rows = if (phone) phoneRows else rec?.rows ?: phoneRows
            a.themeLight = K.isLight
            val theme = currentTerminalTheme()
            a.trace.mark(TerminalAttachStage.Request)
            try {
                // Collect the result even if we leave while the RPC is in flight, so a late
                // attachment is detached instead of remaining open on the remote machine.
                val s = withContext(NonCancellable) {
                    m.attach(
                        AttachRequest(address, cols.toUShort(), rows.toUShort(), observe = false, resumed = !phone),
                        theme,
                        a,
                    )
                }
                if (!a.isCurrent()) {
                    s.detach()
                    return@launch
                }
                a.trace.mark(TerminalAttachStage.Reply)
                a.session = s
                // A phone attach claims its requested grid. A resumed desktop attach does not.
                if (phone) {
                    gridReport.reset(cols, rows)
                    logGrid(cols, rows, GridReason.Size, remote = true)
                } else gridReport.reset()
                a.publishFrame() // A listener notification may already have arrived.
                if (!a.hasFirstFrame) a.emptyFrameFallback = scope.launch {
                    // A confirmed attach may be silent. The local engine's fresh snapshot, never
                    // the preview, can become usable even when the PTY hasn't emitted output.
                    delay(250)
                    if (a.isCurrent()) a.publishFrame(allowEmpty = true)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (a.isCurrent()) fail(a, e.message ?: e.toString())
            }
        }
    }

    private fun followDesktopSize(a: Attempt) {
        followJob?.cancel()
        followJob = scope.launch {
            conn.state.map { it.terminals[address]?.let { r -> r.cols to r.rows } }.distinctUntilChanged().collect { size ->
                if (size != null && a.isCurrent() && fit == FitMode.Desktop) {
                    a.session?.setLocalSize(size.first.toUShort(), size.second.toUShort())
                }
            }
        }
    }

    private fun disposeAttempt(a: Attempt) {
        attempt = null
        a.emptyFrameFallback?.cancel()
        followJob?.cancel()
        if (a.frameScheduled) Choreographer.getInstance().removeFrameCallback(a.vsync)
        previews.remove(conn, a.machine, address)
        clearModifiers()
        a.session?.detach()
    }

    private fun fail(a: Attempt, message: String) {
        a.trace.mark(TerminalAttachStage.Failed)
        disposeAttempt(a)
        clearPreview()
        _frame.value = null
        _state.value = AttachState.Error(message)
    }

    private fun onStreamClosed(a: Attempt, reason: String) {
        disposeAttempt(a)
        clearPreview()
        val v = runCatching { json.parseToJsonElement(reason) }.getOrNull()
        val why = v["reason"].str() ?: "closed"
        when (why) {
            "exited", "killed", "finished" -> {
                _state.value = AttachState.Ended(why, v["exit_code"].long())
            }
            else -> {
                _frame.value = null
                _state.value = AttachState.Connecting
                beginTrace()
                if (onlineMachine() === a.machine) trace?.mark(TerminalAttachStage.MachineReady)
                // Back off if an online machine drops the stream; a new connection can go immediately.
                retry = scope.launch {
                    delay(500)
                    retry = null
                    maybeAttach()
                }
            }
        }
    }

    private fun liveSession(): TerminalSession? =
        if (_state.value != AttachState.Live) null else attempt?.takeIf { it.isCurrent() }?.session?.takeUnless { it.isClosed() }

    internal fun onFrameDrawn(display: TerminalDisplay): Boolean {
        if (display.preview) {
            if (_frame.value !== display) return false
            if (!previewDrawn) {
                previewDrawn = true
                trace?.mark(TerminalAttachStage.Preview)
            }
            return true
        }
        // A busy PTY can publish the next frame before Compose draws the previous one.
        val a = attempt ?: return false
        if (!a.isCurrent() || display.generation !== a.generation) return false
        if (!a.drawn) {
            a.drawn = true
            main.post { a.activate() }
        }
        return true
    }

    internal fun liveLease(): Any? = attempt?.takeIf { isLive() }

    internal fun retryAttach() {
        if (_state.value !is AttachState.Error || onlineMachine() == null) return
        beginTrace()
        trace?.mark(TerminalAttachStage.MachineReady)
        _state.value = AttachState.Connecting
        maybeAttach()
    }

    /** Report the first grid immediately; apply subsequent fit and geometry changes together. */
    internal fun onGrid(size: GridSize, mode: FitMode, reason: GridReason) {
        if (phoneCols == 0) trace?.mark(TerminalAttachStage.Grid)
        phoneCols = size.cols
        phoneRows = size.rows
        gridReason = reason
        val fitChanged = mode != fit
        fit = mode
        val s = liveSession()
        if (s != null && fitChanged) {
            if (mode == FitMode.Phone) {
                followJob?.cancel()
            } else {
                // Desktop follows external sizes; the next phone grid must claim control again.
                gridReport.reset()
                conn.state.value.terminals[address]?.let { s.setLocalSize(it.cols.toUShort(), it.rows.toUShort()) }
                attempt?.let(::followDesktopSize)
            }
        }
        val remote = s != null && mode == FitMode.Phone && sendPhoneGrid(s)
        logGrid(size.cols, size.rows, reason, remote)
        maybeAttach()
    }

    private fun logGrid(cols: Int, rows: Int, reason: GridReason, remote: Boolean) {
        Diag.event("term.grid", "cols" to cols, "rows" to rows, "reason" to reason.wire, "remote" to remote)
    }

    private fun sendPhoneGrid(s: TerminalSession): Boolean =
        gridReport.sendIfChanged(phoneCols, phoneRows) { cols, rows -> s.resize(cols.toUShort(), rows.toUShort()) }

    /** Repaint the live terminal without changing its grid or claiming the PTY size. */
    fun applyTheme() {
        val s = liveSession() ?: return
        attempt?.themeLight = K.isLight
        s.setTheme(currentTerminalTheme())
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
        if (!isLive()) return
        val (latchedCtrl, latchedAlt) = takeModifiers()
        key(k, ctrl || latchedCtrl, alt || latchedAlt, shift)
    }

    internal fun barCharacter(value: String, ctrl: Boolean, alt: Boolean) {
        if (!isLive()) return
        val (latchedCtrl, latchedAlt) = takeModifiers()
        text(value, ctrl || latchedCtrl, alt || latchedAlt)
    }

    fun text(t: String, ctrl: Boolean = false, alt: Boolean = false) {
        val s = liveSession() ?: return
        _lineEpoch.value++
        s.sendText(t, ctrl, alt)
    }

    fun key(k: TermKey, ctrl: Boolean = false, alt: Boolean = false, shift: Boolean = false) {
        val s = liveSession() ?: return
        _lineEpoch.value++
        s.sendKey(k, ctrl, alt, shift)
    }

    /**
     * Live field edits: the field already shows them, so they must not reset it.
     * Latched Ctrl/Alt turns the first inserted character into a chord and resets the field.
     * Returns false when nothing is attached, so the field can keep its text.
     */
    internal fun fieldEdit(backspaces: Int, inserted: String): Boolean {
        val s = liveSession() ?: return false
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
        val s = liveSession() ?: return false
        val (ctrl, alt) = takeModifiers()
        s.sendKey(k, ctrl, alt, false)
        return true
    }

    fun scroll(lines: Int) = liveSession()?.scroll(lines)
    fun scrollToBottom() = liveSession()?.scrollToBottom()
    internal fun copyScreen(): String? = if (isLive()) canvas?.get()?.screenText() else null
    internal fun dismissSelection() { canvas?.get()?.clearSelection() }
    internal fun copySelection(): String? = canvas?.get()?.copySelection()
    internal fun selectAll() { canvas?.get()?.selectAll() }
    internal fun openSelectedLink() { canvas?.get()?.openSelectedLink() }

    internal fun select(range: TerminalRange) {
        liveSession()?.select(range.start.row, range.start.col.toUShort(), range.end.row, range.end.col.toUShort())
    }

    internal fun clearSelection() { liveSession()?.clearSelection() }
    internal fun selectionText(): String = liveSession()?.selectionText().orEmpty()

    internal fun barPaste(message: String, enter: Boolean = false): Boolean {
        val s = liveSession() ?: return false
        clearModifiers()
        _lineEpoch.value++
        if (enter) pasteThenEnter(s, message) else s.paste(message)
        return true
    }

    private fun pasteThenEnter(s: TerminalSession, message: String) {
        scope.launch {
            s.paste(message)
            delay(60)
            if (liveSession() === s) s.sendKey(TermKey.ENTER, false, false, false)
        }
    }

    fun paste(text: String) {
        val s = liveSession() ?: return
        _lineEpoch.value++
        s.paste(text)
    }

    fun isLive() = liveSession() != null

    fun close() {
        closed = true
        val a = attempt
        val lastLive = _frame.value?.takeUnless { it.preview }?.takeIf { a != null && isLive() }
        if (a != null) {
            disposeAttempt(a)
            if (lastLive != null) {
                previews.put(conn, a.machine, address, CachedTerminalFrame(lastLive.frame, coreId, fit, a.frameLight))
                if (!previewHandler.hasCallbacks(expirePreviews)) {
                    previewHandler.postDelayed(expirePreviews, nanosToDelay(TERMINAL_PREVIEW_LIFETIME_NS))
                }
            }
        }
        scope.cancel()
        clearPreview()
        _frame.value = null
        canvas = null
    }
}
