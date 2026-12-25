package io.github.isac322.keep

import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.isSelectable
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onLast
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.NewThread
import io.github.isac322.keep.core.ThreadMode
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The new-thread sheet: PRD L8, W9 and W10. */
class NewThreadTest(qualifiers: String) : KeepAppTest(qualifiers) {
    private val inSheet = hasAnyAncestor(isDialog())
    private val macFacts = projectFacts(listOf("/work/tool", "/work/blog"))
    private val sheetTitle get() = rule.onAllNodes(hasText(text(R.string.nt_title)) and inSheet)

    private fun machines() {
        keep.addMachine("mac", listOf(thread("one", ""","lastActivityAt":5""")), facts = macFacts)
        keep.addMachine("dev", listOf(thread("two")), facts = projectFacts(listOf("/work/tool")))
    }
    private fun openSheet() =
        rule.onAllNodes(hasContentDescription(text(R.string.sb_new_thread)) and hasClickAction()).onFirst().click()
    private fun agent(name: String) = rule.onNode(hasContentDescription(text(R.string.nt_start_with, name)) and inSheet)
    private fun project(name: String) = rule.onNode(hasText(name) and isSelectable() and inSheet)
    private fun option(label: Int) = rule.onNode(hasText(text(label)) and isSelectable() and inSheet)
    /** The option; the row of a project names its machines too. */
    private fun machine(core: String) = rule.onAllNodes(hasText("Machine $core") and isSelectable() and inSheet).onLast()
    private fun search() = rule.onNode(hasContentDescription(text(R.string.nt_search)) and hasSetTextAction())
    /** The button that shows where the thread runs. */
    private fun options() = rule.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.StateDescription) and hasClickAction() and inSheet).onLast()
    private fun started(core: String) = keep.machines.getValue(core).started
    private fun open() = sheetTitle.fetchSemanticsNodes().isNotEmpty()
    private fun launch(core: String, mode: ThreadMode, agent: String, project: String = "tool", branch: String = "") =
        NewThread(core, mode, "/work/$project", project, agent, branch)
    private fun SemanticsNodeInteraction.touch() {
        performTouchInput { click() }
        keep.settle()
    }

    // Guards: L8
    @Test
    fun everyProjectAndMachineKeepsItsSettingsAcrossRestarts() {
        machines()
        keep.launch()
        openSheet()
        project("tool").click()
        options().click()
        option(R.string.nt_local).click()
        agent("Codex").touch()
        assertEquals(listOf(launch("mac", ThreadMode.LOCAL, "codex")), started("mac"))

        openSheet()
        project("tool").click()
        options().click()
        machine("dev").click()
        option(R.string.nt_worktree).click()
        agent("Claude Code").touch()
        assertEquals(listOf(launch("dev", ThreadMode.WORKTREE, "claude")), started("dev"))

        keep.restart()
        openSheet()
        project("tool").click()
        assertPreferred("Claude Code")
        agent("Shell").assertIsEnabled()
        options().click()
        machine("mac").click()
        assertPreferred("Codex")
        agent("Codex").touch()
        assertEquals("what was chosen on this machine", launch("mac", ThreadMode.LOCAL, "codex"), started("mac").last())
    }

    /** The launches saved for the place that is shown decide which button stands out. */
    private fun assertPreferred(name: String) = assertEquals(name, rule.onAllNodes(
        SemanticsMatcher("the suggested agent") { it.config.getOrNull(SemanticsProperties.Selected) == true && it.isAgent() } and inSheet,
    ).fetchSemanticsNodes().single().config[SemanticsProperties.ContentDescription].single().let { label ->
        listOf("Claude Code", "Codex", text(R.string.nt_shell)).single { label == text(R.string.nt_start_with, it) }
    })
    private fun SemanticsNode.isAgent() = config.getOrNull(SemanticsProperties.ContentDescription)?.single()?.startsWith(text(R.string.nt_start_with, "")) == true

    // Guards: L8
    @Test
    fun oneTapStartsOneThreadAndTheAgentsKeepTheirPlaces() {
        machines()
        keep.launch()
        val gate = CompletableDeferred<Unit>().also { keep.machines.getValue("mac").startGate = it }
        openSheet()
        val order = listOf("Shell", "Claude Code", "Codex").map { agent(it).bounds().left }
        agent("Codex").performTouchInput { click(); click() }
        keep.settle()
        agent("Claude Code").assertIsNotEnabled()
        assertEquals(1, started("mac").size)
        gate.complete(Unit)
        keep.settle()
        assertTrue("the sheet leaves", !open())
        openSheet()
        assertEquals(order, listOf("Shell", "Claude Code", "Codex").map { agent(it).bounds().left })
    }

    // Guards: L8
    @Test
    fun aFailedStartKeepsTheSheetAndIsNotRemembered() {
        machines()
        keep.launch()
        val gate = CompletableDeferred<Unit>().also { keep.machines.getValue("mac").startGate = it }
        openSheet()
        agent("Codex").touch()
        gate.completeExceptionally(CoreException.Other("no"))
        keep.settle()
        rule.onNode(hasText(text(R.string.flow_thread_error))).assertIsDisplayed()
        assertEquals(emptyList<Any>(), keep.app.store.settings.value.launches)
        keep.machines.getValue("mac").startGate = null
        agent("Codex").assertIsEnabled()
        agent("Codex").touch()
        assertEquals(2, started("mac").size)
        assertTrue(!open())
    }

    // Guards: W9, I5
    @Test
    fun cancellingAStartDeletesTheThreadAndRestoresWhatWasRemembered() {
        machines()
        val terminal = openThread()
        openSheet()
        keep.showKeyboard(900)
        keep.showKeyboard(0)
        agent("Codex").touch()
        assertEquals(1, keep.app.store.settings.value.launches.size)
        keep.update("mac", listOf(thread("one", ""","lastActivityAt":5"""), thread("new")), macFacts)
        keep.settle()
        rule.onNode(hasText(text(R.string.sb_cancel))).click()
        assertEquals("without asking", listOf("new"), keep.machines.getValue("mac").deleted)
        assertEquals(emptyList<Any>(), keep.app.store.settings.value.launches)
        keep.update("mac", listOf(thread("one", ""","lastActivityAt":5""")), macFacts)
        keep.settle()
        terminal().assertIsDisplayed()
        assertEquals("the sheet and its keyboard leave the terminal alone", emptyList<Any>(), terminal.resizes)
    }

    // Guards: L8
    @Test
    fun aSearchWithoutAMatchCannotStartAnything() {
        machines()
        keep.launch()
        openSheet()
        project("tool").click()
        search().performTextInput("blo")
        keep.settle()
        agent("Codex").assertIsEnabled()
        search().performTextInput("zzz")
        keep.settle()
        agent("Codex").assertIsNotEnabled()
        search().performTextReplacement("blo")
        keep.settle()
        agent("Codex").touch()
        assertEquals("the only match", "blog", started("mac").single().projectName)
        openSheet()
        project("tool").click()
        search().performTextInput("zzz")
        search().performTextReplacement("")
        keep.settle()
        agent("Codex").touch()
        assertEquals("the selection is back", "tool", started("mac").last().projectName)
    }

    // Guards: W10
    @Test
    fun aMachineThatGoesOfflineIsNotReplacedSilently() {
        machines()
        keep.launch()
        openSheet()
        project("tool").click()
        keep.loseConnection("mac")
        keep.settle()
        rule.onNode(hasText(text(R.string.sheet_machine_offline, "Machine mac"))).assertIsDisplayed()
        agent("Codex").assertIsNotEnabled()
        options().click()
        machine("dev").click()
        agent("Codex").touch()
        assertEquals("dev", started("dev").single().coreId)
    }

    // Guards: L8
    @Test
    fun aThreadStartsWithoutAProject() {
        keep.addMachine("mac", emptyList())
        keep.launch()
        openSheet()
        agent(text(R.string.nt_shell)).touch()
        assertEquals(NewThread("mac", ThreadMode.SCRATCH, "", null, "shell", ""), started("mac").single())
    }

    // Guards: L8, I9
    @Test
    fun theOpenThreadsOfTheProjectAreInReach() {
        machines()
        keep.launch()
        openSheet()
        project("tool").click()
        val thread = hasText("Thread one") and hasClickAction() and inSheet
        if (wide) assertTrue("beside the list", rule.onNode(thread).bounds().left > project("tool").bounds().right)
        else rule.onNode(hasText(text(R.string.nt_thread_count, 2)) and hasClickAction()).click()
        rule.onNode(thread).click()
        assertTrue(!open())
        terminal().assertIsDisplayed()
        assertEquals(emptyList<Any>(), started("mac"))
    }

    // Guards: W10
    @Test
    fun theMatchOfASearchStaysWhenItsMachineGoesOffline() {
        machines()
        keep.launch()
        openSheet()
        project("blog").click()
        search().performTextInput("too")
        keep.settle()
        agent("Codex").assertIsEnabled()
        keep.loseConnection("mac")
        keep.settle()
        agent("Codex").assertIsNotEnabled()
        rule.onNode(hasText(text(R.string.sheet_machine_offline, "Machine mac"))).assertIsDisplayed()
    }

    // Guards: W9
    @Test
    fun aStartCanBeCancelledBeforeTheThreadIsReported() {
        machines()
        openThread()
        openSheet()
        agent("Codex").touch()
        val gate = CompletableDeferred<Unit>().also { keep.machines.getValue("mac").deleteGate = it }
        rule.onNode(hasText(text(R.string.sb_cancel))).click()
        assertEquals(listOf("new"), keep.machines.getValue("mac").deleted)
        keep.update("mac", listOf(thread("one", ""","lastActivityAt":5"""), thread("new")), macFacts)
        keep.settle()
        terminal().assertIsDisplayed()
        expand(true)
        rule.onAllNodes(hasContentDescription("Thread new", substring = true)).assertCountEquals(0)
        gate.completeExceptionally(CoreException.Other("no"))
        keep.settle()
        row("new").assertIsDisplayed()
        assertEquals("the thread still runs, and so do its settings", 1, keep.app.store.settings.value.launches.size)
    }

    @Test
    fun aProjectThatWasAddedIsSelectedOnceItIsReported() {
        machines()
        keep.launch()
        openSheet()
        search().performTextInput("fresh")
        keep.settle()
        rule.onNode(hasText(text(R.string.sb_add_project)) and hasClickAction() and inSheet).click()
        rule.onNode(hasText(text(R.string.sb_use_folder)) and hasClickAction()).click()
        rule.onNode(hasText(text(R.string.flow_project_added_pending))).assertIsDisplayed()
        agent("Codex").assertIsNotEnabled()
        keep.update("mac", listOf(thread("one")), projectFacts(listOf("/work/tool", "/work/blog", "/work/fresh")))
        keep.settle()
        agent("Codex").assertIsEnabled()
        agent("Codex").touch()
        assertEquals("fresh", started("mac").single().projectName)
    }

    // Guards: W9
    @Test
    fun aStartIsNotOfferedAgainAfterTheAppWasAway() {
        machines()
        keep.launch()
        openSheet()
        agent("Codex").touch()
        rule.onNode(hasText(text(R.string.sb_cancel))).assertIsDisplayed()
        keep.reopenAfter(minutes = 5)
        rule.onAllNodes(hasText(text(R.string.sb_cancel))).assertCountEquals(0)
    }

    // Guards: W10
    @Test
    fun theSuggestedAgentIsInViewWhereverTheButtonsWereScrolled() {
        machines()
        keep.machines.getValue("mac").agents = listOf("claude") + List(20) { "extra$it" } + "shell"
        keep.launch()
        for ((project, name) in listOf("tool" to text(R.string.nt_shell), "blog" to "Claude Code")) {
            openSheet()
            project(project).click()
            agent(name).performScrollTo().touch()
        }
        openSheet()
        for ((project, name) in listOf("tool" to text(R.string.nt_shell), "blog" to "Claude Code")) {
            project(project).click()
            keep.settle()
            val button = agent(name)
            assertEquals("$name is not cut off", button.fetchSemanticsNode().size.height.toFloat(), button.bounds().height, 1f)
        }
    }
}
