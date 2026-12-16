package io.github.isac322.keep

import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.term.GridReason
import io.github.isac322.keep.term.GridSize
import io.github.isac322.keep.term.TerminalCanvasView
import io.github.isac322.keep.term.TerminalRange
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/** The IME path of the terminal: what reaches the program for each keyboard action. */
@RunWith(AndroidJUnit4::class)
class TerminalInputTest {
    private class Recorder : TerminalCanvasView.Sink {
        val out = mutableListOf<String>()
        var ctrlLatched = false
        var altLatched = false
        override fun onGrid(size: GridSize, fit: FitMode, reason: GridReason) {}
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
        override fun clearSelection() {}
        override fun zoom(factor: Float) {}
        override fun takeModifiers(): Pair<Boolean, Boolean> {
            val c = ctrlLatched
            val a = altLatched
            ctrlLatched = false
            altLatched = false
            return c to a
        }
    }

    private fun withView(block: (TerminalCanvasView, Recorder) -> Unit) {
        val inst = InstrumentationRegistry.getInstrumentation()
        inst.runOnMainSync {
            val rec = Recorder()
            val v = TerminalCanvasView(inst.targetContext, rec)
            block(v, rec)
        }
    }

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
