package io.github.isac322.keep.ui.sidebar

import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.ProjectCatalog
import io.github.isac322.keep.data.PullRequest
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.data.UnifiedProject
import io.github.isac322.keep.data.buildProjectCatalog
import io.github.isac322.keep.data.str
import kotlin.math.min

internal enum class SidebarShelf(val id: String, val defaultCollapsed: Boolean) {
    Attention("attn", false), Working("working", false), Snoozed("snoozed", true), Settled("settled", true),
}

internal enum class RowMode { Card, Compact, Folder, Snoozed, Settled, Archived }
internal enum class RowStatus { Approval, Input, Failed, Plan, ChildInput, ChildFailed, Working, ChildWorking, Woke, Settle, Done, Sleeping, Time }

internal data class SettledPage(val limit: Int = 10, val expanded: Boolean = false) {
    fun next(total: Int): SettledPage = when {
        expanded || total <= limit -> this
        total <= limit + 5 -> copy(expanded = true)
        else -> copy(limit = limit + 5)
    }
}

internal data class SidebarRow(
    val session: Session,
    val project: UnifiedProject?,
    val projectName: String,
    val title: String,
    val untitled: Boolean,
    val promotedBranch: Boolean,
    val agentName: String,
    val mode: RowMode,
    val showHost: Boolean,
    val subline: Boolean,
    val status: RowStatus,
    val pr: PullRequest?,
    val otherPrCount: Int,
    val branchPrUnowned: Boolean,
    val diff: PullRequest?,
)

internal sealed interface SidebarItem {
    val key: String

    data class Thread(val row: SidebarRow) : SidebarItem { override val key get() = "thread:${row.session.key}" }
    data class ShelfHeader(val shelf: SidebarShelf, val count: Int, val collapsed: Boolean, val time: Long? = null) : SidebarItem {
        override val key get() = "shelf:${shelf.id}"
    }
    data class ProjectHeader(val project: UnifiedProject, val collapsed: Boolean) : SidebarItem {
        override val key get() = "group:${project.key}"
    }
    data class ProjectEmpty(val projectKey: String, val attention: Int) : SidebarItem {
        override val key get() = "group-empty:$projectKey"
    }
    data class ProjectResult(val project: UnifiedProject) : SidebarItem { override val key get() = "project:${project.key}" }
    data object ProjectResults : SidebarItem { override val key = "project-results" }
    data class Results(val count: Int) : SidebarItem { override val key = "results" }
    data class NoResults(val query: String) : SidebarItem { override val key = "no-results" }
    data class NoMatchingThreads(val project: UnifiedProject?) : SidebarItem { override val key = "no-matching" }
    data object EmptyInbox : SidebarItem { override val key = "empty-inbox" }
    data class MoreSettled(val total: Int, val reportedRemaining: Int) : SidebarItem { override val key = "more-settled" }
    data object LessSettled : SidebarItem { override val key = "less-settled" }
}

internal data class DockShelf(val header: SidebarItem.ShelfHeader, val body: List<SidebarItem>)

internal data class SidebarModel(
    val top: List<SidebarItem>,
    val dock: List<DockShelf>,
    val projects: List<UnifiedProject>,
    val filter: String?,
    val searchMode: Boolean,
    val firstSearchResult: Session?,
    /** Only rows actually shown, in reading order. Identical for one list and the split dock. */
    val order: List<String>,
)

internal data class SidebarWording(
    val noProject: String = "",
    val project: String = "",
    val shell: String = "",
    val untitled: String = "",
    val newShell: String = "",
    val newAgentSession: (String) -> String = { "" },
)

internal data class SidebarAgent(
    val name: String,
    val icon: String? = null,
    val tint: Boolean = false,
    val color: Long? = null,
    val transcriptFirst: Boolean = false,
    val prefixes: List<String> = emptyList(),
    val genericTokens: List<String> = emptyList(),
    val marks: List<String> = emptyList(),
    val spinnerClasses: List<String> = emptyList(),
    val configurableSpinner: Boolean = false,
)

