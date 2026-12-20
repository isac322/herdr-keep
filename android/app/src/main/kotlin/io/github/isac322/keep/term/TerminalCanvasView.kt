package io.github.isac322.keep.term

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.net.Uri
import android.text.InputType
import android.view.HapticFeedbackConstants
import android.view.GestureDetector
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.OverScroller
import android.widget.Toast
import androidx.compose.ui.graphics.toArgb
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import io.github.isac322.keep.R
import io.github.isac322.keep.core.TermFrame
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.core.TermRun
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.diag.Diag
import io.github.isac322.keep.ui.K
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Draws a [TermFrame] on a monospace cell grid and turns touch, IME and
 * hardware-keyboard input into terminal input.
 *
 * IME text is composed in place at the cursor (Hangul, kana, …) and only sent
 * when the keyboard commits it, so the program never sees half-built syllables.
 */
@SuppressLint("ViewConstructor")
internal class TerminalCanvasView(context: Context, private val sink: Sink) : View(context) {

    interface Sink {
        fun onGrid(size: GridSize, fit: FitMode, reason: GridReason)
        fun text(text: String, ctrl: Boolean, alt: Boolean)
        fun key(key: TermKey, ctrl: Boolean, alt: Boolean, shift: Boolean)
        fun scroll(lines: Int)
        fun select(range: TerminalRange)
        fun selectionText(): String
        fun selectionChanged(active: Boolean)
        fun selectionActionsChanged(hasLink: Boolean?)
        fun clearSelection()
        fun inputLease(): Any?
        fun canDisplayPreview(): Boolean
        fun requestComposer(): Boolean
        fun onFrameDrawn(display: TerminalDisplay): Boolean
        fun zoom(factor: Float)
        /** Modifiers latched on the on-screen key bar; consumed by the next key. */
        fun takeModifiers(): Pair<Boolean, Boolean>
    }

    private var display: TerminalDisplay? = null
    private var live = false
    private var reportedDraw = false

    private fun inputLease() = if (live) sink.inputLease() else null
    private fun interactive() = inputLease() != null

    fun show(display: TerminalDisplay?, live: Boolean) {
        val interactive = live && display != null && !display.preview
        if (this.live != interactive) {
            this.live = interactive
            if (!interactive) {
                reportedDraw = false
                clearSelection()
                preedit = ""
                scroller.forceFinished(true)
                deferredScroll = 0f
                scrollAcc = 0f
            }
            if (hasFocus() && isAttachedToWindow) {
                context.getSystemService(InputMethodManager::class.java).restartInput(this)
            }
            invalidate()
        }
        if (display == null || display.preview != this.display?.preview || display.generation !== this.display?.generation) {
            reportedDraw = false
        }
        this.display = display
        frame = display?.frame
    }

    private var frame: TermFrame? = null
        set(value) {
            if (field === value) {
                invalidatesSkipped++
                return
            }
            val previous = field
            field = value
            val selected = selection
            if (selected != null) {
                val latest = value?.selection?.toRange()
                if (value == null || latest == null) clearSelection()
                else {
                    selection = latest
                    val viewportMoved = previous?.displayOffset != value.displayOffset || previous.cursorRow != value.cursorRow
                    when {
                        dragMoving && viewportMoved -> extendSelection()
                        !draggingSelection && selected != latest -> refreshSelectionActions()
                    }
                }
            }
            invalidate()
        }

    var defaultBg = K.termBg
        set(value) {
            if (field != value) {
                field = value
                invalidate()
            }
        }

    private var fitColumns = 0
    private var fit = FitMode.Phone
    private var fontSizeSp = 12f

    private fun spToPx(sp: Float) = android.util.TypedValue.applyDimension(android.util.TypedValue.COMPLEX_UNIT_SP, sp, resources.displayMetrics)
    private fun dp(dp: Int) = dp * resources.displayMetrics.density

    fun configure(font: Float, mode: FitMode, columns: Int) {
        val reason = when {
            fit != mode -> GridReason.Fit
            fontSizeSp != font -> GridReason.Font
            else -> null
        }
        val metricsChanged = fontSizeSp != font || fitColumns != columns
        fit = mode
        fontSizeSp = font
        fitColumns = columns
        if (metricsChanged) measureCells()
        if (reason != null) updateGrid(reason)
    }

    private val regular: Typeface
    private val bold: Typeface
    private val italic: Typeface

