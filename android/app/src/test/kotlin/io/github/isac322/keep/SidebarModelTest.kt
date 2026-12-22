package io.github.isac322.keep

import io.github.isac322.keep.data.*
import io.github.isac322.keep.ui.sidebar.*
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

class SidebarModelTest {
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

    private fun bucketThreads(rows: List<Session>, pendingDeletes: Set<String> = emptySet(), byCreated: Boolean = false) =
        bucketThreads(rows, pendingDeletes, byCreated) { it }

    @Test
    fun railIncludesPinnedAndActiveAndKeepsOtherShelvesSeparate() {
        val workingPin = thread("working-pin", Shelf.Pinned).copy(pinnedAt = 30, working = true)
        val firstPin = thread("first-pin", Shelf.Pinned).copy(pinnedAt = 50)
        val oldSnooze = thread("old-snooze", Shelf.Snoozed).copy(snoozedUntil = 8)
        val soonSnooze = thread("soon-snooze", Shelf.Snoozed).copy(snoozedUntil = 2)
        val oldSettled = thread("old-settled", Shelf.Settled).copy(settledAt = 2)
        val newSettled = thread("new-settled", Shelf.Settled).copy(settledAt = 8)
        val deleted = thread("deleted")
        val buckets = bucketThreads(
            listOf(thread("active"), workingPin, firstPin, thread("archive", Shelf.Archived),
                oldSnooze, soonSnooze, oldSettled, newSettled, deleted),
            pendingDeletes = setOf(deleted.key),
        )
        assertEquals(listOf(firstPin, workingPin), buckets.pinned)
        assertEquals(listOf("active"), buckets.active.map { it.tabId })
        assertEquals(emptyList<Session>(), buckets.working)
        assertEquals(listOf(soonSnooze, oldSnooze), buckets.snoozed)
        assertEquals(listOf(newSettled, oldSettled), buckets.settled)
        assertEquals(ThreadMark.Working, threadMark(workingPin))
    }

    @Test
    fun aWorkingThreadStaysInWorkingAndShowsWhatItsHelperNeeds() {
        val unread = thread("unread").copy(unread = true, working = true, workingSince = 10, workingLeftAt = 20)
        val working = thread("working").copy(working = true, workingSince = 2)
        val approval = thread("approval").copy(
            working = true, childrenWorking = 1,
            primaryAttention = PrimaryAttention("pending_approval", 6, true, 3, "child"),
        )
        val failed = thread("failed").copy(primaryAttention = PrimaryAttention("failed", 4, true, 99, "own"))
        val buckets = bucketThreads(listOf(unread, approval, working, failed))
        assertEquals(listOf(failed), buckets.active)
        assertEquals(listOf(unread, approval, working), buckets.working)
        val rows = buckets.working.map { SidebarRow(it, null, "", it.title, "") }
        assertEquals(ThreadMark.Approval, mostUrgentMark(rows))
        assertNull(mostUrgentMark(rows.filter { it.session != approval }))
        assertEquals(ThreadMark.Approval, threadMark(approval))
        assertEquals(ThreadMark.Working, threadMark(unread))
    }

    @Test
    fun activeOrderIgnoresOutputAndBareUnreadAndHonorsTheSortPreference() {
        val old = thread("old", last = 10).copy(createdAt = 15, unread = true)
        val recent = thread("recent", last = 40).copy(createdAt = 25)
        val newerInput = thread("newer-input", last = 2).copy(
            createdAt = 3, primaryAttention = PrimaryAttention("awaiting_input", 5, true, 32, "own"),
        )
        val olderInput = thread("older-input", last = 1).copy(
            createdAt = 100, primaryAttention = PrimaryAttention("awaiting_input", 5, true, 31, "own"),
        )
        val rows = listOf(old, recent, olderInput, newerInput)
        val expected = listOf("newer-input", "older-input", "recent", "old")
        assertEquals(expected, bucketThreads(rows).active.map { it.tabId })
        val newOutput = rows.mapIndexed { i, s -> s.copy(updatedAt = 1_000L + i) }
        assertEquals(expected, bucketThreads(newOutput).active.map { it.tabId })
        assertEquals(listOf("older-input", "newer-input", "recent", "old"), bucketThreads(rows, byCreated = true).active.map { it.tabId })
        val newTurn = rows.map { if (it.key == old.key) it.copy(lastActivityAt = 100) else it }
        assertEquals(listOf("newer-input", "older-input", "old", "recent"), bucketThreads(newTurn).active.map { it.tabId })
    }

