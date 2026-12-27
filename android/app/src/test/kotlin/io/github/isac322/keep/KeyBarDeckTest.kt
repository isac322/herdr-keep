package io.github.isac322.keep

import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.withKeyDown
import androidx.compose.ui.unit.dp
import io.github.isac322.keep.ui.keybar.DeckBudget
import androidx.test.platform.app.InstrumentationRegistry
import io.github.isac322.keep.ui.keybar.KeyBarAction
import io.github.isac322.keep.ui.keybar.KeyBarConfig
import io.github.isac322.keep.ui.keybar.KeyBarNamedKey
import io.github.isac322.keep.ui.keybar.KeyBarPreset
import io.github.isac322.keep.ui.keybar.deckBudget
import io.github.isac322.keep.ui.keybar.deckRowHeight
import io.github.isac322.keep.ui.keybar.deckStripScale
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Deck layout drives an agent with the keyboard closed. */
class KeyBarDeckTest(qualifiers: String) : KeepAppTest(qualifiers) {
    private fun key(name: String) = rule.onNode(hasContentDescription(name) and hasClickAction())
    private fun key(label: Int) = key(text(label))
    private fun chord(letter: String, meaning: Int) =
        key(text(R.string.kb_labeled_action, "${text(R.string.kb_control)}+$letter", text(meaning)))

    private fun SemanticsNodeInteraction.tap() {
        performTouchInput { click() }
        keep.settle()
    }

    private fun openedThread(): FakeTerminal {
        keep.addMachine("a", listOf(thread("one")))
        return openThread()
    }

    private fun padIsOpen() = key("1").isDisplayed()
    private fun field() = rule.onNode(hasContentDescription(text(R.string.ss_message)))

    @Test
    fun keysWorkWithTheKeyboardClosed() {
        val terminal = openedThread()
        key(R.string.kb_key_escape).assertIsDisplayed()
        key(R.string.kb_key_escape).tap()
        key(R.string.kb_key_up).tap()
        assertEquals(listOf("<ESCAPE>", "<UP>"), terminal.sent)
        field().assertIsFocused()
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun aHardwareKeyboardPressesAFocusedKeyOnce() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        instrumentation.setInTouchMode(false)
        try {
            val terminal = openedThread()
            for (name in listOf(R.string.kb_key_escape, R.string.kb_key_up)) {
                terminal.sent.clear()
                key(name).performSemanticsAction(SemanticsActions.RequestFocus)
                keep.settle()
                key(name).assertIsFocused()
                for (press in listOf(Key.Enter, Key.Spacebar, Key.DirectionCenter)) key(name).performKeyInput { pressKey(press) }
                keep.settle()
                assertEquals(text(name), 3, terminal.sent.size)
            }
        } finally {
            instrumentation.setInTouchMode(true)
        }
    }

    @Test
    fun aModifierNeverAppliesWhileItsKeyIsHidden() {
        val terminal = openedThread()
        val screen = keep.activity.get().window.decorView
        val tall = screen.height - (160 * screen.resources.displayMetrics.density).toInt()
        for (action in listOf(SemanticsActions.OnClick, SemanticsActions.OnLongClick)) {
            key(R.string.kb_control).performSemanticsAction(action)
            keep.settle()
            keep.showKeyboard(tall)
            key(R.string.kb_control).assertDoesNotExist()
            field().performTextInput("c")
            keep.settle()
            keep.showKeyboard(0)
        }
        assertEquals(listOf("c", "c"), terminal.sent)
        assertEquals(emptyList<String>(), terminal.chords)
    }

    @Test
    fun aChordIsSentOnceAndCtrlStaysInPlace() {
        val terminal = openedThread()
        val ctrl = key(R.string.kb_control)
        val before = ctrl.bounds()
        ctrl.tap()
        assertEquals("Ctrl while armed", before, ctrl.bounds())
        chord("C", R.string.deck_interrupt).tap()
        assertEquals(listOf("ctrl+c"), terminal.chords)
        assertEquals("Ctrl after the chord", before, ctrl.bounds())
        key(R.string.kb_key_escape).tap()
        assertEquals("Escape without Ctrl", listOf("ctrl+c"), terminal.chords)
    }

    @Test
    fun aLockedModifierStaysUntilItIsTapped() {
        val terminal = openedThread()
        key(R.string.kb_control).performSemanticsAction(SemanticsActions.OnLongClick)
        keep.settle()
        repeat(2) { chord("D", R.string.deck_end_input).tap() }
        assertEquals(listOf("ctrl+d", "ctrl+d"), terminal.chords)
        key(R.string.kb_control).tap()
        key(R.string.kb_key_escape).tap()
        assertEquals("unlocked", 2, terminal.chords.size)
    }

