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

    @Test
    fun groupsAndPinsWithoutElevatingDoneOrArchivedThreads() {
        val rows = listOf(
            thread("unread", last = 999).copy(unread = true),
            thread("working", last = 9).copy(working = true),
            thread("pinned-working", Shelf.Pinned).copy(childrenWorking = 1),
            thread("handoff").copy(handoffProgress = 0),
            thread("helper", last = 8).copy(childrenAttention = 1),
            thread("pinned-failed", Shelf.Pinned).copy(attention = Attention.Failed),
            thread("snoozed", Shelf.Snoozed).copy(attention = Attention.Woke),
            thread("archive", Shelf.Archived).copy(attention = Attention.Approval),
        )
        assertEquals(listOf("pinned-failed", "helper", "pinned-working", "working", "handoff", "unread", "snoozed"),
            orderThreads(rows, byCreated = false).map { it.tabId })
    }

    @Test
    fun requestedSortAppliesWithinEachPinGroup() {
        val rows = listOf(thread("recent", last = 100).copy(createdAt = 5), thread("newer", last = 5).copy(createdAt = 50))
        assertEquals("recent", orderThreads(rows, byCreated = false).first().tabId)
        assertEquals("newer", orderThreads(rows, byCreated = true).first().tabId)
    }

    @Test
    fun prefixesCountCodePointsAndUseTwoForHangul() {
        assertEquals("터미", shortName(" 터미널 복구"))
        assertEquals("Fix ", shortName("  Fix the rail"))
        assertEquals("🧪abc", shortName("🧪abcde"))
        assertEquals("  ".trimStart(), shortName("  "))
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
