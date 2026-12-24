package io.github.isac322.keep

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Rect
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.SettingsCategory
import io.github.isac322.keep.core.ThreadAction
import io.github.isac322.keep.ui.label
import io.github.isac322.keep.ui.keybar.KeyBarAction
import io.github.isac322.keep.ui.keybar.KeyBarConfig
import io.github.isac322.keep.ui.keybar.KeyBarKey
import io.github.isac322.keep.ui.keybar.KeyBarNamedKey
import io.github.isac322.keep.ui.keybar.KeyBarSize
import io.github.isac322.keep.ui.machinePalette
import io.github.isac322.keep.ui.sidebar.RailWidthDp
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.robolectric.Shadows.shadowOf

/** The decisions and working defaults in docs/ANDROID_PRD.md that need the whole app. */
class ProductDecisionTest(qualifiers: String) : KeepAppTest(qualifiers) {
    private val density get() = keep.activity.get().resources.displayMetrics.density
    /** The footer's; the cover's title bar has one too while no thread is open. */
    private val newThread get() = rule.onAllNodes(hasContentDescription(text(R.string.sb_new_thread)) and hasClickAction()).onLast()
    private fun textInput() = rule.onNode(hasContentDescription(text(R.string.ss_message)))
    private fun shelves() = listOf(R.string.j_working, R.string.sb_snoozed_shelf, R.string.sb_settled_shelf).map { shelf(text(it)) }
    private fun oneOfEach() = listOf(
        thread("recent", ""","lastActivityAt":9"""), thread("asks", ""","lastActivityAt":1$asking"""),
        thread("pinned", ""","shelf":"pinned","pinnedAt":1"""),
        thread("settled", ""","shelf":"settled","settledAt":1"""),
        thread("snoozed", ""","shelf":"snoozed","snoozedUntil":4102444800000"""),
        thread("working", ""","isWorkingEffective":true,"workingSince":1"""),
    )

    /** Thin filled boxes. */
    private fun dividers(among: SemanticsMatcher) = rule.onAllNodes(
        SemanticsMatcher("divider") { node ->
            node.config.any { it.key.name == "BackgroundColor" } && node.size.height in 1..(2 * density).toInt()
        } and among, useUnmergedTree = true,
    ).fetchSemanticsNodes().map { it.boundsInRoot }

    private fun swipe(from: Float, by: Float) {
        rule.onAllNodes(isRoot()).onFirst().performTouchInput {
            swipe(Offset(from * density, height * 0.6f), Offset((from + by) * density, height * 0.6f), 200)
        }
        keep.settle()
    }

    private fun Bitmap.pixels(area: Rect) = IntArray(area.width() * area.height()).also {
        getPixels(it, 0, area.width(), area.left, area.top, area.width(), area.height())
    }
    private fun androidx.compose.ui.geometry.Rect.toPixels() = Rect(left.toInt(), top.toInt(), right.toInt(), bottom.toInt())

    // Guards: S1
    @Test
    fun theInboxGoesPinnedDividerNeedsYouRestAndThenTheShelves() {
        keep.addMachine("a", oneOfEach())
        keep.launch()
        expand(true)
        val pinned = row("pinned").bounds()
        val asks = row("asks").bounds()
        assertEquals("one divider below the pinned threads", 1,
            dividers(SemanticsMatcher("in the list") { true }).count { it.top >= pinned.bottom && it.bottom <= asks.top })
        val order = listOf(pinned, asks, row("recent").bounds()) + shelves().map { it.bounds() } + newThread.bounds()
        assertEquals(order.map { it.top }.sorted(), order.map { it.top })
        val (working, snoozed, settled, footer) = order.takeLast(4)
        assertEquals("shelves sit on the footer", listOf(snoozed.top, settled.top, footer.top), listOf(working.bottom, snoozed.bottom, settled.bottom))
    }

