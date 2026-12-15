package io.github.isac322.keep.term

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.text.InputType
import android.view.GestureDetector
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.OverScroller
import androidx.compose.ui.graphics.toArgb
import io.github.isac322.keep.R
import io.github.isac322.keep.core.TermFrame
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.ui.K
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
class TerminalCanvasView(context: Context, private val sink: Sink) : View(context) {

    interface Sink {
        fun onGrid(cols: Int, rows: Int)
        fun text(text: String, ctrl: Boolean, alt: Boolean)
        fun key(key: TermKey, ctrl: Boolean, alt: Boolean, shift: Boolean)
        fun scroll(lines: Int)
        fun longPress()
        fun zoom(factor: Float)
        /** Modifiers latched on the on-screen key bar; consumed by the next key. */
        fun takeModifiers(): Pair<Boolean, Boolean>
    }

    var frame: TermFrame? = null
        set(value) {
            field = value
            invalidate()
        }

    var defaultBg = K.termBg
        set(value) {
            if (field != value) {
                field = value
                invalidate()
            }
        }

    /** When > 0, scale the font so exactly this many columns fill the width. */
    var fitColumns = 0
        set(value) {
            if (field != value) {
                field = value
                measureCells()
            }
        }

    private fun spToPx(sp: Float) = android.util.TypedValue.applyDimension(android.util.TypedValue.COMPLEX_UNIT_SP, sp, resources.displayMetrics)
    var fontSizeSp = 12f
        set(value) {
            if (field != value) {
                field = value
                measureCells()
            }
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
    private var cols = 0
    private var rows = 0

    private fun measureCells() {
        var size = spToPx(fontSizeSp)
        textPaint.textSize = size
        textPaint.typeface = regular
        if (fitColumns > 0 && width > 0) {
            val w = textPaint.measureText("M")
            size = size * (width / fitColumns.toFloat()) / w
            textPaint.textSize = size
        }
        cellW = textPaint.measureText("M")
        val fm = textPaint.fontMetrics
        cellH = (fm.descent - fm.ascent) * 1.12f
        baseline = (cellH - (fm.descent - fm.ascent)) / 2f - fm.ascent
        linePaint.strokeWidth = max(1f, cellW / 8f)
        recomputeGrid()
        invalidate()
    }

    private fun recomputeGrid() {
        if (width == 0 || height == 0) return
        val c = max(10, floor(width / cellW).toInt())
        val r = max(4, floor(height / cellH).toInt())
        if (c != cols || r != rows) {
            cols = c
            rows = r
            sink.onGrid(c, r)
        }
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        measureCells()
    }

    // --- drawing -----------------------------------------------------------------

    var focusedCursor = true
    var preedit: String = ""
        private set

    override fun onDraw(canvas: Canvas) {
        // Compose hosts this view without clipping; never paint outside our bounds.
        canvas.clipRect(0f, 0f, width.toFloat(), height.toFloat())
        fillPaint.color = defaultBg
        canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), fillPaint)
        val f = frame ?: return
        // Anchor the bottom of the grid to the bottom of the view so the prompt
        // stays visible when the remote grid is taller than the phone.
        val gridH = f.rows.toInt() * cellH
        val top = if (gridH > height) height - gridH else 0f
        for ((r, line) in f.lines.withIndex()) {
            val y = top + r * cellH
            if (y + cellH < 0 || y > height) continue
            for (run in line.runs) {
                val x = run.col.toInt() * cellW
                val w = run.width.toInt() * cellW
                val bg = run.bg.toInt()
                if (bg != defaultBg) {
                    fillPaint.color = bg
                    canvas.drawRect(x, y, x + w, y + cellH, fillPaint)
                }
                drawRun(canvas, run.text, run.fg.toInt(), run.flags.toInt(), x, y, run.width.toInt())
            }
        }
        if (f.cursorRow >= 0) {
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
        if (flags and 4 != 0) {
            fillPaint.color = fg
            val t = max(1f, cellH / 16f)
            canvas.drawRect(x, y + cellH - 2 * t, x + cells * cellW, y + cellH - t, fillPaint)
        }
        if (flags and 8 != 0) {
            fillPaint.color = fg
            val t = max(1f, cellH / 16f)
            canvas.drawRect(x, y + cellH / 2, x + cells * cellW, y + cellH / 2 + t, fillPaint)
        }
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

    // --- touch ---------------------------------------------------------------------

    private val scroller = OverScroller(context)
    private var scrollAcc = 0f
    private var lastFlingY = 0
    private var deferredScroll = 0f

    internal enum class SidebarTouch { Idle, PendingSwipe, PendingResize, Claimed }

    internal var longPressStarted = false
        private set

    internal var sidebarTouch = SidebarTouch.Idle
        set(value) {
            if (field == SidebarTouch.Idle) longPressStarted = false
            field = value
            when (value) {
                SidebarTouch.Idle -> {
                    if (deferredScroll != 0f) scrollBy(deferredScroll)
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
            showKeyboard()
            return true
        }

        override fun onLongPress(e: MotionEvent) {
            if (scaling || sidebarTouch == SidebarTouch.PendingResize || sidebarTouch == SidebarTouch.Claimed) return
            longPressStarted = true
            sink.longPress()
        }

        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, dx: Float, dy: Float): Boolean {
            if (scaling) return true
            // Until the sidebar decides, keep the detector's deltas without scrolling the PTY.
            when (sidebarTouch) {
                SidebarTouch.PendingSwipe, SidebarTouch.PendingResize -> deferredScroll -= dy
                SidebarTouch.Idle -> scrollBy(-dy)
                SidebarTouch.Claimed -> Unit
            }
            return true
        }

        override fun onFling(e1: MotionEvent?, e2: MotionEvent, vx: Float, vy: Float): Boolean {
            lastFlingY = 0
            scroller.fling(0, 0, 0, vy.toInt(), 0, 0, -100_000, 100_000)
            postInvalidateOnAnimation()
            return true
        }
    })

