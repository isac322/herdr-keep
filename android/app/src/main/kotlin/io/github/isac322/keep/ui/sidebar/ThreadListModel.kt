package io.github.isac322.keep.ui.sidebar

import io.github.isac322.keep.data.Attention
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Shelf

internal enum class ThreadMark(val needsYou: Boolean = false) {
    Approval(true), Input(true), Plan(true), Failed(true), Woke(true), Working, Dormant, Done, Idle,
}

private fun Session.elevatedAttention(): Attention = primaryAttention?.takeIf { it.elevatesInActive }
    ?.let { Attention.of(it.kind) } ?: Attention.None

internal fun threadMark(s: Session): ThreadMark {
    if (s.unloaded || s.shelf == Shelf.Snoozed || s.shelf == Shelf.Settled || s.shelf == Shelf.Archived) {
        return ThreadMark.Dormant
    }
    return when (s.elevatedAttention()) {
        Attention.Approval -> ThreadMark.Approval
        Attention.Input -> ThreadMark.Input
        Attention.PlanReady -> ThreadMark.Plan
        Attention.Failed -> ThreadMark.Failed
        Attention.Woke -> ThreadMark.Woke
        Attention.None -> when {
            s.working -> ThreadMark.Working
            s.unread -> ThreadMark.Done
            else -> ThreadMark.Idle
        }
    }
}

internal data class SidebarBuckets<T>(
    val pinned: List<T>, val active: List<T>, val working: List<T>, val snoozed: List<T>, val settled: List<T>,
) {
    val needsFocus get() = pinned.size + active.size
}

internal fun <T> bucketThreads(
    rows: List<T>, pendingDeletes: Set<String>, sortByCreated: Boolean, sessionOf: (T) -> Session,
): SidebarBuckets<T> {
    val pinned = mutableListOf<T>()
    val active = mutableListOf<T>()
    val working = mutableListOf<T>()
    val snoozed = mutableListOf<T>()
    val settled = mutableListOf<T>()
    for (row in rows) {
        val session = sessionOf(row)
        if (session.key in pendingDeletes) continue
        when (session.shelf) {
            Shelf.Pinned -> pinned += row
            Shelf.Active -> if (session.working && session.elevatedAttention() == Attention.None) working += row else active += row
            Shelf.Snoozed -> snoozed += row
            Shelf.Settled -> settled += row
            Shelf.Archived -> Unit
        }
    }
    val byKey = compareBy<T> { sessionOf(it).key }
    pinned.sortWith(compareByDescending<T> { sessionOf(it).pinnedAt }.then(byKey))
    active.sortWith(compareByDescending<T> {
        sessionOf(it).primaryAttention?.takeIf { attention -> attention.elevatesInActive }?.urgencyRank ?: 0
    }.thenByDescending {
        val session = sessionOf(it)
        // lastActivityAt advances on completed turns, not on individual output lines.
        if (sortByCreated) session.createdAt else session.primaryAttention?.sinceMs ?: session.lastActivityAt
    }.then(byKey))
    working.sortWith(compareBy<T> { sessionOf(it).workingSince ?: Long.MAX_VALUE }.then(byKey))
    snoozed.sortWith(compareBy<T> { sessionOf(it).snoozedUntil ?: Long.MAX_VALUE }.then(byKey))
    settled.sortWith(compareByDescending<T> { sessionOf(it).settledAt }.then(byKey))
    return SidebarBuckets(pinned, active, working, snoozed, settled)
}

internal const val RailPopoverMs = 80L
internal const val ListHoldMs = 420L
internal const val RailWidthDp = 56
internal const val SidebarToolbarDp = 48
internal const val WideMinDp = 600
internal const val CompactBarDp = 48

internal fun clampSidebarWidth(width: Float, compactLimit: Float = 360f): Float {
    val maxWidth = compactLimit.coerceIn(0f, 360f)
    return width.coerceIn(minOf(240f, maxWidth), maxWidth)
}

internal fun smoothstep(start: Float, end: Float, value: Float): Float {
    val t = ((value - start) / (end - start)).coerceIn(0f, 1f)
    return t * t * (3f - 2f * t)
}

internal enum class SidebarShelf(val setting: String) { Working("working"), Snoozed("snoozed"), Settled("settled") }

/** Number identical project marks independently of activity order, filters and shelf state. */
internal fun foldedThreadNumbers(rows: List<SidebarRow>): Map<String, Int> {
    val groups = rows.groupBy { row ->
        if (row.session.isScratch || row.project?.isScratch == true) null else row.projectName.lowercase()
    }
    return buildMap {
        for (group in groups.values) {
            if (group.size < 2) continue
            group.sortedWith(compareBy({ it.session.createdAt }, { it.session.key })).forEachIndexed { index, row ->
                put(row.session.key, index + 1)
            }
        }
    }
}

internal fun rankSidebarRows(rows: List<SidebarRow>, query: String): List<SidebarRow> {
    fun score(text: String?, full: Int, prefix: Int, contains: Int): Int = when {
        text == null -> 0
        text.equals(query, ignoreCase = true) -> full
        text.startsWith(query, ignoreCase = true) -> prefix
        text.contains(query, ignoreCase = true) -> contains
        else -> 0
    }
    return rows.mapNotNull { row ->
        val (s, _, project, title, agent) = row
        val rank = maxOf(score(title, 15, 14, 13), score(project, 12, 11, 10), score(s.branch, 9, 8, 7),
            score(agent, 6, 5, 4), score(s.agent, 6, 5, 4), score(s.machineName, 3, 2, 1))
        if (rank > 0) rank to row else null
    }.sortedByDescending { it.first }.map { it.second }
}