    // Guards: S1
    @Test
    fun theSortOrderAndTheProjectViewCanBeChosen() {
        keep.addMachine("a", listOf(
            thread("busy", ""","lastActivityAt":2,"createdAt":1"""), thread("new", ""","lastActivityAt":1,"createdAt":2"""),
        ))
        keep.launch()
        expand(true)
        fun busyIsFirst() = row("busy").bounds().top < row("new").bounds().top
        assertTrue("most recent activity first", busyIsFirst())
        fun choose(label: Int) {
            openSettings()
            rule.onNode(hasText(text(R.string.st_sidebar)) and hasClickAction()).click()
            rule.onNode(hasText(text(label)) and hasClickAction() and !hasText(text(R.string.st_sidebar))).click()
            repeat(5) { if (!newThread.isDisplayed()) keep.back() }
        }
        choose(R.string.st_created)
        assertFalse("newest first", busyIsFirst())
        val project = rule.onNode(hasContentDescription(text(R.string.sb_project_actions_named, "tool")))
        assertFalse(project.isDisplayed())
        choose(R.string.st_group_projects)
        project.assertIsDisplayed()
        assertFalse("newest first in a project", busyIsFirst())
    }

    private fun openSettings() = rule.onNode(hasContentDescription(text(R.string.sb_settings)) and hasClickAction()).click()

    // Guards: S3
    @Test
    fun shelvesStartClosedAndStayHowTheUserLeavesThem() {
        keep.addMachine("a", oneOfEach())
        keep.launch()
        if (wide) {
            shelves().first().assertIsDisplayed()
            assertFalse("Working is one line", row("working").isDisplayed())
        }
        expand(true)
        fun open() = listOf("working", "snoozed", "settled").filter { row(it).isDisplayed() }
        assertEquals(emptyList<String>(), open())
        shelves().first().click()
        assertEquals(listOf("working"), open())
        keep.restart()
        assertEquals("after a restart", listOf("working"), open())
        shelves().first().click()
        keep.restart()
        assertEquals("after closing it", emptyList<String>(), open())
    }

    @Test
    fun anOpenShelfUsesTheFreeSpaceAndLeavesRoomForTheList() {
        fun working(count: Int) = List(count) { thread("w$it", ""","isWorkingEffective":true,"workingSince":1""") }
        fun shown(id: String) = rule.onAllNodes(hasContentDescription("Thread $id ·", substring = true))
            .fetchSemanticsNodes().any { it.boundsInRoot.height >= 59 * density }
        keep.addMachine("a", working(6) + thread("one"))
        keep.launch()
        expand(true)
        shelves().first().click()
        repeat(6) { assertTrue("w$it shows without scrolling", shown("w$it")) }
        assertTrue(shown("one"))

        keep.update("a", working(30) + List(30) { thread("idle$it") })
        keep.settle()
        val list = shelves().first().bounds().top - rule.onAllNodes(hasContentDescription("Thread idle", substring = true))
            .fetchSemanticsNodes().minOf { it.boundsInRoot.top }
        assertTrue("the list keeps its floor: ${list / density}dp", list >= 167 * density)
    }

    // Guards: S4
    @Test
    fun theWideSidebarStartsCollapsedAndSurvivesARestart() {
        assumeTrue(wide)
        keep.addMachine("a", listOf(thread("one")))
        keep.launch()
        val rail = RailWidthDp * density
        // The scrim beside the open list has the same label.
        fun toggle(label: Int) = rule.onAllNodes(hasContentDescription(text(label)) and hasClickAction()).onLast().click()
        assertEquals(rail, row("one").bounds().width, 1f)
        toggle(R.string.sb_sidebar_expand)
        assertTrue(row("one").bounds().width > 2 * rail)
        keep.restart()
        assertTrue("open after a restart", row("one").bounds().width > 2 * rail)
        toggle(R.string.sb_sidebar_collapse)
        keep.restart()
        assertEquals("collapsed after a restart", rail, row("one").bounds().width, 1f)
    }

