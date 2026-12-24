package io.github.isac322.keep

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertContentDescriptionContains
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.swipeDown
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.core.ListWording
import io.github.isac322.keep.ui.sidebar.ThreadListData
import io.github.isac322.keep.ui.sidebar.RailWidthDp
import io.github.isac322.keep.core.ThreadAction
import io.github.isac322.keep.ui.label
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.robolectric.shadows.ShadowLooper
import java.util.concurrent.TimeUnit

/** The invariants in .agents/rules/android-invariants.md that need the whole app, unfolded and folded. */
class AppInvariantTest(qualifiers: String) : KeepAppTest(qualifiers) {
    // The terminal comes first.
    // Guards: I1
    @Test
    fun theTerminalKeepsMostOfTheScreenBelowAReachableTitleAndActions() {
        keep.addMachine("a", listOf(thread("one", asking)))
        openThread()
        val screen = keep.activity.get().window.decorView
        val sessionWidth = screen.width - if (wide) RailWidthDp * screen.resources.displayMetrics.density else 0f
        val at = terminal().bounds()
        val share = at.width * at.height / (sessionWidth * screen.height)
        assertTrue("the terminal has only $share of the session area", share >= 0.7f)
        rule.onNode(hasText("Thread one", substring = true)).assertIsDisplayed()
        fun assertStatus(label: Int) =
            rule.onNode(if (wide) hasText(text(label), substring = true) else hasContentDescription(text(label))).assertIsDisplayed()
        assertStatus(R.string.j_approval)
        // An idle thread has no icon, only the label.
        keep.update("a", listOf(thread("one")))
        keep.settle()
        assertStatus(R.string.st_status_idle)
        val actions = rule.onNode(hasContentDescription(text(R.string.ss_thread_actions)))
        actions.assertIsDisplayed()
        actions.click()
        rule.onNode(hasText(text(R.string.ss_copy_screen))).assertExists()
    }

    // The collapsed list shows only what needs attention now.
    // Guards: S2, I2
    @Test
    fun theCollapsedListShowsOnlyUnsettledAndWorkingThreads() {
        keep.addMachine("a", listOf(
            thread("active"), thread("pinned", ""","shelf":"pinned","pinnedAt":1"""),
            thread("working", ""","isWorkingEffective":true,"workingSince":1"""),
            thread("snoozed", ""","shelf":"snoozed","snoozedUntil":4102444800000"""),
            thread("settled", ""","shelf":"settled","settledAt":1"""),
            thread("archived", ""","shelf":"archived","archivedAt":1"""),
        ))
        keep.app.store.updateSettings { it.copy(collapsedShelves = emptySet()) }
        keep.launch()
        val shelves = listOf(R.string.j_working, R.string.sb_snoozed_shelf, R.string.sb_settled_shelf).map(::text)
        fun shown() = listOf("pinned", "active", "working", "snoozed", "settled", "archived").filter { row(it).isDisplayed() } to
            shelves.filter { shelf(it).isDisplayed() }
        val now = if (wide) listOf("pinned", "active", "working") to shelves.take(1) else emptyList<String>() to emptyList()
        assertEquals(now, shown())
        expand(true)
        assertEquals(listOf("pinned", "active", "working", "snoozed", "settled") to shelves, shown())
    }

    // As on desktop the thread stays in Working, so the request must show there.
    // Guards: I2, I3
    @Test
    fun aHelpersRequestShowsWhileItsThreadIsWorking() {
        keep.addMachine("a", listOf(thread("one", ""","isWorkingEffective":true,"workingSince":1$asking""")))
        keep.launch()
        if (!wide) {
            val count = text(R.string.sb_sidebar_toggle_count, text(R.string.sb_sidebar_expand), 1)
            rule.onNode(hasContentDescription(count)).assertIsDisplayed()
            expand(true)
        }
        val approval = text(R.string.j_approval)
        assertFalse(row("one").isDisplayed())
        val working = shelf(text(R.string.j_working))
        working.assertIsDisplayed().assertContentDescriptionContains(approval, substring = true)
        working.click()
        rule.onNode(hasContentDescription("Thread one · $approval", substring = true)).assertIsDisplayed()
    }