private val userHostTitle = Regex("[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+(?::.*)?")
private val pathTitle = Regex("(?:~|/)[^\\s]*")
private val worktreeTitle = Regex("(?:keep|t3)-(?:\\d{8,}-[0-9a-f]{4,}(?:-[0-9a-f]{4,})?|[a-z0-9]{6,})", RegexOption.IGNORE_CASE)
private val tabPlaceholder = Regex("(?:\\d+|(?:tab|thread)\\s+\\d+|new thread|keep-dormant)", RegexOption.IGNORE_CASE)
private val genericBranch = Regex("(?:main|master|develop|trunk|head|(?:keep|t3)[/-]\\d{8,}(?:-[0-9a-f]{4,}){0,2})", RegexOption.IGNORE_CASE)
private val newlines = Regex("[\\r\\n\\t]+")
private val spinnerToken = Regex("[^\\p{L}\\p{N}]{1,2}\\s+")
private const val statusMarks = "✳✶✻✽✦✧✓✔✕✖✗✘⚙●○◉◎◈◆◇⏳🔄◐◓◑◒•·▸▹*~⏸…❏"
private val spinnerClasses = mapOf("braille" to "\\u2800-\\u28ff", "pua" to "\\uE000-\\uF8FF\\x{F0000}-\\x{FFFFD}", "status" to statusMarks)

internal class SidebarAgents(private val agents: Map<String, SidebarAgent> = emptyMap()) {
    private val tokens = agents.values.flatMap { it.genericTokens }.mapTo(hashSetOf()) { it.lowercase() }.apply {
        addAll(listOf("terminal", "zsh", "bash", "sh", "fish", "tmux", "login"))
    }
    private val prefixes = agents.values.flatMap { it.prefixes }.distinct().sortedByDescending(String::length)
        .takeIf { it.isNotEmpty() }?.joinToString("|", prefix = "^(?:", postfix = ")\\s*[>:|·-]\\s*") { Regex.escape(it) }
        ?.let { Regex(it, RegexOption.IGNORE_CASE) }
    private val marksByAgent = agents.mapValues { (_, spec) -> spec.marks.map { it to spec.configurableSpinner } }
    private val allMarks = marksByAgent.values.flatten()
    private val spins = agents.mapValues { (_, agent) -> spinPattern(agent.spinnerClasses) }
    private val genericSpin = spinPattern(emptyList())

    fun get(id: String?): SidebarAgent? = id?.let(agents::get)

    private fun spinPattern(classes: List<String>): Regex {
        val chars = if (classes.isEmpty()) spinnerClasses.values.joinToString("") else classes.joinToString("") { spinnerClasses[it].orEmpty() }
        return Regex("^(?:⚙\\uFE0F|[\\s$chars])+")
    }

    private fun stripMarks(s: String, id: String?): String {
        val marks = id?.let(marksByAgent::get) ?: allMarks
        for ((mark, configurable) in marks) {
            if (!s.startsWith(mark)) continue
            val rest = s.substring(mark.length)
            if (rest.isEmpty()) return ""
            if (!rest.first().isWhitespace() && rest.first() !in ">:|·-") continue
            val trimmed = rest.trimStart().let {
                if (it.firstOrNull()?.let { ch -> ch in ">:|·-" } == true) it.drop(1).trimStart() else it
            }
            return if (configurable) spinnerToken.find(trimmed)?.takeIf { it.range.first == 0 }
                ?.let { trimmed.substring(it.range.last + 1) } ?: trimmed else trimmed
        }
        return s
    }

    fun cleanTitle(raw: String?, session: Session): String? {
        var title = raw?.replace(newlines, " ")?.trim()?.takeIf(String::isNotEmpty) ?: return null
        val spin = session.agent?.let(spins::get) ?: genericSpin
        for (attempt in 0 until 4) {
            var next = spin.replaceFirst(title, "").trim()
            next = spin.replaceFirst(stripMarks(next, session.agent), "").trim()
            next = prefixes?.replaceFirst(next, "")?.trim() ?: next
            if (next == title) break
            title = next
        }
        if (title.isEmpty() || title.lowercase() in tokens || tabPlaceholder.matches(title) || userHostTitle.matches(title) ||
            worktreeTitle.matches(title) || pathTitle.matches(title) ||
            title == pathLeaf(session.cwd) || title == pathLeaf(session.spaceFolder) || title == session.spaceName
        ) return null
        val count = title.codePointCount(0, title.length)
        return if (count > 84) title.substring(0, title.offsetByCodePoints(0, 83)) + "…" else title
    }
}