    // Guards: S5
    @Test
    fun anExpandedRowGainsATitleAndDetailsAboveAnUnmovedTerminal() {
        fun session(title: String, branch: String) =
            thread("one", ""","snapshot":{"branch":"$branch"}""").replace("Thread one", "Thread one $title")
        keep.addMachine("a", listOf(session("alpha", "main")))
        openThread()
        val before = terminal().bounds()
        expand(true)
        assertEquals(before, terminal().bounds())
        val row = row("one").bounds().toPixels()
        assertTrue("it covers the terminal", row.right > before.left)
        val beside = Rect(row.left + (RailWidthDp * density).toInt(), row.top, row.right, row.bottom)
        fun drawn(title: String, branch: String): List<Int> {
            keep.update("a", listOf(session(title, branch)))
            keep.settle()
            return keep.screenshot().pixels(beside).toList()
        }
        val base = drawn("alpha", "main")
        assertEquals("a stable picture", base, drawn("alpha", "main"))
        assertNotEquals("the title shows", base, drawn("omega", "main"))
        assertNotEquals("the branch shows", base, drawn("alpha", "topic"))
    }

    @Test
    fun theHeaderKeepsTheWholeProjectNameNextToALongBranchAndMachine() {
        fun session(branch: String) = thread("one", ""","snapshot":{"branch":"$branch"}""")
        keep.addMachine("a", listOf(session("main")))
        keep.addMachine("machine-with-a-long-name-".repeat(3), listOf(thread("two")))
        openThread()
        val project = rule.onNode(hasText("tool"), useUnmergedTree = true)
        project.assertIsDisplayed()
        val whole = project.bounds().width
        keep.update("a", listOf(session("feature/a-very-long-branch-name-".repeat(4))))
        keep.settle()
        project.assertIsDisplayed()
        assertEquals("the branch gives way", whole, project.bounds().width, 1f)
        val title = rule.onAllNodes(hasText("Thread one"), useUnmergedTree = true).fetchSemanticsNodes()
            .map { it.boundsInRoot }.filterNot { it.isEmpty }.minBy { it.top }
        assertTrue("the title keeps room", title.width > 60 * density)
    }

    @Test
    fun aLongProjectNameLeavesRoomForTheMachine() {
        keep.addMachine("a", listOf(thread("one")), project = "a-project-with-quite-a-long-name-".repeat(3))
        keep.addMachine("b", listOf(thread("two")))
        openThread()
        // The lists name machines in one text with the project; only the header has a label of its own.
        val machine = rule.onNode(hasText("Machine a"), useUnmergedTree = true)
        machine.assertIsDisplayed()
        assertTrue("${machine.bounds().width / density}dp", machine.bounds().width >= 40 * density)
    }

    @Test
    fun theRailGivesWorkingTheSpaceOfTheShelvesItHides() {
        assumeTrue(wide)
        val rest = List(3) { thread("idle$it") } + oneOfEach().takeLast(3)
        keep.app.store.updateSettings { it.copy(collapsedShelves = emptySet()) }
        keep.addMachine("a", rest)
        keep.launch()
        keep.resizeTo("w875dp-h420dp-320dpi")
        row("working").assertIsDisplayed()
        assertTrue(row("working").bounds().height > 30 * density)
    }

    // Guards: S6, S10
    @Test
    fun aSwipeOpensAndClosesTheListFromEveryPlace() {
        keep.addMachine("a", listOf(thread("one")))
        keep.launch()
        val width = keep.activity.get().window.decorView.width / density
        fun opens(where: String, from: Float) { swipe(from, 220f); assertTrue("opens from $where", listOpen()) }
        fun closes(where: String, from: Float) { swipe(from, -220f); assertFalse("closes from $where", listOpen()) }
        val list = 240f
        if (wide) {
            opens("the rail", RailWidthDp / 2f)
            closes("the list", list)
        }
        opens("the empty screen", width * 0.4f)
        closes("the empty screen", width - 8)
        keep.app.store.updateSettings { it.copy(sidebarExpanded = false) }
        openedThread()
        opens("the terminal", width * 0.4f)
        closes("the list", list)
        opens("the terminal", width * 0.4f)
        closes("the terminal", width - 8)
    }

