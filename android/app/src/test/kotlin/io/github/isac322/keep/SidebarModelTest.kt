package io.github.isac322.keep

import io.github.isac322.keep.data.GitInfo
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.PrimaryAttention
import io.github.isac322.keep.data.Project
import io.github.isac322.keep.data.PullRequest
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.data.buildProjectCatalog
import io.github.isac322.keep.data.parseSession
import io.github.isac322.keep.ui.sidebar.DockDemand
import io.github.isac322.keep.ui.sidebar.RowMode
import io.github.isac322.keep.ui.sidebar.RowStatus
import io.github.isac322.keep.ui.sidebar.SettledPage
import io.github.isac322.keep.ui.sidebar.SidebarAgent
import io.github.isac322.keep.ui.sidebar.SidebarAgents
import io.github.isac322.keep.ui.sidebar.SidebarItem
import io.github.isac322.keep.ui.sidebar.SidebarModel
import io.github.isac322.keep.ui.sidebar.SidebarShelf
import io.github.isac322.keep.ui.sidebar.SidebarWording
import io.github.isac322.keep.ui.sidebar.activeUrgency
import io.github.isac322.keep.ui.sidebar.buildSidebarModel
import io.github.isac322.keep.ui.sidebar.dockAllocation
import io.github.isac322.keep.ui.sidebar.sidebarRow
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SidebarModelTest {
    private val openShelves = Settings(collapsedShelves = mapOf("snoozed" to false, "settled" to false))

    private fun thread(
        id: String,
        shelf: Shelf = Shelf.Active,
        last: Long = 0,
        core: String = "core-a",
    ): Session = requireNotNull(parseSession(buildJsonObject {
        put("id", id)
        put("title", id)
        put("shelf", shelf.name.lowercase())
        put("lastActivityAt", last)
    }, core, null, core, "Test host"))

    private fun SidebarModel.ids() = order.map { it.substringAfter('/') }

    @Test
    fun defaultInboxHasHeaderlessPinnedAndActiveThenDock() {
        val threads = listOf(
            thread("recent", last = 12),
            thread("old-unread", last = 1).copy(unread = true),
            thread("working-older", last = 27).copy(working = true),
            thread("working-newer", last = 32).copy(working = true),
            thread("pin-new", Shelf.Pinned).copy(pinnedAt = 10),
            thread("pin-missing", Shelf.Pinned, last = 99),
            thread("snoozed-later", Shelf.Snoozed, last = 99).copy(snoozedUntil = 105),
            thread("snoozed-unknown", Shelf.Snoozed),
            thread("settled-new", Shelf.Settled, last = 3).copy(settledAt = 10),
            thread("settled-old", Shelf.Settled, last = 99).copy(settledAt = 8),
            thread("archived", Shelf.Archived),
        )
        val state = HubState(sessions = threads)
        val default = buildSidebarModel(state, Settings())
        assertTrue(default.top.all { it is SidebarItem.Thread })
        assertEquals(listOf(SidebarShelf.Working, SidebarShelf.Snoozed, SidebarShelf.Settled), default.dock.map { it.header.shelf })
        assertEquals(listOf("pin-new", "pin-missing", "recent", "old-unread", "working-newer", "working-older"), default.ids())
        assertEquals(listOf("pin-new", "pin-missing", "recent", "old-unread", "working-newer", "working-older",
            "snoozed-unknown", "snoozed-later", "settled-new", "settled-old"), buildSidebarModel(state, openShelves).ids())
    }

    @Test
    fun attentionMovesCandidatesInTimeOrderWithoutDuplicatingWorkingOrPinned() {
        val approve = thread("approve", Shelf.Pinned, last = 1).copy(primaryAttention = PrimaryAttention("pending_approval", 6, true, null, "self"))
        val working = thread("working-unread", last = 4).copy(working = true, unread = true)
        val settled = thread("settled-unread", Shelf.Settled, last = 12).copy(unread = true)
        val snoozed = thread("snoozed-input", Shelf.Snoozed, last = 11).copy(primaryAttention = PrimaryAttention("awaiting_input", 5, true, null, "self"))
        val readDone = thread("read-done", last = 14).copy(activity = "completed")
        val archive = thread("archived-unread", Shelf.Archived, last = 20).copy(unread = true)
        val state = HubState(sessions = listOf(approve, settled, working, readDone, snoozed, archive))
        val settings = openShelves.copy(uxGroupAttention = true)
        val model = buildSidebarModel(state, settings)
        assertEquals(SidebarItem.ShelfHeader(SidebarShelf.Attention, 2, false), model.top.first())
        assertEquals(listOf("working-unread", "approve", "read-done", "snoozed-input", "settled-unread"), model.ids())
        assertTrue(model.dock.none { it.header.shelf == SidebarShelf.Working })
        assertEquals(listOf("read-done", "snoozed-input", "settled-unread"),
            buildSidebarModel(state, settings.copy(collapsedShelves = settings.collapsedShelves + ("attn" to true))).ids())
    }

    @Test
    fun wireUrgencyRanksOnlyElevatingAttentionAndTimeSortUsesTheSelectedField() {
        val table = linkedMapOf("pending_approval" to 6, "awaiting_input" to 5, "failed" to 4, "woke" to 3, "plan_ready" to 2,
            "completed" to 0, "unread" to 0)
        val sessions = table.entries.mapIndexed { i, (kind, rank) ->
            val elevated = rank > 0
            requireNotNull(parseSession(buildJsonObject {
                put("id", kind)
                put("title", kind)
                put("lastActivityAt", i + 1)
                put("createdAt", 200 - i)
                put("updatedAt", 100 - i)
                put("unread", kind == "unread")
                putJsonObject("primaryAttention") {
                    put("kind", kind)
                    put("elevatesInActive", elevated)
                    put("urgencyRank", rank)
                    put("sinceMs", 2000)
                }
            }, "core-a", null, "conn-a", "Test host"))
        }
        assertEquals(table.values.toList(), sessions.map(::activeUrgency))
        assertEquals(2000L, sessions.first().primaryAttention?.sinceMs)
        assertEquals(0, activeUrgency(sessions.first().copy(primaryAttention = sessions.first().primaryAttention?.copy(elevatesInActive = false))))
        val state = HubState(sessions = sessions.reversed())
        assertEquals(table.keys.take(5) + listOf("unread", "completed"), buildSidebarModel(state, Settings()).ids())
        assertEquals(table.keys.toList(), buildSidebarModel(state, Settings(sidebarThreadSortOrder = "created_at")).ids())
    }

    @Test
    fun workingRequiresActiveAndEffectiveWorkingNotChildCounts() {
        val pinned = thread("pinned", Shelf.Pinned).copy(working = true)
        val parent = thread("parent", last = 20).copy(childrenWorking = 3, childrenTotal = 3)
        val worker = thread("worker", last = 30).copy(working = true)
        val state = HubState(sessions = listOf(pinned, parent, worker))
        assertEquals(listOf("pinned", "parent", "worker"), buildSidebarModel(state, Settings()).ids())
        assertEquals(listOf("pinned", "worker", "parent"), buildSidebarModel(state, Settings(sidebarWorkingShelfEnabled = false)).ids())
    }

    @Test
    fun settledStartsAtTenReportsUpToTwentyFiveAndAddsFiveUntilFullyExpanded() {
        val state = HubState(sessions = (1..36).map { n -> thread("settled-$n", Shelf.Settled).copy(settledAt = n.toLong()) })
        var page = SettledPage()
        fun model() = buildSidebarModel(state, openShelves, settledPage = page)
        fun more() = model().dock.single().body.last() as SidebarItem.MoreSettled
        assertEquals(10, model().order.size)
        assertEquals("settled-36", model().ids().first())
        assertEquals(25, more().reportedRemaining)
        page = page.next(more().total)
        assertEquals(15, model().order.size)
        assertEquals(21, more().reportedRemaining)
        repeat(4) { page = page.next(more().total) }
        assertEquals(35, model().order.size)
        assertEquals(1, more().reportedRemaining)
        assertFalse(page.expanded)
        page = page.next(more().total)
        assertEquals(36, model().order.size)
        assertEquals(SidebarItem.LessSettled, model().dock.single().body.last())
        page = SettledPage()
        assertEquals(10, model().order.size)
    }

    private fun checkout(id: String, core: String, folder: String) = Project(id, id, folder, null, core, machineName = "Test host")
    private fun git(folder: String, remote: String? = null, common: String = "$folder/.git") = GitInfo(
        folder, folder, folder, common, "main", true, false, remote, remote,
    )

    @Test
    fun repositoryPathAlsoMergesRemoteIdentityButSeparateIsCoreScoped() {
        val a = checkout("registered-a", "core-a", "/test/alpha")
        val b = checkout("registered-b", "core-b", "/test/beta")
        val c = checkout("registered-c", "core-c", "/test/alpha")
        val live = listOf(a, b, c).map { p -> thread(p.key, core = p.coreId).copy(spaceId = "shared-id", spaceFolder = p.folder) }
        val state = HubState(sessions = live, projects = listOf(a, b, c), gitByCore = mapOf(
            a.coreId to mapOf(a.folder to git(a.folder, "example.test/team/tool")),
            b.coreId to mapOf(b.folder to git(b.folder, "example.test/team/tool")),
            c.coreId to mapOf(c.folder to git(c.folder)),
        ))
        for (mode in listOf("repository", "repository_path")) {
            val catalog = buildProjectCatalog(state, mode)
            assertEquals(2, catalog.projects.size)
            assertEquals(catalog.projectKeyBySession[live[0].key], catalog.projectKeyBySession[live[1].key])
            val merged = catalog.projects.first { it.key == catalog.projectKeyBySession[live[0].key] }
            assertEquals(2, merged.hostCount)
            assertEquals(setOf("core-a", "core-b"), merged.bindings.map { it.coreId }.toSet())
        }
        val separate = buildProjectCatalog(state, "separate")
        assertEquals(3, separate.projects.size)
        assertEquals(3, separate.projectKeyBySession.values.toSet().size)
    }

    @Test
    fun onlyRepositoryGroupsLocalWorktreesByCommonDirectory() {
        val main = "/test/main"
        val worktree = "/test/checkout"
        val state = HubState(sessions = listOf(thread("one").copy(spaceFolder = main), thread("two").copy(spaceFolder = worktree)),
            gitByCore = mapOf("core-a" to mapOf(main to git(main), worktree to git(worktree, common = "$main/.git").copy(isWorktree = true))))
        val byRepository = buildProjectCatalog(state, "repository").projects.single()
        assertEquals(listOf(main), byRepository.bindings.map { it.folder })
        assertEquals(2, buildProjectCatalog(state, "repository_path").projects.size)
    }

    @Test
    fun projectModeKeepsEmptyRegistrationsAndSortsWorkingAndPinnedWithActive() {
        val path = "/test/tool"
        val pinned = thread("pinned", Shelf.Pinned, last = 4).copy(spaceFolder = path)
        val working = thread("working", last = 6).copy(spaceFolder = path, working = true)
        val active = thread("needs-input", last = 1).copy(spaceFolder = path,
            primaryAttention = PrimaryAttention("awaiting_input", 5, true, null, "self"))
        val state = HubState(sessions = listOf(pinned, active, working), projects = listOf(checkout("empty", "core-a", "/test/empty")))
        val model = buildSidebarModel(state, Settings(boringSidebarEnabled = true))
        assertEquals(listOf("needs-input", "working", "pinned"), model.ids())
        assertTrue(model.dock.isEmpty())
        assertEquals(2, model.top.filterIsInstance<SidebarItem.ProjectHeader>().size)
        assertEquals(1, model.top.filterIsInstance<SidebarItem.ProjectEmpty>().size)
        assertTrue(model.top.filterIsInstance<SidebarItem.Thread>().all { it.row.mode == RowMode.Folder })
    }

    @Test
    fun projectGroupsUseLatestThreadActivityUnlessRegistrationIsNewer() {
        val recentProject = checkout("recent", "core-a", "/test/recent").copy(updatedAt = 90)
        val activeProject = checkout("active", "core-a", "/test/active")
        val olderProject = checkout("older", "core-a", "/test/older")
        val state = HubState(
            sessions = listOf(
                thread("older-task", last = 6).copy(spaceFolder = olderProject.folder, updatedAt = 99),
                thread("active-task", last = 80).copy(spaceFolder = activeProject.folder),
            ),
            projects = listOf(olderProject, activeProject, recentProject),
        )
        val model = buildSidebarModel(state, Settings(boringSidebarEnabled = true))
        assertEquals(listOf("recent", "active", "older"), model.top.filterIsInstance<SidebarItem.ProjectHeader>().map { it.project.name })
    }

    @Test
    fun searchIntersectsThreadFilterButStillShowsUpToSixMatchingProjects() {
        val projects = (1..8).map { n -> checkout("demo-$n", "core-a", "/test/demo-$n") }
        val threads = listOf(
            thread("demo-alpha", last = 5).copy(spaceFolder = projects[0].folder),
            thread("demo-beta", last = 7).copy(spaceFolder = projects[1].folder),
            thread("newer", last = 8).copy(spaceFolder = projects[0].folder, branch = "feature/demo"),
            thread("demo-archived", Shelf.Archived, last = 900).copy(spaceFolder = projects[0].folder),
            thread("demo-scratch", last = 200).copy(isScratch = true),
        )
        val state = HubState(sessions = threads, projects = projects)
        val filter = buildProjectCatalog(state, "repository").projectKeyBySession.getValue(threads.first().key)
        val model = buildSidebarModel(state, Settings(projectFilter = filter), query = " DeMo ")
        assertTrue(model.searchMode)
        assertTrue(model.dock.isEmpty())
        assertEquals("newer", model.firstSearchResult?.title)
        assertEquals(listOf("newer", "demo-alpha"), model.ids())
        val projectResults = model.top.filterIsInstance<SidebarItem.ProjectResult>()
        assertEquals(6, projectResults.size)
        assertTrue(projectResults.any { it.project.key != filter })
        assertFalse(projectResults.any { it.project.isScratch })
        assertEquals(SidebarItem.Results(2), model.top[7])
    }

    @Test
    fun filteredInboxStillShowsFilterRecoveryWhenOnlySnoozedRowsRemain() {
        val snoozed = thread("snoozed", Shelf.Snoozed).copy(spaceFolder = "/test/tool")
        val state = HubState(sessions = listOf(snoozed))
        val filter = buildProjectCatalog(state, "repository").projectKeyBySession.getValue(snoozed.key)
        val model = buildSidebarModel(state, openShelves.copy(projectFilter = filter))
        assertTrue(model.top.single() is SidebarItem.NoMatchingThreads)
        assertEquals(listOf("snoozed"), model.ids())
    }

    @Test
    fun rowContractsKeepChildAndPrSemanticsWhileSwitchingCompactMode() {
        val branchPr = PullRequest("feature", 19, "OPEN", false, 2, 3, null)
        val s = thread("feature").copy(branchPr = branchPr, childrenTotal = 2, working = true)
        fun row(session: Session, mode: RowMode = RowMode.Card, settings: Settings = Settings()) =
            sidebarRow(session, null, mode, settings, SidebarAgents(), SidebarWording())
        assertEquals(branchPr, row(s).pr)
        assertFalse(row(s).branchPrUnowned)
        assertTrue(row(s.copy(trackedPrs = emptyList())).branchPrUnowned)
        assertNull(row(s).diff)
        assertEquals(branchPr, row(s.copy(trackedPrs = listOf(branchPr))).diff)
        assertNull(row(s.copy(trackedPrs = listOf(branchPr, branchPr.copy(number = 20)))).diff)
        val compact = row(s, settings = Settings(uxCompactRows = true))
        assertEquals(RowMode.Compact, compact.mode)
        assertTrue(compact.subline)
        assertTrue(row(s, RowMode.Folder).subline)
        assertEquals(RowStatus.Approval, row(s.copy(ownActivity = "pending_approval", childrenFailed = 1)).status)
        assertEquals(RowStatus.ChildFailed, row(s.copy(childrenFailed = 1)).status)
    }

    @Test
    fun titleResolutionUsesManualNameAndCatalogPriorityThenPromotesAnActualBranch() {
        val s = thread("Cached title").copy(agent = "demo", transcriptTitle = "Transcript title", terminalTitle = "Demo: OSC title")
        fun row(session: Session, transcriptFirst: Boolean) = sidebarRow(session, null, RowMode.Card, Settings(),
            SidebarAgents(mapOf("demo" to SidebarAgent("Demo", transcriptFirst = transcriptFirst, prefixes = listOf("Demo")))), SidebarWording())
        assertEquals("OSC title", row(s, transcriptFirst = false).title)
        assertEquals("Transcript title", row(s, transcriptFirst = true).title)
        assertEquals("Cached title", row(s.copy(titleSource = "manual"), transcriptFirst = false).title)
        val unnamed = thread("Untitled").copy(title = "", raw = buildJsonObject {}, branch = "feature/greeting")
        val promoted = row(unnamed, transcriptFirst = false)
        assertTrue(promoted.promotedBranch)
        assertEquals("feature/greeting", promoted.title)
        assertFalse(row(unnamed.copy(branch = "main"), transcriptFirst = false).promotedBranch)
    }

    @Test
    fun dockFallsBackWhenAnOpenShelfCannotShowItsFirstRowAndRedistributesSpareHeight() {
        val demands = listOf(DockDemand(84, 84, 84), DockDemand(48, 48, 48), DockDemand(500, 48, 48))
        assertNull(dockAllocation(320, topContent = 1_000, firstTopRow = 62, fixedHeaders = 146, topFloor = 168, shelves = demands))
        assertEquals(listOf(84, 48, 82),
            dockAllocation(600, topContent = 1_000, firstTopRow = 62, fixedHeaders = 146, topFloor = 168, shelves = demands))
    }

    @Test
    fun archiveIsSortedByArchiveTimeNotActivityOrSettlement() {
        val recent = thread("recent", Shelf.Archived, last = 3).copy(archivedAt = 10, settledAt = 4)
        val older = thread("older", Shelf.Archived, last = 99).copy(archivedAt = 9, settledAt = 11)
        val state = HubState(sessions = listOf(older, thread("live", last = 100), recent))
        assertEquals(listOf(recent, older), state.archived)
    }
}