    // Rows keep their place under a finger, then take desktop's order.
    // Guards: I3
    @Test
    fun theListReordersOnlyWhenNobodyTouchesIt() {
        fun sessions(one: Int, two: Int) = listOf(
            thread("one", ""","lastActivityAt":$one"""), thread("two", ""","lastActivityAt":$two,"snapshot":{"isScratch":true}"""),
        )
        keep.addMachine("a", sessions(2, 1))
        keep.launch()
        expand(true)
        for (byProject in listOf(false, true)) {
            keep.update("a", sessions(2, 1))
            keep.app.store.updateSettings { it.copy(boringSidebarEnabled = byProject) }
            keep.settle()
            fun oneIsFirst() = row("one").bounds().top < row("two").bounds().top
            assertTrue(oneIsFirst())
            row("one").performTouchInput { down(center) }
            keep.update("a", sessions(2, 3))
            rule.waitForIdle()
            ShadowLooper.idleMainLooper()
            rule.waitForIdle()
            assertTrue("moved under the finger, by project: $byProject", oneIsFirst())
            row("one").performTouchInput { cancel() }
            keep.settle()
            assertFalse("still in the old order, by project: $byProject", oneIsFirst())
        }
    }

    // Guards: I3
    @Test
    fun aFilteredProjectStaysWhileItIsTouched() {
        fun sessions(last: Int) = listOf(thread("one", ""","lastActivityAt":$last"""))
        keep.addMachine("a", sessions(1))
        keep.launch()
        val words = ListWording("", "", "", "", "", "")
        val project = ThreadListData(keep.app.hub.state.value, "repository", words).projects.single()
        keep.app.store.updateSettings { it.copy(boringSidebarEnabled = true, projectFilter = project.key) }
        expand(true)
        row("one").performTouchInput { down(center) }
        keep.update("a", sessions(2))
        rule.waitForIdle()
        ShadowLooper.idleMainLooper()
        rule.waitForIdle()
        row("one").assertIsDisplayed()
        row("one").performTouchInput { cancel() }
    }

    // Input reaches the terminal immediately.
    // Guards: T1, I4
    @Test
    fun theInputFieldSendsEachCharacterWithoutWaitingForSend() {
        keep.addMachine("a", listOf(thread("one")))
        val terminal = openThread()
        val typed = mutableListOf<String>()
        for (char in listOf("/", "?", "#")) {
            rule.onNode(hasContentDescription(text(R.string.ss_message))).performTextInput(char)
            rule.waitForIdle()
            typed += char
            assertEquals(typed, terminal.sent)
        }
    }

    // App UI never resizes the remote terminal.
    // Guards: I5
    @Test
    fun onlyWidthFontAndFitChangesResizeTheTerminalOnceEach() {
        keep.addMachine("a", listOf(thread("one")))
        val terminal = openThread()
        expand(true)
        rule.onNode(hasContentDescription(text(R.string.j_search_threads)) and hasSetTextAction()).performTextInput("one")
        keep.settle()
        keep.showKeyboard(900)
        expand(false)
        assertLive(terminal, "sidebar, search and keyboard")
        rule.onNode(hasContentDescription(text(R.string.ss_message))).performTextInput("long\nmessage\nof\nmany\nlines")
        keep.settle()
        keep.showKeyboard(0)
        rule.onNode(hasContentDescription(text(R.string.ss_thread_actions))).click()
        rule.onNode(hasContentDescription(text(R.string.sb_dismiss))).click()
        assertEquals("app UI", emptyList<Any>(), terminal.resizes)
        assertLive(terminal, "menu")

        fun resizedOnceBy(what: String, change: () -> Unit) {
            terminal.resizes.clear()
            change()
            keep.settle()
            assertEquals("$what: ${terminal.resizes}", 1, terminal.resizes.size)
            assertLive(terminal, what)
        }
        resizedOnceBy("width") { keep.resizeTo(if (wide) COVER else WIDE) }
        resizedOnceBy("font") { keep.app.store.updateSettings { it.copy(fontSizeSp = it.fontSizeSp + 4) } }
        keep.app.store.updateSettings { it.copy(fitMode = FitMode.Desktop) }
        keep.settle()
        assertLive(terminal, "desktop fit")
        resizedOnceBy("fit") { keep.app.store.updateSettings { it.copy(fitMode = FitMode.Phone) } }
        assertEquals("the terminal attached once", listOf(terminal), keep.machines.getValue("a").attached)
    }

    // herdr-core resizes a terminal that nobody watches.
    // Guards: I5
    @Test
    fun aTerminalJoinsTheNewConnectionBeforeItLeavesTheOldOne() {
        keep.addMachine("a", listOf(thread("one")))
        val old = openThread()
        var watched = false
        val next = keep.moveToNewConnection("a") { watched = !old.detached }
        assertTrue("nobody watched the terminal", watched)
        assertTrue("the old connection still has the terminal", old.detached)
        assertEquals("the size", old.size, next.attached.single().size)
    }