private fun pathLeaf(path: String?): String? = path?.trimEnd('/', '\\')?.substringAfterLast('/')?.substringAfterLast('\\')
private val elevatedKinds = setOf("pending_approval", "awaiting_input", "failed", "woke", "plan_ready")
private val liveShelves = setOf(Shelf.Active, Shelf.Pinned)
private val defaultAgents = SidebarAgents()
private val defaultWording = SidebarWording()
private val prSettleReasons = setOf("pr_merged", "pr_closed")

internal fun elevatedAttention(s: Session): String? {
    if (s.shelf !in liveShelves) return null
    val wire = s.primaryAttention
    return if (wire != null) wire.kind.takeIf { wire.elevatesInActive && it in elevatedKinds }
    else s.activity.takeIf { it in elevatedKinds }
}

internal fun activeUrgency(s: Session): Int = s.primaryAttention?.takeIf { it.elevatesInActive }?.urgencyRank ?: 0

internal fun SidebarWording.projectName(project: UnifiedProject?): String = when {
    project?.isScratch == true -> noProject
    else -> project?.name?.takeIf(String::isNotBlank) ?: this.project
}

private fun PullRequest.rank(): Int = when {
    number == null -> 2
    state == "OPEN" -> if (draft) 1 else 0
    state == "MERGED" -> 3
    else -> 4
}