    @Test
    fun searchMatchesTitleProjectBranchAgentAndMachine() {
        fun row(id: String, title: String, project: String, branch: String? = null, agent: String = "", machine: String = "") =
            SidebarRow(thread(id).copy(branch = branch, machineName = machine), null, project, title, agent)
        val matches = searchThreads(bucketThreads(listOf(
            row("agent", "Agent run", "Ops", agent = "Codex"),
            row("branch", "Rebuild", "Ops", branch = "codex-fix"),
            row("title", "Codex", "App"),
            row("machine", "Shell", "Tools", machine = "Codex relay"),
            row("project", "Deploy", "Codex framework"),
            row("unrelated", "Release", "Keep"),
        ), emptySet(), false, SidebarRow::session), "coDeX", sortByCreated = false)
        assertEquals(listOf("agent", "branch", "title", "machine", "project"), matches.map { it.session.tabId })
    }

    @Test
    fun foldedThreadsWithTheSameProjectMarkKeepDistinctNumbersAcrossActivityReordering() {
        fun row(id: String, project: String, created: Long, core: String = "core-a", shelf: Shelf = Shelf.Active) =
            SidebarRow(thread(id, shelf, core = core).copy(createdAt = created), null, project, id, "")
        val first = row("first", "Keep", 1)
        val second = row("second", "keep", 2, "core-b", Shelf.Pinned)
        val other = row("other", "Tools", 0)
        val expected = mapOf(first.session.key to 1, second.session.key to 2)
        assertEquals(expected, foldedThreadNumbers(listOf(second, other, first)))
        assertEquals(expected, foldedThreadNumbers(listOf(first, second.copy(session = second.session.copy(working = true)), other)))
    }

    private fun checkout(id: String, core: String, folder: String) = Project(id, id, folder, null, core, machineName = "Test host")
    private fun git(folder: String, remote: String? = null, common: String = "$folder/.git") = GitInfo(
        folder, folder, folder, common, "main", true, false, remote, remote,
    )

    @Test
    fun registeredProjectWithoutThreadsRemainsAvailableInProjectGrouping() {
        val empty = checkout("empty", "core-a", "/test/empty")
        val catalog = buildProjectCatalog(HubState(projects = listOf(empty)), "repository")
        val project = catalog.projects.single()
        assertEquals(listOf(empty), project.bindings)
        assertEquals(project.key, catalog.aliases["project:core-a:empty"])
        assertTrue(catalog.projectKeyBySession.isEmpty())
    }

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
    fun titleResolutionUsesManualNameAndCatalogPriorityThenPromotesAnActualBranch() {
        val s = thread("Cached title").copy(agent = "demo", transcriptTitle = "Transcript title", terminalTitle = "Demo: OSC title")
        fun row(session: Session, transcriptFirst: Boolean) = sidebarRow(session, null, 
            SidebarAgents(mapOf("demo" to SidebarAgent("Demo", transcriptFirst = transcriptFirst, prefixes = listOf("Demo")))), SidebarWording())
        assertEquals("OSC title", row(s, transcriptFirst = false).title)
        assertEquals("Transcript title", row(s, transcriptFirst = true).title)
        assertEquals("Cached title", row(s.copy(titleSource = "manual"), transcriptFirst = false).title)
        val unnamed = thread("Untitled").copy(title = "", raw = buildJsonObject {}, branch = "feature/greeting")
        val promoted = row(unnamed, transcriptFirst = false)
        assertEquals("feature/greeting", promoted.title)
        assertNotEquals("main", row(unnamed.copy(branch = "main"), transcriptFirst = false).title)
    }

    @Test
    fun archiveIsSortedByArchiveTimeNotActivityOrSettlement() {
        val recent = thread("recent", Shelf.Archived, last = 3).copy(archivedAt = 10, settledAt = 4)
        val older = thread("older", Shelf.Archived, last = 99).copy(archivedAt = 9, settledAt = 11)
        val state = HubState(sessions = listOf(older, thread("live", last = 100), recent))
        assertEquals(listOf(recent, older), state.archived)
    }
}