    private var scaling = false
    private val scale = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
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
        scale.onTouchEvent(event)
        gestures.onTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
            scrollAcc = 0f
            deferredScroll = 0f
        }
        return true
    }

    override fun onGenericMotionEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_SCROLL) {
            val v = event.getAxisValue(MotionEvent.AXIS_VSCROLL)
            if (v != 0f) sink.scroll((v * 3).roundToInt())
            return true
        }
        return super.onGenericMotionEvent(event)
    }

    fun showKeyboard() {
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
        return TermInputConnection()
    }

    private fun sendText(t: String, ctrlIn: Boolean = false, altIn: Boolean = false) {
        if (t.isEmpty()) return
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
        val (ctrl, alt) = sink.takeModifiers()
        sink.key(key, ctrl || ctrlIn, alt || altIn, shift)
    }

    private inner class TermInputConnection : BaseInputConnection(this, true) {
        override fun setComposingText(text: CharSequence, newCursorPosition: Int): Boolean {
            preedit = text.toString()
            invalidate()
            editable?.clear()
            return true
        }

        override fun finishComposingText(): Boolean {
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
            preedit = ""
            sendText(text.toString())
            editable?.clear()
            invalidate()
            return true
        }

        override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
            if (preedit.isEmpty()) repeat(max(1, beforeLength)) { sendKey(TermKey.BACKSPACE) }
            return true
        }

        override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int) =
            deleteSurroundingText(beforeLength, afterLength)

        override fun sendKeyEvent(event: KeyEvent): Boolean {
            if (event.action == KeyEvent.ACTION_DOWN) handleKey(event)
            return true
        }

        override fun performEditorAction(actionCode: Int): Boolean {
            sendKey(TermKey.ENTER)
            return true
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean = handleKey(event) || super.onKeyDown(keyCode, event)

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