internal fun sidebarRow(
    s: Session,
    project: UnifiedProject?,
    requestedMode: RowMode,
    settings: Settings,
    agents: SidebarAgents,
    wording: SidebarWording,
    inAttention: Boolean = false,
): SidebarRow {
    val spec = agents.get(s.agent)
    val agentName = spec?.name ?: s.agent?.takeIf { it != "shell" } ?: wording.shell
    val manual = s.titleSource == "manual"
    val tabName = s.tabName?.trim()?.takeUnless {
        it.isEmpty() || it == s.spaceName || tabPlaceholder.matches(it) || worktreeTitle.matches(it)
    }
    val storedTitle = s.raw["title"].str()
    val resolved = if (manual) storedTitle?.takeIf(String::isNotBlank) ?: tabName else {
        val transcript = agents.cleanTitle(s.transcriptTitle, s)
        val osc = agents.cleanTitle(s.terminalTitle, s)
        val meta = storedTitle ?: s.title.takeUnless { it == "Untitled" || it == s.snapshotTitle }
        (if (spec?.transcriptFirst == true) transcript ?: osc else osc ?: transcript) ?: tabName
            ?: agents.cleanTitle(meta, s) ?: agents.cleanTitle(s.snapshotTitle.takeIf { s.unloaded }, s)
    }
    val promoted = if (resolved == null && !manual) s.branch?.trim()?.takeUnless { it.isEmpty() || genericBranch.matches(it) } else null
    val title = resolved ?: promoted ?: when {
        manual -> wording.untitled
        s.agent == null || s.agent == "shell" -> wording.newShell
        else -> wording.newAgentSession(agentName)
    }
    val mode = if (requestedMode == RowMode.Card && settings.uxCompactRows) when {
        s.shelf == Shelf.Snoozed -> RowMode.Snoozed
        s.shelf == Shelf.Settled -> RowMode.Settled
        s.working -> RowMode.Compact
        else -> requestedMode
    } else requestedMode
    val owned = s.trackedPrs.orEmpty()
    val settledByPr = mode == RowMode.Settled && s.settledReason?.let(prSettleReasons::contains) == true
    val leadPr = if (settledByPr) {
        owned.minWithOrNull(compareByDescending<PullRequest> { it.causedSettleAt ?: 0 }.thenBy { it.rank() })
    } else owned.minByOrNull { it.rank() }
    val pr = when (mode) {
        RowMode.Settled -> leadPr.takeIf { settledByPr }
        RowMode.Card, RowMode.Folder -> leadPr ?: s.branchPr
        else -> null
    }
    val subline = when (mode) {
        RowMode.Card -> s.branch != null || (s.isScratch && s.machineName.isNotBlank()) || pr != null ||
            s.terminalCount > 1 || s.childrenTotal > 0 || s.handoffTarget != null
        RowMode.Folder -> s.childrenTotal > 0 || settings.boringSidebarMultilineRows && (s.branch != null || pr != null || s.unloaded)
        else -> s.childrenTotal > 0
    }
    val ownBlocked = s.ownActivity == "pending_approval" || s.ownActivity == "awaiting_input"
    val ownWorking = s.ownActivity == "working" || s.working && s.ownActivity == "idle" &&
        s.awaitingChildrenSince == null && s.childrenWorking == 0
    val ownStatus = when (s.ownActivity) {
        "pending_approval" -> RowStatus.Approval
        "awaiting_input" -> RowStatus.Input
        "failed" -> RowStatus.Failed
        "plan_ready" -> RowStatus.Plan
        else -> null
    }
    val status = when {
        mode == RowMode.Archived -> RowStatus.Time
        mode == RowMode.Card && ownStatus != null -> ownStatus
        !ownBlocked && s.childrenAttention > 0 -> RowStatus.ChildInput
        s.ownActivity != "failed" && (s.childrenFailed > 0 || s.recentChildFailure) -> RowStatus.ChildFailed
        ownWorking -> RowStatus.Working
        s.childrenWorking > 0 -> RowStatus.ChildWorking
        mode != RowMode.Card -> RowStatus.Time
        elevatedAttention(s) == "woke" -> RowStatus.Woke
        inAttention && s.unread && elevatedAttention(s) == null -> RowStatus.Settle
        s.ownActivity == "completed" || s.unread -> RowStatus.Done
        s.unloaded -> RowStatus.Sleeping
        else -> RowStatus.Time
    }
    return SidebarRow(
        s, project, if (s.isScratch) wording.noProject else project?.name?.takeIf(String::isNotBlank)
            ?: s.spaceName?.takeIf(String::isNotBlank) ?: wording.project,
        title, resolved == null, promoted != null, agentName, mode,
        showHost = when (mode) {
            RowMode.Folder -> (project?.hostCount ?: 0) > 1
            RowMode.Snoozed, RowMode.Settled -> false
            else -> true
        },
        subline, status, pr, if (leadPr != null && pr === leadPr) owned.size - 1 else 0,
        branchPrUnowned = leadPr == null && s.trackedPrs != null,
        diff = owned.singleOrNull()?.takeIf { it.number != null && (it.additions > 0 || it.deletions > 0) },
    )
}

internal fun Settings.shelfCollapsed(shelf: SidebarShelf): Boolean = collapsedShelves[shelf.id] ?: shelf.defaultCollapsed