    // The sidebar widens with the finger, over a terminal that does not move.
    // Guards: S5, I7
    @Test
    fun theSidebarFollowsTheFingerAndCoversTheTerminal() {
        keep.addMachine("a", listOf(thread("one")))
        openThread()
        val before = terminal().bounds()
        val rail = if (wide) row("one").bounds().width else 0f
        val step = 40 * keep.activity.get().resources.displayMetrics.density
        terminal().performTouchInput { down(Offset(width * 0.3f, centerY)) }
        for (moves in 1..5) {
            terminal().performTouchInput { moveBy(Offset(step, 0f), delayMillis = 50) }
            rule.waitForIdle()
            val list = row("one").bounds()
            assertEquals("the list stays at the edge", 0f, list.left, 0f)
            assertEquals("the list after $moves moves", rail + moves * step, list.width, 2f)
            assertEquals("the terminal while dragging", before, terminal().bounds())
        }
        terminal().performTouchInput { up() }
        keep.settle()
        assertTrue(listOpen())
        assertEquals("the terminal under the open list", before, terminal().bounds())
    }

    // Terminal gestures stay in the terminal.
    // Guards: T3, I8
    @Test
    fun scrollingAndSelectingNeverOpenTheSidebar() {
        keep.addMachine("a", listOf(thread("one")))
        val terminal = openThread()
        terminal().performTouchInput { swipeDown() }
        keep.settle()
        assertNotEquals("the terminal scrolled", 0, terminal.scrolled)
        assertFalse("scrolling opened the list", listOpen())

        terminal().performTouchInput { down(Offset(width * 0.3f, centerY)) }
        ShadowLooper.idleMainLooper(1, TimeUnit.SECONDS)
        assertEquals("the long press selected a word", 1, terminal.selections)
        terminal().performTouchInput {
            repeat(5) { moveBy(Offset(width * 0.1f, 0f), delayMillis = 30) }
            up()
        }
        keep.settle()
        assertTrue("the drag extended the selection", terminal.selections > 1)
        assertFalse("selecting opened the list", listOpen())

        // The same drag without a long press does open it.
        keep.back()
        terminal().performTouchInput { swipe(Offset(width * 0.3f, centerY), Offset(width * 0.8f, centerY), 200) }
        keep.settle()
        assertTrue(listOpen())
    }

    // Folded and unfolded offer the same actions.
    // Guards: I9
    @Test
    fun bothPosturesOfferTheSameActions() {
        keep.addMachine("a", listOf(thread("one", asking), thread("two")))
        openThread()
        // Rows, titles and counts describe threads; everything else is an action.
        fun actions(inDialog: Boolean) = rule.onAllNodes(hasClickAction() and hasAnyAncestor(isDialog()).let { if (inDialog) it else !it })
            .fetchSemanticsNodes()
            .filterNot { SemanticsProperties.HideFromAccessibility in it.config }
            .mapNotNull { node ->
                node.config.getOrNull(SemanticsProperties.ContentDescription)?.joinToString()
                    ?: node.config.getOrNull(SemanticsProperties.Text)?.joinToString()
            }
            .filterNot { "Thread one" in it || "Thread two" in it || "tool" in it }
            .mapTo(sortedSetOf()) { it.substringBefore(" · ") }
        fun offered(): Pair<Set<String>, Set<String>> {
            val title = actions(inDialog = false)
            rule.onNode(hasContentDescription(text(R.string.ss_thread_actions))).click()
            val sheet = actions(inDialog = true)
            rule.onNode(hasContentDescription(text(R.string.sb_dismiss))).click()
            expand(true)
            val list = actions(inDialog = false)
            expand(false)
            return (title + sheet) to (title + sheet + list)
        }
        val (thread, all) = offered()
        assertTrue("$all", text(R.string.sb_settings) in all && text(ThreadAction.ARCHIVE.label) in thread)
        keep.resizeTo(if (wide) COVER else WIDE)
        val (otherThread, otherAll) = offered()
        assertEquals("for the open thread", thread, otherThread)
        assertEquals("including the list", all, otherAll)
    }

    // Machine marks appear only with two or more machines.
    // Guards: I10
    @Test
    fun machinesAreNamedOnlyWhenThereAreTwo() {
        keep.addMachine("a", listOf(thread("one")))
        openThread()
        expand(true)
        fun named() = rule.onAllNodes(hasContentDescription("Machine a", substring = true)).fetchSemanticsNodes().size to
            rule.onAllNodes(hasText("Machine a", substring = true)).fetchSemanticsNodes().size
        assertEquals("one machine", 0 to 0, named())
        keep.addMachine("b", listOf(thread("two")))
        keep.settle()
        assertEquals("the row and the title bar", 1 to 1, named())
    }
}
