package io.github.isac322.keep.ui.sidebar

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import io.github.isac322.keep.core.Launch
import io.github.isac322.keep.core.LaunchStart
import io.github.isac322.keep.core.LaunchTargets
import io.github.isac322.keep.core.ListWording
import io.github.isac322.keep.core.Session
import io.github.isac322.keep.core.Shelf
import io.github.isac322.keep.core.ThreadList
import io.github.isac322.keep.core.ThreadMark
import io.github.isac322.keep.core.UnifiedProject
import io.github.isac322.keep.core.markNeedsYou
import io.github.isac322.keep.core.projectGrouping
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.Settings
import java.util.EnumSet

internal data class SidebarRow(
    val session: Session, val project: UnifiedProject?, val projectName: String, val title: String,
    /** Tells apart threads that show the same project mark. */
    val number: Int? = null,
)

internal fun ListWording.projectName(project: UnifiedProject?): String = when {
    project?.isScratch == true -> noProject
    else -> project?.name?.takeIf(String::isNotBlank) ?: this.project
}

private val marksThatNeedYou = ThreadMark.entries.filterTo(EnumSet.noneOf(ThreadMark::class.java), ::markNeedsYou)
internal val ThreadMark.needsYou get() = this in marksThatNeedYou

/** The core's thread list of one [HubState], with a row for each key. */
internal class ThreadListData(state: HubState, grouping: String, wording: ListWording) {
    private val list = ThreadList(state.view, projectGrouping(grouping), wording)
    val projects = list.projects()
    private val projectByKey = projects.associateBy { it.key }
    private val rows = list.rows().zip(state.sessions) { row, session ->
        SidebarRow(session, row.projectKey?.let(projectByKey::get), row.projectName, row.title, row.number)
    }.associateBy { it.session.key }

    /** Projects as the by-project view lists them. */
    val recentProjects = list.recentProjects().mapNotNull(projectByKey::get)
    val archived = rows(list.archived())
    val hasLive = rows.values.any { it.session.shelf != Shelf.ARCHIVED }

    fun row(key: String?): SidebarRow? = rows[key]

    /** The project that a saved filter means now. */
    fun project(key: String?): UnifiedProject? = key?.let { projectByKey[list.resolveProject(it)] }

    fun buckets(pendingDeletes: Set<String>, sortByCreated: Boolean): SidebarBuckets {
        val b = list.buckets(pendingDeletes.toList(), sortByCreated)
        return SidebarBuckets(
            this, rows(b.all), rows(b.pinned), rows(b.active), rows(b.working), rows(b.snoozed), rows(b.settled), rows(b.byProject),
            rows(b.waiting), rows(b.recent),
            b.focusCount,
        )
    }

    /** Where a new thread can start; see the core's `launch_targets`. */
    fun launchTargets(launches: List<Launch>, recent: List<String>): LaunchTargets = list.launchTargets(launches, recent)

    fun launchStart(launches: List<Launch>, open: String?): LaunchStart = list.launchStart(launches, open)

    fun searchProjects(query: String): List<String> = list.searchProjects(query)

    fun search(query: String, sortByCreated: Boolean): List<SidebarRow> = rows(list.search(query, sortByCreated))

    fun urgentMark(rows: List<SidebarRow>): ThreadMark? = list.urgentMark(rows.map { it.session.key })

    private fun rows(keys: List<String>) = keys.mapNotNull(rows::get)
}

internal class SidebarBuckets(
    private val data: ThreadListData,
    /** Every row below, in workspace order. */
    private val all: List<SidebarRow>,
    val pinned: List<SidebarRow>, val active: List<SidebarRow>, val working: List<SidebarRow>,
    val snoozed: List<SidebarRow>, val settled: List<SidebarRow>,
    /** Pinned, active and working rows in the order of the by-project view. */
    val byProject: List<SidebarRow>,
    /** The threads that need the user, in the order they are offered. */
    val waiting: List<SidebarRow>,
    /** A few others to go on with. */
    val recent: List<SidebarRow>,
    val focusCount: Int,
) {
    /** The rows of one project; the counts stay those of the whole list. */
    fun of(project: UnifiedProject): SidebarBuckets {
        fun List<SidebarRow>.own() = filter { it.project?.key == project.key }
        return SidebarBuckets(
            data, all.own(), pinned.own(), active.own(), working.own(), snoozed.own(), settled.own(), byProject.own(),
            waiting.own(), recent.own(),
            focusCount,
        )
    }

    fun search(query: String, sortByCreated: Boolean): List<SidebarRow> {
        val shown = all.mapTo(hashSetOf()) { it.session.key }
        return data.search(query, sortByCreated).filter { it.session.key in shown }
    }

    /** What the closed Working shelf shows about its rows. */
    val asking: ThreadMark? by lazy(LazyThreadSafetyMode.NONE) { data.urgentMark(working) }

    val mostUrgent: ThreadMark? by lazy(LazyThreadSafetyMode.NONE) { data.urgentMark(waiting) }
}

@Composable
internal fun rememberThreadListData(state: HubState, settings: Settings): ThreadListData {
    val wording = rememberListWording()
    val grouping = settings.sidebarProjectGroupingMode
    return remember(state.view, grouping, wording) { ThreadListData(state, grouping, wording) }
}
