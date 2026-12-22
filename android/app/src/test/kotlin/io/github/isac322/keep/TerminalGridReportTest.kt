package io.github.isac322.keep

import io.github.isac322.keep.term.TerminalGridReport
import org.junit.Assert.assertEquals
import org.junit.Test

class TerminalGridReportTest {
    // Guards: I5
    @Test
    fun skipsRepeatedGridsButSendsEitherDimensionChanging() {
        val grid = TerminalGridReport()
        val sent = mutableListOf<Pair<Int, Int>>()
        fun report(cols: Int, rows: Int) = grid.sendIfChanged(cols, rows) { c, r -> sent += c to r }

        grid.reset(113, 44) // The attach already sent this size.
        report(113, 44)
        report(113, 45)
        report(113, 45)
        report(112, 45)
        report(113, 44)

        assertEquals(listOf(113 to 45, 112 to 45, 113 to 44), sent)
    }

    @Test
    fun aSessionWithoutAGridClaimCanSendThePreviousDimensions() {
        val grid = TerminalGridReport()
        val sent = mutableListOf<Pair<Int, Int>>()
        fun report() = grid.sendIfChanged(113, 44) { c, r -> sent += c to r }

        report()
        report()
        grid.reset()
        report()

        assertEquals(listOf(113 to 44, 113 to 44), sent)
    }
}
