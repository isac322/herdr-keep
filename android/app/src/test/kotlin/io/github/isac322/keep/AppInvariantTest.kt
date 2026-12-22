package io.github.isac322.keep

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertContentDescriptionContains
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.test.swipeDown
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.buildProjectCatalog
import io.github.isac322.keep.ui.sidebar.RailWidthDp
import io.github.isac322.keep.ui.ThreadAction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper
import java.util.concurrent.TimeUnit

/** The invariants in .agents/rules/android-invariants.md that need the whole app, unfolded and folded. */
@RunWith(ParameterizedRobolectricTestRunner::class)
@Config(application = KeepApp::class, shadows = [ShadowCore::class])
class AppInvariantTest(private val qualifiers: String) {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var keep: KeepAppHarness
    private val wide get() = qualifiers == WIDE

    private fun thread(id: String, extra: String = "") =
        """{"id":"$id","title":"Thread $id","titleSource":"manual","liveAgent":"claude"$extra}"""

    private val asking = """,
        "primaryAttention":{"kind":"pending_approval","urgencyRank":6,"elevatesInActive":true}"""

    @Before
    fun setUp() {
        RuntimeEnvironment.setQualifiers(qualifiers)
        keep = KeepAppHarness(rule)
    }

    private fun text(id: Int, vararg args: Any) = keep.app.getString(id, *args)
    private fun row(id: String) = rule.onNode(hasContentDescription("Thread $id", substring = true))
    /** Unmerged: a list that covers the whole session hides it from accessibility. */
    private fun terminal() = rule.onNode(hasContentDescription(text(R.string.ss_terminal_address, "one-term")), useUnmergedTree = true)
    private fun shelf(label: String) = rule.onNode(SemanticsMatcher("header of the $label shelf") {
        it.config.getOrNull(SemanticsProperties.ContentDescription)?.single()?.startsWith("$label · ") == true
    })
    private fun listOpen() = keep.app.store.settings.value.sidebarExpanded
    private fun SemanticsNodeInteraction.bounds() = fetchSemanticsNode().boundsInRoot
    private fun SemanticsNodeInteraction.click() {
        performSemanticsAction(SemanticsActions.OnClick)
        keep.settle()
    }
    private fun expand(open: Boolean) {
        keep.app.store.updateSettings { it.copy(sidebarExpanded = open) }
        keep.settle()
    }

    /** Opens the first thread and waits until its terminal takes input. */
    private fun openThread(): FakeTerminal {
        keep.launch()
        if (!wide) expand(true)
        row("one").click()
        assertFalse(listOpen())
        val terminal = keep.machines.values.first().attached.single()
        terminal.resizes.clear()
        rule.onNode(hasContentDescription(text(R.string.ss_message))).performTextInput("ok")
        keep.settle()
        assertEquals("the terminal is live", listOf("ok"), terminal.sent)
        terminal.sent.clear()
        return terminal
    }

    private fun assertLive(terminal: FakeTerminal, after: String) {
        assertFalse("detached after $after", terminal.detached)
        terminal.sent.clear()
        rule.onNode(hasContentDescription(text(R.string.ss_message))).performTextInput("x")
        rule.waitForIdle()
        assertEquals("input after $after", listOf("x"), terminal.sent)
    }

    // 1. The terminal comes first.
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

    // 2. The collapsed list shows only what needs attention now.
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

    // 2 and 3. As on desktop the thread stays in Working, so the request must show there.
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
        rule.onNode(hasContentDescription("Thread one · $approval", substring = true)).assertIsDisplayed()
        keep.app.store.updateSettings { it.copy(collapsedShelves = setOf("working")) }
        keep.settle()
        assertFalse(row("one").isDisplayed())
        shelf(text(R.string.j_working)).assertIsDisplayed().assertContentDescriptionContains(approval, substring = true)
    }

    // 3. Rows keep their place under a finger, then take desktop's order.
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

    @Test
    fun aFilteredProjectStaysWhileItIsTouched() {
        fun sessions(last: Int) = listOf(thread("one", ""","lastActivityAt":$last"""))
        keep.addMachine("a", sessions(1))
        keep.launch()
        val project = buildProjectCatalog(keep.app.hub.state.value, "repository").projects.single()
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

    // 4. Input reaches the terminal immediately.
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

    // 5. App UI never resizes the remote terminal.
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

    // 5. herdr-core resizes a terminal that nobody watches.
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

    // 7. The sidebar widens with the finger, over a terminal that does not move.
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

    // 8. Terminal gestures stay in the terminal.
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

    // 9. Folded and unfolded offer the same actions.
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
        assertTrue("$all", text(R.string.sb_settings) in all && text(ThreadAction.Archive.label) in thread)
        keep.resizeTo(if (wide) COVER else WIDE)
        val (otherThread, otherAll) = offered()
        assertEquals("for the open thread", thread, otherThread)
        assertEquals("including the list", all, otherAll)
    }

    // 10. Machine marks appear only with two or more machines.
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

    companion object {
        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{0}")
        fun widths() = listOf(arrayOf<Any>(WIDE), arrayOf<Any>(COVER))
    }
}