internal fun buildSidebarModel(
    state: HubState,
    settings: Settings,
    query: String = "",
    settledPage: SettledPage = SettledPage(),
    catalog: ProjectCatalog = buildProjectCatalog(state, settings.sidebarProjectGroupingMode),
    agents: SidebarAgents = defaultAgents,
    wording: SidebarWording = defaultWording,
): SidebarModel {
    val q = query.trim()
    val projects = catalog.projects
    val byKey = projects.associateBy { it.key }
    val filter = settings.projectFilter?.let { catalog.aliases[it] ?: it }
    val visible = state.sessions.filter { s -> s.shelf != Shelf.Archived && (filter == null || catalog.projectKeyBySession[s.key] == filter) }
    val time = compareByDescending<Session> { if (settings.sidebarThreadSortOrder == "created_at") it.createdAt else it.lastActivityAt }
    val urgency = compareByDescending<Session>(::activeUrgency).then(time)
    fun projectOf(s: Session): UnifiedProject? = catalog.projectKeyBySession[s.key]?.let(byKey::get)
    fun row(s: Session, mode: RowMode, attention: Boolean = false) =
        SidebarItem.Thread(sidebarRow(s, projectOf(s), mode, settings, agents, wording, attention))
    fun matches(value: String?) = value?.contains(q, ignoreCase = true) == true

    val top = mutableListOf<SidebarItem>()
    val dock = mutableListOf<DockShelf>()
    var firstResult: Session? = null
    if (q.isNotEmpty()) {
        val matchingProjects = projects.asSequence().filterNot { it.isScratch }.filter { project ->
            matches(project.name) || matches(project.remoteSlug) || project.bindings.any { matches(it.machineName) }
        }.take(6).toList()
        if (matchingProjects.isNotEmpty()) {
            top += SidebarItem.ProjectResults
            matchingProjects.mapTo(top) { SidebarItem.ProjectResult(it) }
        }
        val hits = visible.sortedWith(time).asSequence().map { row(it, RowMode.Card) }.filter { hit ->
            val r = hit.row
            matches(r.title) || matches(r.projectName) || matches(r.session.branch) || matches(r.agentName) || matches(r.session.machineName)
        }.toList()
        firstResult = hits.firstOrNull()?.row?.session
        top += SidebarItem.Results(hits.size)
        top += hits
        if (hits.isEmpty()) top += SidebarItem.NoResults(q)
    } else {
        val live = visible.filter { it.shelf in liveShelves }
        val needsAttention = if (settings.uxGroupAttention) live.filter { elevatedAttention(it) != null || it.unread }.sortedWith(time) else emptyList()
        val attentionKeys = needsAttention.mapTo(hashSetOf()) { it.key }
        val regular = live.filterNot { it.key in attentionKeys }
        if (needsAttention.isNotEmpty()) {
            val collapsed = settings.shelfCollapsed(SidebarShelf.Attention)
            top += SidebarItem.ShelfHeader(SidebarShelf.Attention, needsAttention.size, collapsed)
            if (!collapsed) needsAttention.mapTo(top) { row(it, RowMode.Card, attention = true) }
        }

        val working = mutableListOf<Session>()
        if (settings.boringSidebarEnabled) {
            val byProject = regular.groupBy { catalog.projectKeyBySession[it.key] }
            val attentionByProject = needsAttention.groupingBy { catalog.projectKeyBySession[it.key] }.eachCount()
            for (project in projects.asSequence().filter { filter == null || filter == it.key }.sortedByDescending { it.updatedAt }) {
                val collapsed = project.key in settings.collapsedProjectKeys
                top += SidebarItem.ProjectHeader(project, collapsed)
                if (!collapsed) {
                    val threads = byProject[project.key].orEmpty()
                    if (threads.isEmpty()) top += SidebarItem.ProjectEmpty(project.key, attentionByProject[project.key] ?: 0)
                    threads.sortedWith(urgency).mapTo(top) { row(it, RowMode.Folder) }
                }
            }
            byProject[null].orEmpty().sortedWith(urgency).mapTo(top) { row(it, RowMode.Folder) }
        } else {
            val pinned = mutableListOf<Session>()
            val active = mutableListOf<Session>()
            for (s in regular) when {
                s.shelf == Shelf.Pinned -> pinned += s
                settings.sidebarWorkingShelfEnabled && s.working -> working += s
                else -> active += s
            }
            pinned.sortedByDescending { it.pinnedAt ?: 0 }.mapTo(top) { row(it, RowMode.Card) }
            active.sortedWith(urgency).mapTo(top) { row(it, RowMode.Card) }
        }
        if (filter != null && top.isEmpty()) top += SidebarItem.NoMatchingThreads(byKey[filter])
        if (working.isNotEmpty()) {
            working.sortWith(time)
            val collapsed = settings.shelfCollapsed(SidebarShelf.Working)
            val since = working.firstNotNullOfOrNull { it.workingSince?.takeIf { ms -> ms > 0 } }
            dock += DockShelf(SidebarItem.ShelfHeader(SidebarShelf.Working, working.size, collapsed, since),
                if (collapsed) emptyList() else working.map { row(it, RowMode.Card) })
        }
        val snoozed = visible.filter { it.shelf == Shelf.Snoozed }.sortedBy { it.snoozedUntil ?: 0 }
        if (snoozed.isNotEmpty()) {
            val collapsed = settings.shelfCollapsed(SidebarShelf.Snoozed)
            dock += DockShelf(SidebarItem.ShelfHeader(SidebarShelf.Snoozed, snoozed.size, collapsed, snoozed.first().snoozedUntil),
                if (collapsed) emptyList() else snoozed.map { row(it, RowMode.Snoozed) })
        }
        val settled = visible.filter { it.shelf == Shelf.Settled }.sortedByDescending { it.settledAt ?: 0 }
        if (settled.isNotEmpty()) {
            val collapsed = settings.shelfCollapsed(SidebarShelf.Settled)
            val rows = if (collapsed) emptyList() else buildList {
                val limit = if (settledPage.expanded) settled.size else min(settledPage.limit, settled.size)
                for (i in 0 until limit) add(row(settled[i], RowMode.Settled))
                if (limit < settled.size) add(SidebarItem.MoreSettled(settled.size, min(25, settled.size - limit)))
                else if (settledPage.expanded && settled.size > 10) add(SidebarItem.LessSettled)
            }
            dock += DockShelf(SidebarItem.ShelfHeader(SidebarShelf.Settled, settled.size, collapsed), rows)
        }
        if (top.isEmpty() && dock.isEmpty()) top += SidebarItem.EmptyInbox
    }
    val order = buildList {
        for (item in top) if (item is SidebarItem.Thread) add(item.row.session.key)
        for (shelf in dock) for (item in shelf.body) if (item is SidebarItem.Thread) add(item.row.session.key)
    }
    return SidebarModel(top, dock, projects, filter, q.isNotEmpty(), firstResult, order)
}

