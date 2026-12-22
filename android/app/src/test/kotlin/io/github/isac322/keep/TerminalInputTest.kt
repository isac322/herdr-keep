package io.github.isac322.keep

import android.graphics.Bitmap
import android.graphics.Canvas
import android.text.InputType
import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.isac322.keep.core.TermFrame
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.term.GridSize
import io.github.isac322.keep.term.TerminalCanvasView
import io.github.isac322.keep.term.TerminalDisplay
import io.github.isac322.keep.term.TerminalRange
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test
import org.junit.runner.RunWith

/** The IME path of the terminal: what reaches the program for each keyboard action. */
@RunWith(AndroidJUnit4::class)
class TerminalInputTest {
    internal class Recorder : TerminalCanvasView.Sink {
        val out = mutableListOf<String>()
        val grids = mutableListOf<GridSize>()
        var lease = Any()
        var ctrlLatched = false
        var altLatched = false
        override fun onGrid(size: GridSize, fit: FitMode) { grids += size }
        override fun text(text: String, ctrl: Boolean, alt: Boolean) {
            out += buildString {
                if (ctrl) append("C-")
                if (alt) append("M-")
                append(text)
            }
        }
        override fun key(key: TermKey, ctrl: Boolean, alt: Boolean, shift: Boolean) {
            out += "<$key${if (ctrl) "+ctrl" else ""}${if (alt) "+alt" else ""}${if (shift) "+shift" else ""}>"
        }
        override fun scroll(lines: Int) {}
        override fun select(range: TerminalRange) {}
        override fun selectionText() = ""
        override fun selectionChanged(active: Boolean) {}
        override fun selectionActionsChanged(hasLink: Boolean?) {}
        override fun clearSelection() {}
        override fun inputLease() = lease
        override fun canDisplayPreview() = true
        override fun requestComposer() = false
        override fun confirmLink(host: String, open: () -> Unit) {}
        val drawn = mutableListOf<Any?>()
        override fun onFrameDrawn(display: TerminalDisplay): Boolean {
            drawn.add(display.generation)
            return true
        }
        override fun zoom(factor: Float) {}
        override fun takeModifiers(): Pair<Boolean, Boolean> {
            val c = ctrlLatched
            val a = altLatched
            ctrlLatched = false
            altLatched = false
            return c to a
        }
    }

    private fun display(preview: Boolean = false) = TerminalDisplay(
        TermFrame(cols = 80u, rows = 24u, lines = emptyList(), cursorRow = -1, cursorCol = 0u,
            displayOffset = 0u, historySize = 0u, altScreen = false, bracketedPaste = false,
            mouseMode = false, selection = null),
        preview,
    )

    private fun withView(block: (TerminalCanvasView, Recorder) -> Unit) {
        val inst = InstrumentationRegistry.getInstrumentation()
        inst.runOnMainSync {
            val rec = Recorder()
            val v = TerminalCanvasView(inst.targetContext, rec)
            v.show(display(), live = true)
            block(v, rec)
        }
    }

    @Test
    fun firstLayoutReportsTheGridSynchronouslyButLaterWidthChangesSettle() = withView { v, rec ->
        v.layout(0, 0, 400, 220)
        val first = rec.grids.toList()
        assertEquals(1, first.size)
        v.layout(0, 0, 500, 220)
        assertEquals(first, rec.grids)
    }

    @Test
    fun aReconnectReportsItsOwnFirstDrawEvenWithoutAnIntermediateEmptyFrame() = withView { v, rec ->
        val canvas = Canvas(Bitmap.createBitmap(400, 220, Bitmap.Config.ARGB_8888))
        v.layout(0, 0, 400, 220)
        val first = Any()
        val second = Any()
        for (owner in listOf(first, first, second)) {
            v.show(display().copy(generation = owner), live = false)
            v.draw(canvas)
        }
        assertEquals(listOf(first, second), rec.drawn)
    }