    // The pad covers the terminal as the keyboard does, even through a fold.
    // Guards: I5
    @Test
    fun theKeyPadNeverResizesTheTerminal() {
        val terminal = openedThread()
        val other = if (wide) COVER else WIDE
        key(R.string.deck_open_pad).tap()
        key("1").tap()
        assertEquals(listOf("1"), terminal.sent)
        assertEquals("opening", emptyList<Any>(), terminal.resizes)

        keep.resizeTo(other)
        assertTrue("open after the fold", padIsOpen())
        val folded = terminal.resizes.single()
        keep.back()
        assertFalse(padIsOpen())
        assertEquals("closing", listOf(folded), terminal.resizes)

        keep.resizeTo(if (wide) WIDE else COVER)
        keep.resizeTo(other)
        assertEquals("the same fold without the pad", folded, terminal.size)
    }

    @Test
    fun backClosesThePadAndKeepsTheThread() {
        val terminal = openedThread()
        key(R.string.deck_open_pad).tap()
        assertTrue(padIsOpen())
        keep.back()
        assertFalse(padIsOpen())
        terminal().assertIsDisplayed()
        assertLive(terminal, "back")
    }

    /** Also true while a keyboard covers the pad. */
    private fun padStaysOpen() = key(R.string.deck_open_keyboard).isDisplayed()

    @Test
    fun thePadIsRememberedInTheBackground() {
        openedThread()
        key(R.string.deck_open_pad).tap()
        assertTrue(padIsOpen())
        rule.waitUntil(5_000) { keep.app.store.settings.value.keyPadOpen }
    }

    @Test
    fun theKeyboardReplacesThePad() {
        openedThread()
        key(R.string.deck_open_pad).tap()
        field().performSemanticsAction(SemanticsActions.RequestFocus)
        keep.showKeyboard(900)
        assertFalse(padStaysOpen())
        key(R.string.deck_open_pad).assertIsDisplayed()
    }

    @Test
    fun aLateKeyboardDoesNotCloseThePad() {
        openedThread()
        keep.showKeyboard(900)
        keep.showKeyboard(0)
        field().assertIsFocused()
        key(R.string.deck_open_pad).tap()
        field().assertIsNotFocused()
        keep.showKeyboard(900)
        assertTrue("under a late keyboard", padStaysOpen())
        keep.showKeyboard(0)
        assertTrue(padIsOpen())
    }

    @Test
    fun theKeyboardButtonClosesThePadWithoutASoftKeyboard() {
        openedThread()
        key(R.string.deck_open_pad).tap()
        key(R.string.deck_open_keyboard).tap()
        keep.settle()
        assertFalse(padIsOpen())
        field().assertIsFocused()
    }

    /** Waiting for a background write can push the Compose clock far ahead of the system clock. */
    @Test
    fun timeoutsPassWhileTheComposeClockIsAhead() {
        openedThread()
        key(R.string.deck_open_pad).tap()
        rule.mainClock.advanceTimeBy(10_000)
        key(R.string.deck_open_keyboard).tap()
        assertFalse(padIsOpen())
    }

    @Test
    fun openingThePadDropsAnArmedModifierAndKeepsALock() {
        val terminal = openedThread()
        key(R.string.kb_control).tap()
        key(R.string.deck_open_pad).tap()
        key("1").tap()
        assertEquals(listOf("1"), terminal.sent)
        assertEquals("after a tap", emptyList<String>(), terminal.chords)

        keep.back()
        key(R.string.kb_control).performSemanticsAction(SemanticsActions.OnLongClick)
        keep.settle()
        key(R.string.deck_open_pad).tap()
        key("${text(R.string.kb_control)}+2").tap()
        assertEquals("while locked", listOf("ctrl+2"), terminal.chords)
    }

    @Test
    fun aSecondFingerUsesTheModifierUnderTheFirst() {
        val terminal = openedThread()
        val ctrl = key(R.string.kb_control).bounds().center
        val up = key(R.string.kb_key_up).bounds().center
        rule.onAllNodes(isRoot()).onFirst().performTouchInput {
            down(0, ctrl)
            down(1, up)
            up(1)
            up(0)
        }
        keep.settle()
        assertEquals(listOf("ctrl+<UP>"), terminal.chords)
        key(R.string.kb_key_escape).tap()
        assertEquals("Escape after the chord", listOf("ctrl+<UP>"), terminal.chords)
    }

    @Test
    fun aChordHoldsWhicheverFingerLiftsFirst() {
        val terminal = openedThread()
        key(R.string.deck_open_pad).tap()
        val ctrl = key(R.string.kb_control).bounds().center
        val two = key("2").bounds().center
        for (first in 0..1) {
            rule.onAllNodes(isRoot()).onFirst().performTouchInput {
                down(0, ctrl)
                down(1, two)
                up(first)
                up(1 - first)
            }
            keep.settle()
        }
        assertEquals(listOf("ctrl+2", "ctrl+2"), terminal.chords)
        key("2").tap()
        assertEquals("nothing stays armed", 2, terminal.chords.size)
    }