/** Normal (unsearched) sidebar order. InboxScreen also publishes changes for search and paging. */
fun sidebarOrder(state: HubState, settings: Settings, @Suppress("UNUSED_PARAMETER") app: KeepApp): List<String> =
    buildSidebarModel(state, settings).order

internal data class DockDemand(val content: Int, val weight: Int, val firstRow: Int)

/** All arguments are measured pixels; null means the single-scroll layout can show more useful content. */
internal fun dockAllocation(
    height: Int,
    topContent: Int,
    firstTopRow: Int,
    fixedHeaders: Int,
    topFloor: Int,
    shelves: List<DockDemand>,
): List<Int>? {
    if (shelves.isEmpty() || fixedHeaders > height) return null
    val topMin = minOf(topContent, maxOf(topFloor, height * 35 / 100), height - fixedHeaders)
    val dockCap = min(height - topMin, maxOf(height * 60 / 100, height - topContent))
    if (dockCap < fixedHeaders) return null
    var budget = dockCap - fixedHeaders
    val allocations = IntArray(shelves.size)
    val pending = shelves.indices.filter { shelves[it].content > 0 }.toMutableList()
    while (pending.isNotEmpty() && budget > 0) {
        val sumW = pending.sumOf { shelves[it].weight }
        val fitting = pending.filter { shelves[it].content <= budget * shelves[it].weight / sumW }
        if (fitting.isEmpty()) {
            var left = budget
            for (i in pending) {
                allocations[i] = budget * shelves[i].weight / sumW
                left -= allocations[i]
            }
            for (i in pending) if (left-- > 0) allocations[i]++
            break
        }
        for (i in fitting) {
            allocations[i] = shelves[i].content
            budget -= allocations[i]
        }
        pending.removeAll(fitting.toSet())
    }
    if (height - fixedHeaders - allocations.sum() < firstTopRow) return null
    if (shelves.indices.any { allocations[it] < shelves[it].firstRow }) return null
    return allocations.toList()
}