    private fun openedThread() {
        if (!wide) expand(true)
        row("one").click()
        assertFalse(listOpen())
    }

    // Guards: S8
    @Test
    fun theProjectIconLeadsAndTheAgentIsASmallerMark() {
        keep.addMachine("a", listOf(thread("one")))
        keep.launch()
        expand(true)
        val icons = row("one").bounds().toPixels().apply { right = left + (RailWidthDp * density).toInt() }
        fun drawn(session: String): IntArray {
            keep.update("a", listOf(session))
            keep.settle()
            return keep.screenshot().pixels(icons)
        }
        val base = drawn(thread("one"))
        /** Where the icons change with one property of the thread. */
        fun changed(session: String): Rect {
            val now = drawn(session)
            val at = base.indices.filter { base[it] != now[it] }
            assertTrue("no icon for $session", at.isNotEmpty())
            return Rect(at.minOf { it % icons.width() }, at.minOf { it / icons.width() }, at.maxOf { it % icons.width() } + 1, at.maxOf { it / icons.width() } + 1)
        }
        val project = changed(thread("one", ""","snapshot":{"isScratch":true}"""))
        val agent = changed(thread("one").replace("claude", "another"))
        assertTrue("project $project, agent $agent", project.width() * project.height() > 2 * agent.width() * agent.height())
    }

    // Guards: S9
    @Test
    fun theFooterIsOneLineOfActionsWithoutAMenu() {
        keep.addMachine("a", listOf(thread("one")))
        keep.launch()
        fun footer(): Map<String, Float> {
            val line = newThread.bounds()
            return rule.onAllNodes(hasClickAction()).fetchSemanticsNodes()
                .filter { SemanticsProperties.HideFromAccessibility !in it.config && it.boundsInRoot.bottom > line.top }
                .associate { checkNotNull(it.config.getOrNull(SemanticsProperties.ContentDescription)).single() to it.boundsInRoot.top - line.top }
        }
        fun oneLine(vararg labels: Int) = labels.associate { text(it) to 0f }
        if (wide) assertEquals(oneLine(R.string.sb_new_thread), footer())
        expand(true)
        val collapse = text(R.string.sb_sidebar_collapse)
        assertEquals(oneLine(R.string.sb_new_thread, R.string.sb_add_project, R.string.sb_archived_threads, R.string.sb_settings), footer() - collapse)
        openSettings()
        rule.onNode(hasText(text(R.string.mc_title)) and hasClickAction()).assertIsDisplayed()
    }

    // Guards: S10, W4
    @Test
    fun theCoverHasNoRailAndItsThreadCountOpensTheListOverTheTerminal() {
        assumeTrue(!wide)
        keep.addMachine("a", listOf(thread("one"), thread("two")))
        openThread()
        assertFalse(row("one").isDisplayed())
        val before = terminal().bounds()
        assertEquals("the terminal spans the screen", keep.activity.get().window.decorView.width.toFloat(), before.width, 8 * density)
        val count = rule.onNode(hasContentDescription(text(R.string.sb_sidebar_toggle_count, text(R.string.sb_sidebar_expand), 2)))
        count.assertIsDisplayed()
        count.click()
        assertTrue(listOpen())
        row("two").assertIsDisplayed()
        assertEquals(before, terminal().bounds())
    }

    // Guards: T2, I5
    @Test
    fun theUserChoosesBetweenThePhonesGridAndTheDesktopsGrid() {
        keep.addMachine("a", listOf(thread("one")))
        val terminal = openThread()
        fun choose(label: Int) {
            rule.onNode(hasContentDescription(text(R.string.ss_thread_actions))).click()
            rule.onNode(hasText(text(label)) and hasClickAction()).click()
        }
        fun changeFontAndWidth(to: String) {
            keep.app.store.updateSettings { it.copy(fontSizeSp = it.fontSizeSp + 2) }
            keep.settle()
            keep.resizeTo(to)
        }
        choose(R.string.ss_fit_desktop)
        changeFontAndWidth(if (wide) COVER else WIDE)
        assertEquals("the desktop size is kept", emptyList<Any>(), terminal.resizes)
        choose(R.string.ss_fit_phone)
        assertEquals("the phone's grid", 1, terminal.resizes.size)
        changeFontAndWidth(if (wide) WIDE else COVER)
        assertEquals("the phone's grid follows font and width", 3, terminal.resizes.size)
    }

