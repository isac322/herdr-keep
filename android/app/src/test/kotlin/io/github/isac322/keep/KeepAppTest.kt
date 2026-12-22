package io.github.isac322.keep

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextInput
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** Drives the real app, unfolded and folded. */
@RunWith(ParameterizedRobolectricTestRunner::class)
@Config(application = KeepApp::class, shadows = [ShadowCore::class])
abstract class KeepAppTest(private val qualifiers: String) {
    @get:Rule val rule = createEmptyComposeRule()
    protected lateinit var keep: KeepAppHarness
    protected val wide get() = qualifiers == WIDE

    protected fun thread(id: String, extra: String = "") =
        """{"id":"$id","title":"Thread $id","titleSource":"manual","liveAgent":"claude"$extra}"""

    protected val asking = """,
        "primaryAttention":{"kind":"pending_approval","urgencyRank":6,"elevatesInActive":true}"""

    @Before
    fun setUp() {
        RuntimeEnvironment.setQualifiers(qualifiers)
        keep = KeepAppHarness(rule)
    }

    protected fun text(id: Int, vararg args: Any) = keep.app.getString(id, *args)
    protected fun row(id: String) = rule.onNode(hasContentDescription("Thread $id", substring = true))
    /** Unmerged: a list that covers the whole session hides it from accessibility. */
    protected fun terminal() = rule.onNode(hasContentDescription(text(R.string.ss_terminal_address, "one-term")), useUnmergedTree = true)
    protected fun shelf(label: String) = rule.onNode(SemanticsMatcher("header of the $label shelf") {
        it.config.getOrNull(SemanticsProperties.ContentDescription)?.single()?.startsWith("$label · ") == true
    })
    protected fun listOpen() = keep.app.store.settings.value.sidebarExpanded
    protected fun SemanticsNodeInteraction.bounds() = fetchSemanticsNode().boundsInRoot
    protected fun SemanticsNodeInteraction.click() {
        performSemanticsAction(SemanticsActions.OnClick)
        keep.settle()
    }
    protected fun expand(open: Boolean) {
        keep.app.store.updateSettings { it.copy(sidebarExpanded = open) }
        keep.settle()
    }

    /** Opens the first thread and waits until its terminal takes input. */
    protected fun openThread(): FakeTerminal {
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

    protected fun assertLive(terminal: FakeTerminal, after: String) {
        assertFalse("detached after $after", terminal.detached)
        terminal.sent.clear()
        rule.onNode(hasContentDescription(text(R.string.ss_message))).performTextInput("x")
        rule.waitForIdle()
        assertEquals("input after $after", listOf("x"), terminal.sent)
    }

    companion object {
        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{0}")
        fun widths() = listOf(arrayOf<Any>(WIDE), arrayOf<Any>(COVER))
    }
}
