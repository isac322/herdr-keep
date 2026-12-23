package io.github.isac322.keep

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.performSemanticsAction
import io.github.isac322.keep.data.bool
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.long
import io.github.isac322.keep.ui.ThreadAction
import io.github.isac322.keep.ui.sidebar.formatRelative
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The screen without an open thread, and the way from one waiting thread to the next. */
class FocusHomeTest(qualifiers: String) : KeepAppTest(qualifiers) {
    private fun attention(kind: String, rank: Int) = """,
        "primaryAttention":{"kind":"$kind","urgencyRank":$rank,"elevatesInActive":true,"sinceMs":1}"""
    private val input = attention("awaiting_input", 5)
    private val plan = attention("plan_ready", 2)
    private val settled = ""","shelf":"settled","settledAt":1"""

    private fun homeRow(id: String) = rule.onNode(hasText("Thread $id") and hasClickAction())
    private fun assertHeading(waiting: Int) = rule.onNode(hasText(
        if (waiting == 0) text(R.string.home_nothing)
        else keep.app.resources.getQuantityString(R.plurals.home_need_you, waiting, waiting),
    )).assertIsDisplayed()
    private fun assertOpen(id: String) = assertTerminal("$id-term")
    private fun assertTerminal(address: String) = rule.onNode(
        hasContentDescription(text(R.string.ss_terminal_address, address)), useUnmergedTree = true,
    ).assertIsDisplayed()
    private fun choose(label: String) = rule.onNode(hasText(label) and hasClickAction()).click()
    /** Opens a thread on a shelf, which only the expanded list shows. */
    private fun openFromShelf(id: String) {
        keep.app.store.updateSettings { it.copy(collapsedShelves = emptySet()) }
        keep.launch()
        expand(true)
        row(id).click()
        expand(false)
    }
    /** The last request that moved a thread to another shelf. */
    private fun lastMove() = keep.machines.getValue("a").keepCalls.last { it.first in setOf("session.settle", "session.snooze", "session.wake", "session.pin") }
        .let { (method, params) -> method to json.parseToJsonElement(params) }
    private fun settleOpenThread() =
        rule.onNode(hasContentDescription(text(ThreadAction.Settle.label)) and hasClickAction()).click()

    // Guards: W7, S1
    @Test
    fun waitingThreadsAreListedByUrgencyAndOneTapOpensOne() {
        keep.addMachine("a", listOf(
            thread("idle"), thread("plan", plan), thread("input", input),
            thread("pinned", """$plan,"shelf":"pinned","pinnedAt":1"""),
            thread("helper", """$asking,"isWorkingEffective":true,"workingSince":1"""),
        ))
        keep.launch()
        assertHeading(4)
        val order = listOf("pinned", "helper", "input", "plan", "idle").map { homeRow(it).bounds().top }
        assertEquals(order.sorted(), order)
        val row = homeRow("input").fetchSemanticsNode().config
        val texts = row[SemanticsProperties.Text].map { it.text }
        assertTrue("the reason and the age: $texts", texts.containsAll(listOf(text(R.string.j_input), formatRelative(keep.app, 1))))
        assertFalse("only the row in the list has a description", SemanticsProperties.ContentDescription in row)
        homeRow("input").click()
        assertOpen("input")
    }

    // Guards: W7
    @Test
    fun withNothingWaitingItSaysSoAndCountsTheRest() {
        keep.addMachine("a", listOf(
            thread("idle"), thread("working", ""","isWorkingEffective":true,"workingSince":1"""),
            thread("snoozed", ""","shelf":"snoozed","snoozedUntil":4102444800000"""),
        ))
        keep.launch()
        assertHeading(0)
        rule.onNode(hasText("${text(R.string.home_working, 1)} · ${text(R.string.home_snoozed, 1)}")).assertIsDisplayed()
        homeRow("idle").assertIsDisplayed()
    }

    // Guards: W6
    @Test
    fun settlingTheOpenThreadLeadsToTheNextOneAndThenHome() {
        keep.addMachine("a", listOf(thread("one", asking), thread("two", input), thread("three", plan)))
        openThread()
        settleOpenThread()
        assertOpen("two")
        keep.update("a", listOf(thread("one", settled), thread("two", input), thread("three", settled)))
        keep.settle()
        settleOpenThread()
        keep.update("a", listOf(thread("one", settled), thread("two", settled), thread("three", settled)))
        keep.settle()
        assertHeading(0)
    }

    // Guards: W6
    @Test
    fun undoReturnsToTheSettledThread() {
        keep.addMachine("a", listOf(thread("one", asking), thread("two", input)))
        openThread()
        settleOpenThread()
        assertOpen("two")
        rule.onNode(hasText(text(R.string.sb_undo)) and hasClickAction()).click()
        assertOpen("one")
    }

    // Guards: W6
    @Test
    fun aFailedSettleStaysOnTheThread() {
        keep.addMachine("a", listOf(thread("one", asking), thread("two", input)))
        openThread()
        // The connection drops under the action, before the app hears of it.
        val conn = checkNotNull(keep.app.hub.conn("a"))
        conn.javaClass.getDeclaredField("machine").apply { isAccessible = true }.set(conn, null)
        settleOpenThread()
        rule.onNode(hasText(text(R.string.sb_action_error, text(ThreadAction.Settle.label), "Machine a is offline"))).assertIsDisplayed()
        assertOpen("one")
    }

