package io.github.isac322.keep.term

import java.lang.ref.WeakReference

internal const val TERMINAL_PREVIEW_LIFETIME_NS = 15_000_000_000L

/** A paint-only handoff. Never use this as a source of terminal interaction state. */
internal class TerminalPreviewCache<T>(
    private val capacity: Int = 4,
    private val lifetimeNanos: Long = TERMINAL_PREVIEW_LIFETIME_NS,
    private val now: () -> Long = System::nanoTime,
) {
    data class Preview<T>(val frame: T, val expiresAt: Long)

    private class Entry<T>(owner: Any, generation: Any, val address: String, val preview: Preview<T>) {
        val owner = WeakReference(owner)
        val generation = WeakReference(generation)

        fun matches(owner: Any, generation: Any, address: String): Boolean =
            this.owner.get() === owner && this.generation.get() === generation && this.address == address
    }

    private val entries = ArrayList<Entry<T>>(capacity)

    fun get(owner: Any, generation: Any, address: String): Preview<T>? {
        prune(now())
        return entries.firstOrNull { it.matches(owner, generation, address) }?.preview
    }

    fun put(owner: Any, generation: Any, address: String, frame: T) {
        val time = now()
        prune(time)
        entries.removeAll { it.matches(owner, generation, address) }
        if (entries.size == capacity) entries.removeAt(0)
        entries.add(Entry(owner, generation, address, Preview(frame, time + lifetimeNanos)))
    }

    fun remove(owner: Any, generation: Any, address: String) {
        entries.removeAll { it.matches(owner, generation, address) }
    }

    fun expire(): Long? {
        val time = now()
        prune(time)
        return entries.firstOrNull()?.preview?.expiresAt?.minus(time)
    }

    private fun prune(time: Long) {
        entries.removeAll { time - it.preview.expiresAt >= 0 || it.owner.get() == null || it.generation.get() == null }
    }
}