    // Guards: T3, I8
    @Test
    fun aTapOnAUrlOpensIt() {
        keep.addMachine("a", listOf(thread("one")))
        keep.machines.getValue("a").link = "https://docs.example/page"
        openThread()
        val app = shadowOf(keep.app)
        while (app.nextStartedActivity != null) Unit
        terminal().performTouchInput { click() }
        keep.settle()
        val opened = checkNotNull(app.nextStartedActivity) { "nothing opened" }
        assertEquals(Intent.ACTION_VIEW to "https://docs.example/page", opened.action to opened.dataString)
    }

    // Guards: T3
    @Test
    fun selectingTextOpensNoOtherWindow() {
        keep.addMachine("a", listOf(thread("one")))
        val terminal = openThread()
        val app = shadowOf(keep.app)
        while (app.nextStartedActivity != null) Unit
        terminal().performTouchInput { down(center) }
        org.robolectric.shadows.ShadowLooper.idleMainLooper(1, java.util.concurrent.TimeUnit.SECONDS)
        terminal().performTouchInput { up() }
        keep.settle()
        assertEquals(1, terminal.selections)
        rule.onNode(hasText(text(R.string.term_copy)) and hasClickAction()).assertIsDisplayed()
        terminal().assertIsDisplayed()
        assertNull(app.nextStartedActivity)
        assertEquals("windows", 1, rule.onAllNodes(isRoot()).fetchSemanticsNodes().size)
    }

    // Guards: T4
    @Test
    fun theKeyBarShowsTheUsersKeysInTheUsersSizes() {
        keep.addMachine("a", listOf(thread("one")))
        val terminal = openThread()
        keep.showKeyboard(300)
        fun use(keys: List<KeyBarKey>) {
            keep.app.store.updateSettings { it.copy(keyBar = KeyBarConfig(KeyBarConfig.VERSION, 1, keys).encode()) }
            keep.settle()
        }
        fun key(label: String, size: KeyBarSize) = KeyBarKey(label, KeyBarAction.Named(KeyBarNamedKey.Escape), label, size)
        fun shown(label: String) = rule.onNode(hasContentDescription(label, substring = true) and hasClickAction())
        use(listOf(key("big", KeyBarSize.L), key("tiny", KeyBarSize.XS)))
        assertEquals(KeyBarSize.L.pitchDp / KeyBarSize.XS.pitchDp.toFloat(), shown("big").bounds().width / shown("tiny").bounds().width, 0.05f)
        shown("tiny").click()
        assertEquals(listOf("<ESCAPE>"), terminal.sent)
        fun fitting(size: KeyBarSize): Int {
            use(List(KeyBarConfig.MAX_KEYS) { key("key$it.", size) })
            return (0 until KeyBarConfig.MAX_KEYS).count { shown("key$it.").isDisplayed() }
        }
        assertTrue("small keys fit more", fitting(KeyBarSize.XS) > fitting(KeyBarSize.L))
    }

    // Guards: W2, I6
    @Test
    fun aThreadSeenRecentlyShowsItsLastScreenWhileItAttaches() {
        keep.addMachine("a", listOf(thread("one"), thread("two")))
        openThread()
        fun open(id: String) {
            if (!wide) expand(true)
            row(id).click()
        }
        /** The lower half: the notice about attaching sits at the top. */
        val area = terminal().bounds().toPixels().apply { top = centerY() }
        fun screen() = keep.screenshot().pixels(area).toList()
        val last = screen()
        open("two")
        assertNotEquals("each thread has its own screen", last, screen())
        val machine = keep.machines.getValue("a")
        val gate = CompletableDeferred<Unit>().also { machine.attachGate = it }
        open("one")
        assertEquals("still attaching", 2, machine.attached.size)
        assertEquals("the last screen", last, screen())
        textInput().assertIsNotEnabled()
        gate.complete(Unit)
        keep.settle()
        textInput().performTextInput("x")
        rule.waitForIdle()
        assertEquals(listOf("x"), machine.attached[2].sent)
    }