    // Guards: W6
    @Test
    fun undoPutsASnoozedThreadBackWithItsDeadline() {
        val deadline = 4102444800000
        keep.addMachine("a", listOf(thread("one", ""","shelf":"snoozed","snoozedUntil":$deadline""")))
        openFromShelf("one")
        settleOpenThread()
        assertEquals("session.settle", lastMove().first)
        choose(text(R.string.sb_undo))
        val (method, params) = lastMove()
        assertEquals("session.snooze" to deadline, method to params["until_ms"].long())
    }

    // Guards: W6
    @Test
    fun undoPutsASettledThreadBackAsSettled() {
        keep.addMachine("a", listOf(thread("one", settled)))
        openFromShelf("one")
        rule.onNode(hasContentDescription(text(R.string.ss_thread_actions))).click()
        choose(text(ThreadAction.Snooze.label))
        choose(text(R.string.sb_snooze_hour))
        assertEquals("session.snooze", lastMove().first)
        choose(text(R.string.sb_undo))
        val (method, params) = lastMove()
        assertEquals("session.settle" to true, method to params["settled"].bool())
    }

    // Guards: W6
    @Test
    fun anotherActionMeanwhileDoesNotCancelTheAdvance() {
        keep.addMachine("a", listOf(thread("one", asking), thread("two", input), thread("three", plan)))
        openThread()
        val gate = CompletableDeferred<Unit>().also { keep.machines.getValue("a").keepGate = it }
        settleOpenThread()
        expand(true)
        row("three").performSemanticsAction(SemanticsActions.OnLongClick)
        keep.settle()
        choose(text(ThreadAction.Pin.label))
        expand(false)
        assertOpen("one")
        gate.complete(Unit)
        keep.settle()
        assertOpen("two")
    }

    // Guards: W6, W7
    @Test
    fun aHelpersRequestOpensTheHelpersTab() {
        val helper = ""","isWorkingEffective":true,"workingSince":1,
            "primaryAttention":{"kind":"pending_approval","urgencyRank":6,"elevatesInActive":true,"source":"child"},
            "children":{"items":[{"address":"busy","status":"working"},{"address":"asks","status":"pending_approval"}]}"""
        keep.addMachine("a", listOf(thread("one", input), thread("two", helper)))
        keep.launch()
        homeRow("two").click()
        assertTerminal("asks")
        if (!wide) expand(true)
        row("one").click()
        assertOpen("one")
        settleOpenThread()
        assertTerminal("asks")
    }

    // Guards: W7, I6
    @Test
    fun withoutALiveMachineItDoesNotSayThatNothingWaits() {
        keep.addMachine("a", listOf(thread("one")))
        keep.addMachine("b", listOf(thread("two")))
        keep.launch()
        keep.loseConnection("b")
        keep.settle()
        assertHeading(0)
        rule.onNode(hasText(text(R.string.home_unreachable, "Machine b"))).assertIsDisplayed()
        keep.loseConnection("a")
        keep.settle()
        rule.onNode(hasText(text(R.string.home_nothing))).assertDoesNotExist()
        rule.onNode(hasText(text(R.string.sb_no_machine))).assertIsDisplayed()
        homeRow("one").assertIsDisplayed()
    }

    // Guards: W6, W7
    @Test
    fun ofTwoAskingHelpersTheOneTheDaemonNamesOpens() {
        keep.addMachine("a", listOf(thread("one", ""","isWorkingEffective":true,"workingSince":1,
            "primaryAttention":{"kind":"pending_approval","urgencyRank":6,"elevatesInActive":true,"source":"child","childAddress":"second"},
            "children":{"items":[{"address":"first","status":"pending_approval"},{"address":"second","status":"pending_approval"}]}""")))
        keep.launch()
        homeRow("one").click()
        assertTerminal("second")
    }

    // Guards: W6
    @Test
    fun aFailedUndoStaysOnTheNextThread() {
        keep.addMachine("a", listOf(thread("one", asking), thread("two", input)))
        openThread()
        settleOpenThread()
        assertOpen("two")
        val conn = checkNotNull(keep.app.hub.conn("a"))
        conn.javaClass.getDeclaredField("machine").apply { isAccessible = true }.set(conn, null)
        choose(text(R.string.sb_undo))
        rule.onNode(hasText(text(R.string.sb_action_error, text(ThreadAction.Unsettle.label), "Machine a is offline"))).assertIsDisplayed()
        assertOpen("two")
    }

    // Guards: W6, W7
    @Test
    fun aHandledThreadDoesNotComeBackBeforeTheDaemonReportsIt() {
        keep.addMachine("a", listOf(thread("one", asking), thread("two", input)))
        openThread()
        settleOpenThread()
        assertOpen("two")
        settleOpenThread()
        assertHeading(0)
        // The daemon's next word on a thread counts again, whatever it is.
        keep.update("a", listOf(thread("one", input), thread("two", settled)))
        keep.settle()
        assertHeading(1)
        homeRow("one").assertIsDisplayed()
    }
}
