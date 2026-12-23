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

/** What a row's age counts from: when the thread began to wait for the user, otherwise its last activity. */
internal fun ageStart(s: Session): Long =
    s.primaryAttention?.sinceMs?.takeIf { threadMark(s).needsYou } ?: s.lastActivityAt

/** Desktop's order inside a list: most urgent first, then most recent. Ties keep the workspace order. */
private fun <T> activeOrder(sortByCreated: Boolean, sessionOf: (T) -> Session): Comparator<T> =
    compareByDescending<T> {
        sessionOf(it).primaryAttention?.takeIf { attention -> attention.elevatesInActive }?.urgencyRank ?: 0
    }.then(recentFirst(sortByCreated, sessionOf))

/** lastActivityAt advances on completed turns, not on individual output lines. */
private fun <T> recentFirst(sortByCreated: Boolean, sessionOf: (T) -> Session): Comparator<T> =
    compareByDescending { sessionOf(it).run { if (sortByCreated) createdAt else lastActivityAt } }

internal fun mostUrgentMark(rows: List<SidebarRow>): ThreadMark? =
    rows.maxByOrNull { it.session.primaryAttention?.urgencyRank ?: 0 }?.let { threadMark(it.session) }?.takeIf { it.needsYou }

internal data class SidebarBuckets<T>(
    /** Every row below, in workspace order. */
    val all: List<T>,
    val pinned: List<T>, val active: List<T>, val working: List<T>, val snoozed: List<T>, val settled: List<T>,
) {
    fun filter(keep: (T) -> Boolean) = SidebarBuckets(
        all.filter(keep), pinned.filter(keep), active.filter(keep), working.filter(keep), snoozed.filter(keep), settled.filter(keep),
    )
    val needsFocus get() = pinned.size + active.size
}

internal fun <T> bucketThreads(
    rows: List<T>, pendingDeletes: Set<String>, sortByCreated: Boolean, sessionOf: (T) -> Session,
): SidebarBuckets<T> {
    val all = mutableListOf<T>()
    val pinned = mutableListOf<T>()
    val active = mutableListOf<T>()
    val working = mutableListOf<T>()
    val snoozed = mutableListOf<T>()
    val settled = mutableListOf<T>()
    for (row in rows) {
        val session = sessionOf(row)
        if (session.key in pendingDeletes || session.shelf == Shelf.Archived) continue
        all += row
        when (session.shelf) {
            Shelf.Pinned -> pinned += row
            // As on desktop, a working thread stays here while its helper needs an answer; its row and the shelf show that.
            Shelf.Active -> if (session.working) working += row else active += row
            Shelf.Snoozed -> snoozed += row
            Shelf.Settled -> settled += row
            Shelf.Archived -> Unit
        }
    }
    pinned.sortByDescending { sessionOf(it).pinnedAt }
    active.sortWith(activeOrder(sortByCreated, sessionOf))
    working.sortWith(recentFirst(sortByCreated, sessionOf))
    snoozed.sortBy { sessionOf(it).snoozedUntil ?: 0 }
    settled.sortByDescending { sessionOf(it).settledAt }
    return SidebarBuckets(all, pinned, active, working, snoozed, settled)
}

/** The threads of each project in the by-project view, where desktop has no pinned or working section. */
internal fun <T> threadsByProject(
    buckets: SidebarBuckets<T>, sortByCreated: Boolean, sessionOf: (T) -> Session, projectOf: (T) -> String?,
): Map<String?, List<T>> =
    (buckets.pinned + buckets.active + buckets.working).sortedWith(activeOrder(sortByCreated, sessionOf)).groupBy(projectOf)

internal const val RailPopoverMs = 80L
internal const val ListHoldMs = 420L
internal const val RailWidthDp = 56
internal const val SidebarToolbarDp = 48
internal const val WideMinDp = 600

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

/** As on desktop, a search lists every match by recency, with ties in workspace order. */
internal fun searchThreads(buckets: SidebarBuckets<SidebarRow>, query: String, sortByCreated: Boolean): List<SidebarRow> = buckets.all.filter { row ->
    val (s, _, project, title, agent) = row
    listOf(title, project, s.branch, agent, s.agent, s.machineName).any { it?.contains(query, ignoreCase = true) == true }
}.sortedWith(recentFirst(sortByCreated, SidebarRow::session))