    // Guards: I6
    @Test
    fun previewAndReplacedImeConnectionsCannotWriteToTheNewPty() = withView { v, rec ->
        val old = v.onCreateInputConnection(EditorInfo())
        old.setComposingText("old", 1)
        v.show(display(preview = true), live = true)
        val preview = v.onCreateInputConnection(EditorInfo())
        preview.commitText("preview", 1)
        assertEquals("", v.preedit)
        rec.lease = Any()
        v.show(display(), live = true)
        old.finishComposingText()
        old.commitText("late", 1)
        preview.performEditorAction(EditorInfo.IME_ACTION_DONE)
        v.onCreateInputConnection(EditorInfo()).commitText("ready", 1)
        assertEquals(listOf("ready"), rec.out)
    }

    // Guards: T1, I4
    @Test
    fun eachCharacterReachesTheProgramAtOnce() = withView { v, rec ->
        val editor = EditorInfo()
        val ic = v.onCreateInputConnection(editor)
        val sent = mutableListOf<String>()
        for (char in listOf("/", "?", "#")) {
            ic.commitText(char, 1)
            sent += char
            assertEquals(sent, rec.out)
        }
        // Without this flag a keyboard may hold a whole word back as a suggestion.
        assertNotEquals(0, editor.inputType and InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
    }

    // Guards: I4
    @Test
    fun hangulIsComposedLocallyAndSentOncePerSyllable() = withView { v, rec ->
        val ic = v.onCreateInputConnection(EditorInfo())
        ic.setComposingText("ㅎ", 1)
        ic.setComposingText("하", 1)
        ic.setComposingText("한", 1)
        assertEquals(emptyList<String>(), rec.out)
        assertEquals("한", v.preedit)
        ic.commitText("한", 1)
        ic.setComposingText("ㄱ", 1)
        ic.setComposingText("글", 1)
        ic.finishComposingText()
        assertEquals(listOf("한", "글"), rec.out)
        assertEquals("", v.preedit)
    }

    @Test
    fun backspaceWhileComposingStaysLocal() = withView { v, rec ->
        val ic = v.onCreateInputConnection(EditorInfo())
        ic.setComposingText("한", 1)
        ic.setComposingText("하", 1)
        ic.deleteSurroundingText(1, 0)
        ic.setComposingText("", 1)
        assertEquals(emptyList<String>(), rec.out)
        ic.deleteSurroundingText(1, 0)
        assertEquals(listOf("<BACKSPACE>"), rec.out)
    }

    @Test
    fun keyEventsFromTheKeyboardBecomeTerminalKeys() = withView { v, rec ->
        val ic = v.onCreateInputConnection(EditorInfo())
        ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ENTER))
        ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ENTER))
        ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL))
        ic.performEditorAction(EditorInfo.IME_ACTION_DONE)
        assertEquals(listOf("<ENTER>", "<BACKSPACE>", "<ENTER>"), rec.out)
    }

    @Test
    fun latchedCtrlAppliesToTheFirstCharacterOnly() = withView { v, rec ->
        val ic = v.onCreateInputConnection(EditorInfo())
        rec.ctrlLatched = true
        ic.commitText("cd", 1)
        assertEquals(listOf("C-c", "d"), rec.out)
    }

    @Test
    fun explicitCtrlOnHardwareConsumesAndCombinesWithLatchedAlt() = withView { v, rec ->
        val ic = v.onCreateInputConnection(EditorInfo())
        rec.altLatched = true
        ic.sendKeyEvent(KeyEvent(0, 0, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_C, 0, KeyEvent.META_CTRL_ON))
        ic.commitText("d", 1)
        assertEquals(listOf("C-M-c", "d"), rec.out)
    }

    @Test
    fun namedKeyConsumesBothLatchesWithoutAffectingFollowingText() = withView { v, rec ->
        val ic = v.onCreateInputConnection(EditorInfo())
        rec.ctrlLatched = true
        rec.altLatched = true
        ic.sendKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_UP))
        ic.commitText("x", 1)
        assertEquals(listOf("<UP+ctrl+alt>", "x"), rec.out)
    }
}
