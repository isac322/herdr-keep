package io.github.isac322.keep

import io.github.isac322.keep.ui.sidebar.shelfLimit
import io.github.isac322.keep.ui.sidebar.shelfSpace
import org.junit.Assert.assertEquals
import org.junit.Test

class ShelfSpaceTest {
    private fun limits(space: Int, contents: List<Int>, open: List<Boolean> = contents.map { true }) =
        contents.indices.map { shelfLimit(it, contents, open, space) }

    @Test
    fun theListKeepsItsRowsOrItsFloor() {
        assertEquals("a short list needs no more than its rows", 780, shelfSpace(1000, 100, 120, 168))
        assertEquals("a long list keeps 35%", 550, shelfSpace(1000, 100, 5000, 168))
        assertEquals("and at least the floor", 132, shelfSpace(400, 100, 5000, 168))
        assertEquals("no room at all", 0, shelfSpace(200, 100, 5000, 168))
    }

    @Test
    fun shelvesTakeTheirContentAndShareTheRest() {
        assertEquals("all fit", listOf(300, 60, 120), limits(600, listOf(300, 60, 120)))
        assertEquals("the short one leaves its rest to the long ones", listOf(270, 60, 270), limits(600, listOf(900, 60, 600)))
        assertEquals("no space", listOf(0, 0, 0), limits(0, listOf(900, 60, 600)))
    }

    @Test
    fun aClosedShelfTakesNothingFromTheOpenOnes() {
        val limits = limits(600, listOf(900, 900, 60), listOf(true, false, false))
        assertEquals("the open one has it all", 600, limits[0])
        assertEquals("what a closed one gets once it opens", 300, limits[1])
        assertEquals(60, limits[2])
    }
}