    @Test
    fun enterBesideTheFieldTakesTheModifierUnderAnotherFinger() {
        val terminal = openedThread()
        val alt = key(R.string.kb_alt).bounds().center
        val enter = key(R.string.kb_key_enter).bounds().center
        for (first in 0..1) {
            rule.onAllNodes(isRoot()).onFirst().performTouchInput {
                down(0, alt)
                down(1, enter)
                up(first)
                up(1 - first)
            }
            keep.settle()
        }
        assertEquals(listOf("alt+<ENTER>", "alt+<ENTER>"), terminal.chords)
        key(R.string.kb_key_enter).tap()
        assertEquals("nothing stays armed", 2, terminal.chords.size)
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun aHardwareKeyUsesUpAnArmedModifier() {
        val terminal = openedThread()
        key(R.string.kb_control).tap()
        field().performKeyInput { pressKey(Key.DirectionLeft) }
        keep.settle()
        field().performKeyInput { pressKey(Key.DirectionRight) }
        keep.settle()
        assertEquals(listOf("ctrl+<LEFT>"), terminal.chords)
        assertEquals(listOf("<LEFT>", "<RIGHT>"), terminal.sent)
    }

    @Test
    fun aKeyInTheChordStripOutlivesTheModifier() {
        val terminal = openedThread()
        val root = rule.onAllNodes(isRoot()).onFirst()
        val ctrl = key(R.string.kb_control).bounds().center
        root.performTouchInput { down(0, ctrl) }
        keep.settle()
        val c = chord("C", R.string.deck_interrupt).bounds().center
        root.performTouchInput {
            down(1, c)
            up(0)
        }
        keep.settle()
        root.performTouchInput { up(1) }
        keep.settle()
        assertEquals(listOf("ctrl+c"), terminal.chords)
        key(R.string.kb_key_escape).assertIsDisplayed()
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun theFieldForwardsHardwareModifiers() {
        val terminal = openedThread()
        field().performKeyInput {
            withKeyDown(Key.ShiftLeft) { pressKey(Key.Tab) }
            withKeyDown(Key.CtrlLeft) { pressKey(Key.DirectionLeft) }
            pressKey(Key.Tab)
        }
        keep.settle()
        assertEquals(listOf("shift+<TAB>", "ctrl+<LEFT>"), terminal.chords)
        assertEquals(listOf("<TAB>", "<LEFT>", "<TAB>"), terminal.sent)
    }

    @Test
    fun aShortScreenGivesUpFieldLinesThenThePadThenTheKeyRow() {
        fun budget(room: Int, keyboard: Int = 0) = deckBudget(room.dp, keyboard.dp, padOpen = true, line = 20.dp)
        assertEquals(DeckBudget(fieldLines = 6, pad = true, row = true), budget(500))
        assertEquals(DeckBudget(fieldLines = 1, pad = true, row = true), budget(304))
        assertEquals(false to true, budget(303).run { pad to row })
        assertEquals(DeckBudget(fieldLines = 1, pad = false, row = false), budget(60))
        assertEquals("under a keyboard", DeckBudget(fieldLines = 1, pad = true, row = false), budget(320, keyboard = 250))
        val large = deckBudget(304.dp, 0.dp, padOpen = true, line = 20.dp, rowHeight = deckRowHeight(1.3f))
        assertEquals("a taller key row", false to true, large.pad to large.row)
    }

    @Test
    fun theStripCutsAKeyNearItsMiddleOrShowsThemAll() {
        val arrows = setOf(KeyBarNamedKey.Left, KeyBarNamedKey.Right)
        val keys = KeyBarConfig.preset(KeyBarPreset.Deck).keys
        val compact = keys.map { it.size.pitchDp }.toIntArray()
        val wide = keys.filterNot { (it.action as? KeyBarAction.Named)?.key in arrows }.map { it.size.pitchDp }.toIntArray()
        // The room beside the pinned keys at 344, 411 and 819 dp.
        for ((viewport, widths) in listOf(155 to compact, 222 to compact, 542 to wide)) {
            val scale = deckStripScale(widths, viewport)
            assertTrue("scale $scale at $viewport", scale in 0.92f..1.35f)
            var start = 0f
            val cut = widths.toList().firstNotNullOf { width ->
                val end = start + width * scale
                ((viewport - start) / (width * scale)).takeIf { end > viewport }.also { start = end }
            }
            assertTrue("cut at $cut of a key at $viewport", cut in 0.34f..0.66f)
        }
        assertEquals("all keys fit", 1.25f, deckStripScale(intArrayOf(40, 40), 100), 0.001f)
        assertEquals("all keys nearly fit", 0.95f, deckStripScale(intArrayOf(50, 50), 95), 0.001f)
    }
}
