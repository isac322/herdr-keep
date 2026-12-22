package io.github.isac322.keep.term

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TerminalPreviewCacheTest {
    private data class Owner(val id: Int)

    // Guards: I6
    @Test
    fun aPreviewBelongsToOneConnectionGenerationAndTerminal() {
        val cache = TerminalPreviewCache<String>()
        val conn = Owner(1)
        val generation = Owner(2)
        cache.put(conn, generation, "pane", "frame")

        assertEquals("frame", cache.get(conn, generation, "pane")?.frame)
        assertNull(cache.get(Owner(1), generation, "pane"))
        assertNull(cache.get(conn, Owner(2), "pane"))
        assertNull(cache.get(conn, generation, "other"))
        cache.remove(conn, generation, "pane")
        assertNull(cache.get(conn, generation, "pane"))
    }

    @Test
    fun revisitsDoNotExtendAFreshFramesLifetime() {
        var clock = 0L
        val cache = TerminalPreviewCache<String>(lifetimeNanos = 10L, now = { clock })
        val conn = Any()
        val generation = Any()
        cache.put(conn, generation, "pane", "frame")
        clock = 9
        assertEquals("frame", cache.get(conn, generation, "pane")?.frame)
        clock = 10
        assertNull(cache.get(conn, generation, "pane"))
    }

    @Test
    fun refreshingAPaneKeepsOnlyItsLatestFrameWhenTheCacheFills() {
        val cache = TerminalPreviewCache<String>(capacity = 2)
        val conn = Any()
        val generation = Any()
        cache.put(conn, generation, "a", "first")
        cache.put(conn, generation, "b", "other")
        cache.put(conn, generation, "a", "latest")
        cache.put(conn, generation, "c", "new")

        assertNull(cache.get(conn, generation, "b"))
        assertEquals("latest", cache.get(conn, generation, "a")?.frame)
        assertEquals("new", cache.get(conn, generation, "c")?.frame)
    }
}
