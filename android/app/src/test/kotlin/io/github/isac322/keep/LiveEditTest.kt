package io.github.isac322.keep

import io.github.isac322.keep.term.LiveEdit
import org.junit.Assert.assertEquals
import org.junit.Test

class LiveEditTest {
    // Guards: T1, I4
    @Test
    fun typingAppendsOnlyTheNewCharacter() {
        assertEquals(LiveEdit(0, "?"), LiveEdit.between("/help", "/help?"))
        assertEquals(LiveEdit(0, "/"), LiveEdit.between("", "/"))
    }

    @Test
    fun deletingSendsOneBackspacePerCodePoint() {
        assertEquals(LiveEdit(1, ""), LiveEdit.between("ab", "a"))
        assertEquals(LiveEdit(2, ""), LiveEdit.between("a한글", "a"))
    }

    // Guards: I4
    @Test
    fun hangulCompositionReplacesTheTrailingSyllable() {
        // Gboard composes ㅎ → 하 → 한 in place.
        assertEquals(LiveEdit(0, "ㅎ"), LiveEdit.between("", "ㅎ"))
        assertEquals(LiveEdit(1, "하"), LiveEdit.between("ㅎ", "하"))
        assertEquals(LiveEdit(1, "한"), LiveEdit.between("하", "한"))
        assertEquals(LiveEdit(0, "ㄱ"), LiveEdit.between("한", "한ㄱ"))
    }

    @Test
    fun editInTheMiddleRetypesTheTail() {
        assertEquals(LiveEdit(3, "Xbcd"), LiveEdit.between("abcd", "aXbcd"))
    }

    @Test
    fun surrogatePairsAreNeverSplit() {
        val smile = "\uD83D\uDE00"
        val wink = "\uD83D\uDE09"
        assertEquals(LiveEdit(1, wink), LiveEdit.between(smile, wink))
        assertEquals(LiveEdit(1, ""), LiveEdit.between("a$smile", "a"))
    }
}