    // Guards: L2, I10
    @Test
    fun withTwoMachinesTheTitleBarNamesTheMachineInItsColor() {
        keep.addMachine("a", listOf(thread("one")))
        keep.addMachine("b", listOf(thread("two")))
        openThread()
        val label = rule.onNode(hasText("Machine a"), useUnmergedTree = true)
        label.assertIsDisplayed()
        assertTrue("above the terminal", label.bounds().bottom <= terminal().bounds().top)
        val area = label.bounds().toPixels().apply { left = (left - 16 * density).toInt().coerceAtLeast(0) }
        for (choice in listOf(0, 3)) {
            keep.app.store.updateSettings { it.copy(machineColors = mapOf("a" to choice)) }
            keep.settle()
            val pixels = keep.screenshot().pixels(area)
            assertEquals("colors in the label", listOf(choice), machinePalette.indices.filter { machinePalette[it].color(K.isLight).toArgb() in pixels })
        }
    }

    // Guards: L3, I9
    @Test
    fun wideSettingsKeepTheCategoryListBesideEveryPage() {
        keep.addMachine("a", listOf(thread("one")))
        keep.launch()
        expand(true)
        openSettings()
        val heading = SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)
        val groups = listOf(R.string.st_display, R.string.st_input_terminal, R.string.st_alerts_safety, R.string.st_system)
            .map { rule.onNode(hasText(text(it)) and heading) }
        groups.forEach { it.assertIsDisplayed() }
        if (!wide) return
        for (category in SettingsCategory.entries) {
            val title = hasText(text(category.title))
            val entry = rule.onAllNodes(title and hasClickAction() and SemanticsMatcher.keyIsDefined(SemanticsProperties.Selected)).onFirst()
            entry.click()
            groups.forEach { it.assertIsDisplayed() }
            val page = rule.onAllNodes(title and heading).onLast()
            page.assertIsDisplayed()
            assertTrue("${category.name} is beside the list", page.bounds().left >= entry.bounds().right)
        }
    }

    // Guards: L4
    @Test
    fun theThreadMenuIsDividedIntoGroupsAndEndsWithDelete() {
        keep.addMachine("a", listOf(thread("one")))
        openThread()
        rule.onNode(hasContentDescription(text(R.string.ss_thread_actions))).click()
        val inMenu = hasAnyAncestor(isDialog())
        fun label(node: SemanticsNode) = node.config.getOrNull(SemanticsProperties.Text)?.firstOrNull()?.text
        val rows = rule.onAllNodes(inMenu and hasClickAction()).fetchSemanticsNodes().filter { label(it) != null }
        val lines = dividers(inMenu)
        val groups = mutableListOf(mutableListOf<String>())
        rows.forEachIndexed { i, node ->
            if (i > 0 && lines.any { it.top >= rows[i - 1].boundsInRoot.bottom && it.bottom <= node.boundsInRoot.top }) groups += mutableListOf<String>()
            groups.last() += label(node)!!
        }
        fun labels(vararg actions: ThreadAction) = actions.map { text(it.label) }
        assertEquals("what it is, how it runs, what removes it", listOf(
            labels(ThreadAction.PIN, ThreadAction.SNOOZE, ThreadAction.SETTLE, ThreadAction.MARK_UNREAD, ThreadAction.RENAME),
            labels(ThreadAction.UNLOAD) + listOf(text(R.string.ss_copy_screen), text(R.string.ss_fit_desktop)),
            labels(ThreadAction.ARCHIVE, ThreadAction.DELETE),
        ), groups)
    }
}