    init {
        TermFonts.init(resources)
        regular = TermFonts.regular
        bold = TermFonts.bold
        italic = TermFonts.italic
        isFocusable = true
        isFocusableInTouchMode = true
        contentDescription = context.getString(R.string.kb_terminal)
    }

    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply { typeface = regular }
    private val fillPaint = Paint()
    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }

    var cellW = 1f
        private set
    var cellH = 1f
        private set
    private var baseline = 0f
    private var phoneCellW = 1f
    private var phoneCellH = 1f
    private val gridPolicy = TerminalGridPolicy()
    private var pendingGridReason: GridReason? = null
    private var committedGrid: GridSize? = null
    private var imeVisible = false
    private var imeBucket = 0
    private val commitGrid = Runnable {
        val reason = pendingGridReason ?: return@Runnable
        val insets = ViewCompat.getRootWindowInsets(this)
        val (size, _) = gridPolicy.measure(width, height, imeOcclusion(insets), phoneCellW, phoneCellH, reason)
            ?: return@Runnable
        publishGrid(size, reason)
    }

    private fun publishGrid(size: GridSize, reason: GridReason) {
        pendingGridReason = null
        committedGrid = size
        sink.onGrid(size, fit, reason)
    }

    private fun measureCells() {
        val size = spToPx(fontSizeSp)
        textPaint.textSize = size
        textPaint.typeface = regular
        phoneCellW = textPaint.measureText("M")
        phoneCellH = textPaint.fontMetrics.let { (it.descent - it.ascent) * 1.12f }
        if (fitColumns > 0 && width > 0) textPaint.textSize = size * width / (fitColumns * phoneCellW)
        cellW = if (fitColumns > 0 && width > 0) width / fitColumns.toFloat() else phoneCellW
        val fm = textPaint.fontMetrics
        cellH = (fm.descent - fm.ascent) * 1.12f
        baseline = (cellH - (fm.descent - fm.ascent)) / 2f - fm.ascent
        linePaint.strokeWidth = max(1f, cellW / 8f)
        invalidate()
    }

    private fun imeOcclusion(insets: WindowInsetsCompat?): Int {
        if (insets == null) return 0
        val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
        val systemBars = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
        return (ime - systemBars).coerceAtLeast(0)
    }

    private val reportImeSettled = Runnable {
        Diag.event("term.ime", "visible" to imeVisible, "heightPx" to imeBucket)
        if (imeVisible) committedGrid?.let {
            Diag.event("term.grid", "cols" to it.cols, "rows" to it.rows, "reason" to GridReason.ImeHold.wire, "remote" to false)
        }
    }

    private fun reportIme(insets: WindowInsetsCompat?) {
        // Inset animations deliver one value per frame; report the state once it settles.
        val bucket = ((insets?.getInsets(WindowInsetsCompat.Type.ime())?.bottom ?: 0) / 64) * 64
        val visible = bucket > 0
        if (visible == imeVisible && bucket == imeBucket) return
        imeVisible = visible
        imeBucket = bucket
        removeCallbacks(reportImeSettled)
        postDelayed(reportImeSettled, 300)
    }

    private fun updateGrid(reason: GridReason? = null) {
        val insets = ViewCompat.getRootWindowInsets(this)
        reportIme(insets)
        val measurement = gridPolicy.measure(width, height, imeOcclusion(insets), phoneCellW, phoneCellH, reason)
        if (committedGrid == null && measurement != null) {
            publishGrid(measurement.first, measurement.second)
            return
        }
        pendingGridReason = measurement?.second ?: reason ?: pendingGridReason
        if (pendingGridReason != null && width > 0 && height > 0) {
            // Only a geometry change can schedule a send; layout insets alone cannot.
            // Let an in-flight claim settle after the last frame of the size transition.
            removeCallbacks(commitGrid)
            postDelayed(commitGrid, 150)
        }
    }

    override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets {
        reportIme(WindowInsetsCompat.toWindowInsetsCompat(insets, this))
        return super.onApplyWindowInsets(insets)
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (w != oldw) measureCells()
        updateGrid()
    }

    // --- drawing -----------------------------------------------------------------

    var focusedCursor = true
    var preedit: String = ""
        private set

    private val drawTimes = IntArray(201)
    private var drawCount = 0
    private var invalidatesSkipped = 0
    private val reportDraw = object : Runnable {
        override fun run() {
            if (drawCount > 0 || invalidatesSkipped > 0) {
                Diag.event("term.draw", "count" to drawCount, "p50Ms" to drawPercentile(50),
                    "p95Ms" to drawPercentile(95), "invalidatesSkipped" to invalidatesSkipped)
            }
            drawTimes.fill(0)
            drawCount = 0
            invalidatesSkipped = 0
            postDelayed(this, 10_000)
        }
    }

    private fun drawPercentile(percentile: Int): Float {
        if (drawCount == 0) return 0f
        var remaining = (drawCount * percentile + 99) / 100
        for (i in drawTimes.indices) {
            remaining -= drawTimes[i]
            if (remaining <= 0) return i / 2f
        }
        return 0f
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        updateGrid()
        postDelayed(reportDraw, 10_000)
    }

    override fun onDetachedFromWindow() {
        clearSelection()
        removeCallbacks(reportDraw)
        removeCallbacks(reportImeSettled)
        removeCallbacks(commitGrid)
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        val start = System.nanoTime()
        val painted = drawTerminal(canvas)
        val bucket = ((System.nanoTime() - start + 250_000) / 500_000).toInt().coerceIn(drawTimes.indices)
        drawTimes[bucket]++
        drawCount++
        if (painted && !reportedDraw) display?.let { reportedDraw = sink.onFrameDrawn(it) }
    }

    private fun gridTop(f: TermFrame) = terminalTop(height, cellH, f.rows.toInt(), f.cursorRow)

    private fun drawTerminal(canvas: Canvas): Boolean {
        // Compose hosts this view without clipping; never paint outside our bounds.
        canvas.clipRect(0f, 0f, width.toFloat(), height.toFloat())
        fillPaint.color = defaultBg
        canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), fillPaint)
        val f = frame ?: return false
        if (display?.preview == true && !sink.canDisplayPreview()) return false
        val top = gridTop(f)
        val selected = selection
        val offset = f.displayOffset.toInt()
        val first = floor(-top / cellH).toInt().coerceAtLeast(0)
        val last = ceil((height - top) / cellH).toInt().coerceAtMost(f.lines.size)
        for (r in first until last) {
            val line = f.lines[r]
            val y = top + r * cellH
            val row = r - offset
            val highlight = selected != null && row in selected.start.row..selected.end.row
            if (selected != null && highlight) {
                for (run in line.runs) drawRunBackground(canvas, run, y)
                val start = if (row == selected.start.row) selected.start.col else 0
                val end = if (row == selected.end.row) selected.end.col + 1 else f.cols.toInt()
                fillPaint.color = K.ring.copy(alpha = if (K.isLight) 0.26f else 0.42f).toArgb()
                canvas.drawRect(start * cellW, y, end * cellW, y + cellH, fillPaint)
            }
            for (run in line.runs) {
                if (!highlight) drawRunBackground(canvas, run, y)
                val flags = run.flags.toInt()
                if (flags and 32 != 0) continue
                val x = run.col.toInt() * cellW
                drawRun(canvas, run.text, run.fg.toInt(), flags, x, y, run.width.toInt())
                if (flags and 4 == 0 && run.uri?.let(::isWebLink) == true) {
                    underline(canvas, run.fg.toInt(), x, y, run.width.toInt())
                }
            }
        }
        if (live && f.cursorRow >= 0) {
            val x = f.cursorCol.toInt() * cellW
            val y = top + f.cursorRow * cellH
            if (preedit.isNotEmpty()) {
                val w = preeditCells(preedit) * cellW
                fillPaint.color = defaultBg
                canvas.drawRect(x, y, x + w, y + cellH, fillPaint)
                textPaint.typeface = regular
                textPaint.color = K.termFg
                canvas.drawText(preedit, x, y + baseline, textPaint)
                fillPaint.color = K.accentText.toArgb()
                canvas.drawRect(x, y + cellH - linePaint.strokeWidth * 1.5f, x + w, y + cellH, fillPaint)
            } else {
                if (focusedCursor) {
                    fillPaint.color = K.termCursor
                    fillPaint.alpha = 0x88
                    canvas.drawRect(x, y, x + cellW, y + cellH, fillPaint)
                } else {
                    linePaint.color = K.termCursor
                    linePaint.alpha = 0xCC
                    canvas.drawRect(x, y, x + cellW, y + cellH, linePaint)
                }
            }
        }
        if (selected != null && !draggingSelection) {
            drawHandle(canvas, selected.start, false)
            drawHandle(canvas, selected.end, true)
        }
        return true
    }

    private fun drawRunBackground(canvas: Canvas, run: TermRun, y: Float) {
        val bg = run.bg.toInt()
        if (bg == defaultBg) return
        val x = run.col.toInt() * cellW
        fillPaint.color = bg
        canvas.drawRect(x, y, x + run.width.toInt() * cellW, y + cellH, fillPaint)
    }

    private fun preeditCells(s: String): Int = s.fold(0) { n, c -> n + if (c.code >= 0x1100) 2 else 1 }

    private fun drawRun(canvas: Canvas, text: String, fg: Int, flags: Int, x: Float, y: Float, cells: Int) {
        if (text.length == 1 && drawBoxChar(canvas, text[0], fg, x, y)) return
        textPaint.color = fg
        textPaint.typeface = when {
            flags and 1 != 0 -> bold
            flags and 2 != 0 -> italic
            else -> regular
        }
        val ascii = text.all { it.code < 0x80 }
        if (ascii) {
            canvas.drawText(text, x, y + baseline, textPaint)
        } else {
            // One glyph (plus combining marks): fit it into its cells.
            val target = cells * cellW
            val w = textPaint.measureText(text)
            if (w > target * 1.05f) {
                textPaint.textScaleX = target / w
                canvas.drawText(text, x, y + baseline, textPaint)
                textPaint.textScaleX = 1f
            } else {
                canvas.drawText(text, x + (target - w) / 2f, y + baseline, textPaint)
            }
        }
        if (flags and 4 != 0) underline(canvas, fg, x, y, cells)
        if (flags and 8 != 0) {
            fillPaint.color = fg
            val t = max(1f, cellH / 16f)
            canvas.drawRect(x, y + cellH / 2, x + cells * cellW, y + cellH / 2 + t, fillPaint)
        }
    }

    private fun underline(canvas: Canvas, fg: Int, x: Float, y: Float, cells: Int) {
        fillPaint.color = fg
        val t = max(1f, cellH / 16f)
        canvas.drawRect(x, y + cellH - 2 * t, x + cells * cellW, y + cellH - t, fillPaint)
    }

    /** Box drawing and block elements drawn as geometry so lines join across cells. */
    private fun drawBoxChar(canvas: Canvas, c: Char, fg: Int, x: Float, y: Float): Boolean {
        val code = c.code
        if (code in 0x2580..0x259F) return drawBlock(canvas, code, fg, x, y)
        val spec = BOX[c] ?: return false
        val cx = x + cellW / 2f
        val cy = y + cellH / 2f
        val light = max(1f, (cellW / 9f).roundToInt().toFloat())
        fillPaint.color = fg
        linePaint.color = fg
        fun h(x0: Float, x1: Float, w: Float) = canvas.drawRect(x0, cy - w / 2, x1, cy + w / 2, fillPaint)
        fun v(y0: Float, y1: Float, w: Float) = canvas.drawRect(cx - w / 2, y0, cx + w / 2, y1, fillPaint)
        val (l, r, u, d) = spec
        if (spec.round) {
            // Rounded corner: quarter arc from the open sides.
            linePaint.strokeWidth = light
            val rad = minOf(cellW, cellH) / 2f
            val path = android.graphics.Path()
            when (c) {
                '╭' -> { path.moveTo(cx, y + cellH); path.lineTo(cx, cy + rad); path.quadTo(cx, cy, cx + rad, cy); path.lineTo(x + cellW, cy) }
                '╮' -> { path.moveTo(cx, y + cellH); path.lineTo(cx, cy + rad); path.quadTo(cx, cy, cx - rad, cy); path.lineTo(x, cy) }
                '╰' -> { path.moveTo(cx, y); path.lineTo(cx, cy - rad); path.quadTo(cx, cy, cx + rad, cy); path.lineTo(x + cellW, cy) }
                '╯' -> { path.moveTo(cx, y); path.lineTo(cx, cy - rad); path.quadTo(cx, cy, cx - rad, cy); path.lineTo(x, cy) }
            }
            canvas.drawPath(path, linePaint)
            return true
        }
        val wOf = { k: Int -> if (k == 2) light * 2 else light }
        if (l > 0) h(x, cx + wOf(l) / 2, wOf(l))
        if (r > 0) h(cx - wOf(r) / 2, x + cellW, wOf(r))
        if (u > 0) v(y, cy + wOf(u) / 2, wOf(u))
        if (d > 0) v(cy - wOf(d) / 2, y + cellH, wOf(d))
        return true
    }

    private fun drawBlock(canvas: Canvas, code: Int, fg: Int, x: Float, y: Float): Boolean {
        fillPaint.color = fg
        val w = cellW
        val h = cellH
        when (code) {
            0x2580 -> canvas.drawRect(x, y, x + w, y + h / 2, fillPaint)
            in 0x2581..0x2588 -> {
                val frac = (code - 0x2580) / 8f
                canvas.drawRect(x, y + h * (1 - frac), x + w, y + h, fillPaint)
            }
            in 0x2589..0x258F -> {
                val frac = (0x2590 - code) / 8f
                canvas.drawRect(x, y, x + w * frac, y + h, fillPaint)
            }
            0x2590 -> canvas.drawRect(x + w / 2, y, x + w, y + h, fillPaint)
            0x2591, 0x2592, 0x2593 -> {
                fillPaint.alpha = when (code) { 0x2591 -> 64; 0x2592 -> 128; else -> 192 }
                canvas.drawRect(x, y, x + w, y + h, fillPaint)
                fillPaint.alpha = 255
            }
            0x2594 -> canvas.drawRect(x, y, x + w, y + h / 8, fillPaint)
            0x2595 -> canvas.drawRect(x + w * 7 / 8, y, x + w, y + h, fillPaint)
            else -> return false
        }
        return true
    }

    private data class Box(val l: Int, val r: Int, val u: Int, val d: Int, val round: Boolean = false)

    companion object {
        private val BOX: Map<Char, Box> = buildMap {
            put('─', Box(1, 1, 0, 0)); put('━', Box(2, 2, 0, 0))
            put('│', Box(0, 0, 1, 1)); put('┃', Box(0, 0, 2, 2))
            put('┌', Box(0, 1, 0, 1)); put('┐', Box(1, 0, 0, 1))
            put('└', Box(0, 1, 1, 0)); put('┘', Box(1, 0, 1, 0))
            put('┏', Box(0, 2, 0, 2)); put('┓', Box(2, 0, 0, 2))
            put('┗', Box(0, 2, 2, 0)); put('┛', Box(2, 0, 2, 0))
            put('├', Box(0, 1, 1, 1)); put('┤', Box(1, 0, 1, 1))
            put('┬', Box(1, 1, 0, 1)); put('┴', Box(1, 1, 1, 0))
            put('┼', Box(1, 1, 1, 1))
            put('╴', Box(1, 0, 0, 0)); put('╶', Box(0, 1, 0, 0))
            put('╵', Box(0, 0, 1, 0)); put('╷', Box(0, 0, 0, 1))
            put('╭', Box(0, 1, 0, 1, true)); put('╮', Box(1, 0, 0, 1, true))
            put('╰', Box(0, 1, 1, 0, true)); put('╯', Box(1, 0, 1, 0, true))
        }
    }

    // --- selection and links -------------------------------------------------------

    private var selection: TerminalRange? = null
    private var draggingSelection = false
    private var dragMoving = false
    private var dragAnchor: TerminalRange? = null
    private var dragPointer = MotionEvent.INVALID_POINTER_ID
    private var dragX = 0f
    private var dragY = 0f
    private var dragStartY = 0f
    private var dragOffsetX = 0f
    private var dragOffsetY = 0f
    private var touchDownX = 0f
    private var touchDownY = 0f
    private var touchDirectionDecided = false
    private var trackingGesture = false
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop

    private val autoScroll = object : Runnable {
        override fun run() {
            if (!draggingSelection) return
            val f = frame ?: return
            if (dragMoving && !f.altScreen) {
                val edge = minOf(dp(28), height / 3f)
                val offset = f.displayOffset
                // A drag that begins inside an edge band must travel toward that edge before
                // scrolling; otherwise selecting along the first or last row scrolls away.
                val lines = when {
                    dragY < edge && dragY < dragStartY - cellH && offset < f.historySize -> 1
                    dragY > height - edge && dragY > dragStartY + cellH && offset > 0u -> -1
                    else -> 0
                }
                if (lines != 0) sink.scroll(lines)
            }
            postDelayed(this, 60)
        }
    }

    private fun visibleColumns(f: TermFrame): Int =
        ceil(width / cellW).toInt().coerceIn(1, f.cols.toInt())

    fun screenText(): String? {
        if (!interactive()) return null
        val f = frame ?: return null
        if (width <= 0 || height <= 0) return null
        val cols = visibleColumns(f)
        val top = gridTop(f)
        val first = floor(-top / cellH).toInt().coerceAtLeast(0)
        val last = ceil((height - top) / cellH).toInt().coerceAtMost(f.lines.size)
        return buildString {
            for (r in first until last) {
                val line = f.lines[r]
                var col = 0
                val start = length
                for (run in line.runs) {
                    val runCol = run.col.toInt()
                    if (runCol >= cols) break
                    repeat(runCol - col) { append(' ') }
                    val count = minOf(run.width.toInt(), cols - runCol)
                    if (run.flags.toInt() and 32 != 0) repeat(count) { append(' ') }
                    else if (run.text.length == run.width.toInt() && run.text.all { it.code < 128 }) {
                        append(run.text, 0, count)
                    } else append(run.text)
                    col = runCol + count
                }
                if (!line.wrapped || cols < f.cols.toInt()) {
                    while (length > start && this[length - 1] == ' ') setLength(length - 1)
                    append('\n')
                } else {
                    repeat(cols - col) { append(' ') }
                }
            }
        }.trimEnd('\n', ' ')
    }

    private fun cellAt(x: Float, y: Float, clamp: Boolean = false): TerminalCell? {
        val f = frame ?: return null
        val top = gridTop(f)
        val first = floor(-top / cellH).toInt().coerceAtLeast(0)
        val last = (ceil((height - top) / cellH).toInt() - 1).coerceAtMost(f.lines.lastIndex)
        if (first > last) return null
        val col = floor(x / cellW).toInt()
        val row = floor((y - top) / cellH).toInt()
        if (!clamp && (row !in first..last || col !in 0 until visibleColumns(f))) return null
        return TerminalCell(row.coerceIn(first, last) - f.displayOffset.toInt(), col.coerceIn(0, visibleColumns(f) - 1))
    }

    private fun runAt(cell: TerminalCell): TermRun? {
        val f = frame ?: return null
        val line = f.lines.getOrNull(cell.row + f.displayOffset.toInt()) ?: return null
        return line.runs.firstOrNull { cell.col >= it.col.toInt() && cell.col < it.col.toInt() + it.width.toInt() }
    }

    private fun isWebLink(uri: String): Boolean =
        uri.startsWith("https://", ignoreCase = true) || uri.startsWith("http://", ignoreCase = true)

    private fun openLink(text: String): Boolean {
        if (!isWebLink(text)) return false
        val uri = Uri.parse(text).normalizeScheme()
        if (uri.host.isNullOrBlank() || uri.encodedAuthority.orEmpty().any { it <= ' ' || it == '\\' }) return false
        Diag.event("term.link", "scheme" to uri.scheme.orEmpty())
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(context, R.string.term_no_link_handler, Toast.LENGTH_SHORT).show()
        }
        return true
    }

    private fun wordAt(cell: TerminalCell): TerminalRange? {
        val f = frame ?: return null
        val firstRun = runAt(cell)?.takeUnless { it.flags.toInt() and 32 != 0 } ?: return null
        val url = firstRun.uri
        fun charAt(run: TermRun, col: Int): Char =
            if (run.text.all { it.code < 128 }) run.text[col - run.col.toInt()] else run.text[0]
        fun wordChar(c: Char) = !c.isWhitespace() && c !in ",;|<>()[]{}\"'`"
        val word = wordChar(charAt(firstRun, cell.col))
        val cols = f.cols.toInt()
        val offset = f.displayOffset.toInt()
        fun neighbor(p: TerminalCell, step: Int): TerminalCell? {
            val col = p.col + step
            if (col in 0 until cols) return TerminalCell(p.row, col)
            val prevRow = if (step > 0) p.row else p.row - 1
            if (f.lines.getOrNull(prevRow + offset)?.wrapped != true) return null
            return TerminalCell(p.row + step, if (step > 0) 0 else cols - 1)
        }
        fun edge(step: Int): TerminalCell {
            var p = cell
            while (true) {
                val next = neighbor(p, step) ?: return p
                val run = runAt(next) ?: return p
                if (url != null) {
                    if (run.uri != url) return p
                } else if (run.uri != null || !word || !wordChar(charAt(run, next.col))) {
                    if (run !== firstRun || run.flags.toInt() and 16 == 0) return p
                }
                p = next
            }
        }
        return TerminalRange(edge(-1), edge(1))
    }

    private fun selectedLink(): String? {
        val range = selection ?: return null
        val f = frame ?: return null
        val uri = runAt(range.start)?.uri?.takeIf(::isWebLink) ?: return null
        val offset = f.displayOffset.toInt()
        if (range.start.row + offset !in f.lines.indices || range.end.row + offset !in f.lines.indices) return null
        for (row in range.start.row..range.end.row) {
            var next = if (row == range.start.row) range.start.col else 0
            val last = if (row == range.end.row) range.end.col else f.cols.toInt() - 1
            for (run in f.lines[row + offset].runs) {
                if (next >= run.col.toInt() + run.width.toInt()) continue
                if (next > last) break
                if (run.col.toInt() > next || run.uri != uri) return null
                next = run.col.toInt() + run.width.toInt()
            }
            if (next <= last) return null
        }
        return uri
    }

    private fun applySelection(range: TerminalRange) {
        if (selection == range) return
        val starting = selection == null
        selection = range
        sink.select(range)
        if (starting) sink.selectionChanged(true)
        invalidate()
    }

    fun clearSelection() {
        if (selection == null) return
        selection = null
        resetSelectionDrag()
        sink.clearSelection()
        sink.selectionChanged(false)
        sink.selectionActionsChanged(null)
        invalidate()
    }

    private fun resetSelectionDrag() {
        removeCallbacks(autoScroll)
        dragPointer = MotionEvent.INVALID_POINTER_ID
        dragAnchor = null
        draggingSelection = false
        dragMoving = false
    }

    private fun beginSelectionDrag(pointer: Int, x: Float, y: Float, anchor: TerminalRange,
                                   offsetX: Float = 0f, offsetY: Float = 0f) {
        longPressStarted = true
        draggingSelection = true
        dragPointer = pointer
        dragAnchor = anchor
        dragX = x
        dragY = y
        dragStartY = y
        dragOffsetX = offsetX
        dragOffsetY = offsetY
        scroller.forceFinished(true)
        deferredScroll = 0f
        scrollAcc = 0f
        postDelayed(autoScroll, 60)
        invalidate()
    }

    private fun extendSelection() {
        val anchor = dragAnchor ?: return
        val target = cellAt(dragX + dragOffsetX, dragY + dragOffsetY, clamp = true) ?: return
        val wideCol = runAt(target)?.takeIf { it.flags.toInt() and 16 != 0 }?.col?.toInt()
        if (target < anchor.start) {
            applySelection(TerminalRange(target.copy(col = wideCol ?: target.col), anchor.end))
        } else if (target > anchor.end) {
            applySelection(TerminalRange(anchor.start, target.copy(col = wideCol?.plus(1) ?: target.col)))
        } else {
            applySelection(anchor)
        }
    }

    private fun reportSelection(phase: String) {
        val size = sink.selectionText().length
        Diag.event("term.select", "phase" to phase, "chars" to Integer.highestOneBit(size))
    }

    private fun finishSelectionDrag() {
        resetSelectionDrag()
        if (selection == null) return
        reportSelection("end")
        refreshSelectionActions()
        invalidate()
    }

    private fun handlePosition(cell: TerminalCell, end: Boolean): Pair<Float, Float>? {
        val f = frame ?: return null
        val top = gridTop(f) + (cell.row + f.displayOffset.toInt()) * cellH
        if (top >= height || top + cellH <= 0f || height <= 0 || width <= 0) return null
        val radius = minOf(dp(5), width / 2f, height / 2f)
        val x = (cell.col + if (end) 1 else 0) * cellW
        if (x > width + cellW) return null
        return x.coerceIn(radius, width - radius) to (top + cellH + radius).coerceIn(radius, height - radius)
    }

    private fun drawHandle(canvas: Canvas, cell: TerminalCell, end: Boolean) {
        val (x, y) = handlePosition(cell, end) ?: return
        fillPaint.color = K.ring.toArgb()
        fillPaint.style = Paint.Style.STROKE
        fillPaint.strokeWidth = dp(1) * 1.5f
        canvas.drawCircle(x, y, dp(4), fillPaint)
        fillPaint.style = Paint.Style.FILL
    }

    private fun startHandleDrag(event: MotionEvent, range: TerminalRange): Boolean {
        val start = handlePosition(range.start, false)
        val end = handlePosition(range.end, true)
        fun distance(handle: Pair<Float, Float>?): Float = if (handle == null) Float.MAX_VALUE else
            (event.x - handle.first).let { it * it } + (event.y - handle.second).let { it * it }
        val radius = dp(18)
        val startDistance = distance(start)
        val endDistance = distance(end)
        if (minOf(startDistance, endDistance) > radius * radius) return false
        val moveStart = startDistance <= endDistance
        val moving = if (moveStart) range.start else range.end
        val fixed = if (moveStart) range.end else range.start
        val f = frame ?: return false
        val centerY = gridTop(f) + (moving.row + f.displayOffset.toInt() + 0.5f) * cellH
        beginSelectionDrag(event.getPointerId(0), event.x, event.y, TerminalRange(fixed, fixed),
            (moving.col + 0.5f) * cellW - event.x, centerY - event.y)
        return true
    }

    private fun refreshSelectionActions() {
        if (selection != null && !draggingSelection && interactive()) {
            sink.selectionActionsChanged(selectedLink() != null)
        }
    }

    fun copySelection(): String? {
        if (!interactive() || selection == null || draggingSelection) return null
        val text = sink.selectionText().takeIf { it.isNotEmpty() }
        clearSelection()
        return text
    }

    fun selectAll() {
        if (!interactive() || selection == null || draggingSelection) return
        val f = frame ?: return
        applySelection(TerminalRange(TerminalCell(-f.historySize.toInt(), 0),
            TerminalCell(f.rows.toInt() - 1, f.cols.toInt() - 1)))
        refreshSelectionActions()
    }

    fun openSelectedLink() {
        if (!interactive() || draggingSelection) return
        if (selectedLink()?.let(::openLink) == true) clearSelection()
    }

    // --- touch ---------------------------------------------------------------------

    private val scroller = OverScroller(context)
    private var scrollAcc = 0f
    private var lastFlingY = 0
    private var deferredScroll = 0f

    internal enum class SidebarTouch { Idle, PendingSwipe, Claimed }

    internal var longPressStarted = false
        private set

    internal var sidebarTouch = SidebarTouch.Idle
        set(value) {
            if (field == SidebarTouch.Idle) longPressStarted = selection != null
            field = value
            when (value) {
                SidebarTouch.Idle -> {
                    if (!draggingSelection && deferredScroll != 0f) scrollBy(deferredScroll)
                    deferredScroll = 0f
                }
                SidebarTouch.Claimed -> deferredScroll = 0f
                else -> Unit
            }
        }

    private val gestures = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent): Boolean {
            scroller.forceFinished(true)
            return true
        }

        override fun onSingleTapUp(e: MotionEvent): Boolean {
            if (sidebarTouch == SidebarTouch.Claimed || !interactive()) return true
            if (selection != null) {
                clearSelection()
                return true
            }
            val uri = cellAt(e.x, e.y)?.let(::runAt)?.takeUnless { it.flags.toInt() and 32 != 0 }?.uri
            if ((uri == null || !openLink(uri)) && !sink.requestComposer()) showKeyboard()
            return true
        }

        override fun onLongPress(e: MotionEvent) {
            if (scaling || sidebarTouch == SidebarTouch.Claimed || !interactive()) return
            val range = cellAt(e.x, e.y)?.let(::wordAt) ?: return
            performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
            applySelection(range)
            reportSelection("start")
            beginSelectionDrag(e.getPointerId(0), e.x, e.y, range)
        }

        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, dx: Float, dy: Float): Boolean {
            if (scaling || !interactive()) return true
            // Until the sidebar decides, keep the detector's deltas without scrolling the PTY.
            when (sidebarTouch) {
                SidebarTouch.PendingSwipe -> deferredScroll -= dy
                SidebarTouch.Idle -> scrollBy(-dy)
                SidebarTouch.Claimed -> Unit
            }
            return true
        }

        override fun onFling(e1: MotionEvent?, e2: MotionEvent, vx: Float, vy: Float): Boolean {
            if (scaling || sidebarTouch != SidebarTouch.Idle || !interactive()) return true
            lastFlingY = 0
            scroller.fling(0, 0, 0, vy.toInt(), 0, 0, -100_000, 100_000)
            postInvalidateOnAnimation()
            return true
        }
    })

    private var scaling = false
    private val scale = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
            if (!interactive()) return false
            scaling = true
            return true
        }

        override fun onScale(detector: ScaleGestureDetector): Boolean {
            sink.zoom(detector.scaleFactor)
            return true
        }

        override fun onScaleEnd(detector: ScaleGestureDetector) {
            postDelayed({ scaling = false }, 150)
        }
    })

    /** Positive dy = finger moved down = show older lines. */
    private fun scrollBy(dy: Float) {
        scrollAcc += dy
        val lines = (scrollAcc / cellH).toInt()
        if (lines != 0) {
            scrollAcc -= lines * cellH
            sink.scroll(lines)
        }
    }

    override fun computeScroll() {
        if (scroller.computeScrollOffset()) {
            val y = scroller.currY
            scrollBy((y - lastFlingY).toFloat())
            lastFlingY = y
            postInvalidateOnAnimation()
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        val action = event.actionMasked
        if (action == MotionEvent.ACTION_DOWN) {
            longPressStarted = selection != null
            touchDownX = event.x
            touchDownY = event.y
            touchDirectionDecided = false
            trackingGesture = false
            if (sidebarTouch != SidebarTouch.Claimed && selection?.let { startHandleDrag(event, it) } == true) return true
        }
        if (!draggingSelection && action == MotionEvent.ACTION_MOVE && event.pointerCount == 1 && !scaling &&
            !touchDirectionDecided && sidebarTouch != SidebarTouch.Claimed) {
            val dx = abs(event.x - touchDownX)
            val dy = abs(event.y - touchDownY)
            if (maxOf(dx, dy) > touchSlop) {
                touchDirectionDecided = true
                val range = selection
                if (dx > dy && range != null) {
                    beginSelectionDrag(event.getPointerId(0), touchDownX, touchDownY, range)
                }
            }
        }
        if (draggingSelection) {
            if (trackingGesture) {
                val cancel = MotionEvent.obtain(event)
                cancel.action = MotionEvent.ACTION_CANCEL
                scale.onTouchEvent(cancel)
                gestures.onTouchEvent(cancel)
                cancel.recycle()
                trackingGesture = false
            }
            val pointer = event.findPointerIndex(dragPointer)
            if (pointer >= 0 && action == MotionEvent.ACTION_MOVE) {
                val x = event.getX(pointer)
                val y = event.getY(pointer)
                if (dragMoving || maxOf(abs(x - dragX), abs(y - dragY)) >= touchSlop) {
                    dragMoving = true
                    dragX = x
                    dragY = y
                    extendSelection()
                }
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL ||
                (action == MotionEvent.ACTION_POINTER_UP && event.getPointerId(event.actionIndex) == dragPointer)) {
                finishSelectionDrag()
            }
            return true
        }
        if (action == MotionEvent.ACTION_DOWN) trackingGesture = true
        if (trackingGesture) {
            scale.onTouchEvent(event)
            gestures.onTouchEvent(event)
        }
        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
            trackingGesture = false
            scrollAcc = 0f
        }
        return true
    }

    override fun onGenericMotionEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_SCROLL && interactive()) {
            val v = event.getAxisValue(MotionEvent.AXIS_VSCROLL)
            if (v != 0f) sink.scroll((v * 3).roundToInt())
            return true
        }
        return super.onGenericMotionEvent(event)
    }

    fun showKeyboard() {
        if (!interactive()) return
        requestFocus()
        val imm = context.getSystemService(InputMethodManager::class.java)
        imm.showSoftInput(this, 0)
    }

    fun hideKeyboard() {
        val imm = context.getSystemService(InputMethodManager::class.java)
        imm.hideSoftInputFromWindow(windowToken, 0)
    }

    // --- keyboard ------------------------------------------------------------------

    override fun onCheckIsTextEditor() = true

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or EditorInfo.IME_FLAG_NO_FULLSCREEN or
            EditorInfo.IME_ACTION_NONE
        outAttrs.initialSelStart = 0
        outAttrs.initialSelEnd = 0
        return TermInputConnection(inputLease())
    }

    private fun sendText(t: String, ctrlIn: Boolean = false, altIn: Boolean = false) {
        if (t.isEmpty() || !interactive()) return
        val (ctrl, alt) = sink.takeModifiers()
        if (!ctrl && !alt) {
            sink.text(t, ctrlIn, altIn)
            return
        }
        // Latched modifiers apply to the first character only, like a physical chord.
        val firstEnd = t.offsetByCodePoints(0, 1)
        sink.text(t.substring(0, firstEnd), ctrl || ctrlIn, alt || altIn)
        if (t.length > firstEnd) sink.text(t.substring(firstEnd), ctrlIn, altIn)
    }

    private fun sendKey(key: TermKey, shift: Boolean = false, ctrlIn: Boolean = false, altIn: Boolean = false) {
        if (!interactive()) return
        val (ctrl, alt) = sink.takeModifiers()
        sink.key(key, ctrl || ctrlIn, alt || altIn, shift)
    }

    private inner class TermInputConnection(private val lease: Any?) : BaseInputConnection(this, true) {
        private fun isCurrent() = lease != null && inputLease() === lease

        override fun setComposingText(text: CharSequence, newCursorPosition: Int): Boolean {
            if (!isCurrent()) return true
            preedit = text.toString()
            invalidate()
            editable?.clear()
            return true
        }

        override fun finishComposingText(): Boolean {
            if (!isCurrent()) return true
            if (preedit.isNotEmpty()) {
                val t = preedit
                preedit = ""
                sendText(t)
                invalidate()
            }
            editable?.clear()
            return true
        }

        override fun commitText(text: CharSequence, newCursorPosition: Int): Boolean {
            if (!isCurrent()) return true
            preedit = ""
            sendText(text.toString())
            editable?.clear()
            invalidate()
            return true
        }

        override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
            if (isCurrent() && preedit.isEmpty()) repeat(max(1, beforeLength)) { sendKey(TermKey.BACKSPACE) }
            return true
        }

        override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int) =
            deleteSurroundingText(beforeLength, afterLength)

        override fun sendKeyEvent(event: KeyEvent): Boolean {
            if (isCurrent() && event.action == KeyEvent.ACTION_DOWN) handleKey(event)
            return true
        }

        override fun performEditorAction(actionCode: Int): Boolean {
            if (isCurrent()) sendKey(TermKey.ENTER)
            return true
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean =
        (interactive() && handleKey(event)) || super.onKeyDown(keyCode, event)

    private fun handleKey(e: KeyEvent): Boolean {
        val ctrl = e.isCtrlPressed
        val alt = e.isAltPressed
        val shift = e.isShiftPressed
        val key = when (e.keyCode) {
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> TermKey.ENTER
            KeyEvent.KEYCODE_DEL -> TermKey.BACKSPACE
            KeyEvent.KEYCODE_FORWARD_DEL -> TermKey.DELETE
            KeyEvent.KEYCODE_TAB -> TermKey.TAB
            KeyEvent.KEYCODE_ESCAPE -> TermKey.ESCAPE
            KeyEvent.KEYCODE_DPAD_UP -> TermKey.UP
            KeyEvent.KEYCODE_DPAD_DOWN -> TermKey.DOWN
            KeyEvent.KEYCODE_DPAD_LEFT -> TermKey.LEFT
            KeyEvent.KEYCODE_DPAD_RIGHT -> TermKey.RIGHT
            KeyEvent.KEYCODE_MOVE_HOME -> TermKey.HOME
            KeyEvent.KEYCODE_MOVE_END -> TermKey.END
            KeyEvent.KEYCODE_PAGE_UP -> TermKey.PAGE_UP
            KeyEvent.KEYCODE_PAGE_DOWN -> TermKey.PAGE_DOWN
            KeyEvent.KEYCODE_INSERT -> TermKey.INSERT
            else -> null
        }
        if (key != null) {
            sendKey(key, shift, ctrl, alt)
            return true
        }
        val uc = e.getUnicodeChar(e.metaState and (KeyEvent.META_CTRL_MASK or KeyEvent.META_ALT_MASK).inv())
        if (uc != 0) {
            sendText(String(Character.toChars(uc)), ctrl, alt)
            return true
        }
        return false
    }
}
