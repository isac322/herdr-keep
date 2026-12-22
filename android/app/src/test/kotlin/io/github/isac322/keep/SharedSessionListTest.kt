package io.github.isac322.keep

import io.github.isac322.keep.data.Attention
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.arr
import io.github.isac322.keep.data.buildProjectCatalog
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.long
import io.github.isac322.keep.data.parseGitInfo
import io.github.isac322.keep.data.parseSession
import io.github.isac322.keep.data.str
import io.github.isac322.keep.ui.sidebar.SidebarRow
import io.github.isac322.keep.ui.sidebar.bucketThreads
import io.github.isac322.keep.ui.sidebar.searchThreads
import io.github.isac322.keep.ui.sidebar.threadsByProject
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.File

/** Threads and projects are grouped and ordered as on desktop: the desktop sidebar checks the same file. */
@RunWith(Parameterized::class)
class SharedSessionListTest(private val name: String, private val check: () -> Pair<Any, Any>) {
    // Guards: S1, W5, I3
    @Test
    fun matchesDesktop() {
        val (desktop, android) = check()
        assertEquals(name, desktop, android)
    }

    companion object {
        private val golden = json.parseToJsonElement(File("../../protocol/session_list.golden.json").readText())

        private fun session(thread: JsonElement, core: String): Session {
            val view = thread as JsonObject
            val kind = view["attention"].str() ?: return requireNotNull(parseSession(view, core, null, core, core))
            val attention = buildJsonObject {
                put("kind", kind)
                put("urgencyRank", Attention.of(kind).rank)
                put("elevatesInActive", true)
                put("sinceMs", view["attentionSince"].long())
            }
            return requireNotNull(parseSession(JsonObject(view + ("primaryAttention" to attention)), core, null, core, core))
        }

        private fun shelves(case: JsonElement): Pair<Any, Any> {
            val byCreated = case["settings"]["sidebarThreadSortOrder"].str() == "created_at"
            val buckets = bucketThreads(case["threads"].arr()!!.map { session(it, "local") }, emptySet(), byCreated) { it }
            val android = mapOf("pinned" to buckets.pinned, "active" to buckets.active, "working" to buckets.working,
                "snoozed" to buckets.snoozed, "settled" to buckets.settled).mapValues { (_, rows) -> rows.map { it.tabId } }
            return android.keys.associateWith { shelf -> case["expect"][shelf].arr().orEmpty().map { it.str() } } to android
        }

        private fun search(case: JsonElement): Pair<Any, Any> {
            val rows = case["threads"].arr()!!.map { thread ->
                val session = session(thread, "local").copy(branch = thread["branch"].str())
                SidebarRow(session, null, "tool", session.title, session.agent.orEmpty())
            }
            return case["expect"].arr()!!.map { it.str() } to
                searchThreads(bucketThreads(rows, emptySet(), false, SidebarRow::session), case["query"].str()!!, false).map { it.session.tabId }
        }

        private fun projects(case: JsonElement): Pair<Any, Any> {
            val spaces = case["spaces"].arr()!!.associateBy { it["id"].str() }
            fun core(space: JsonElement?) = space["machine"].str() ?: "local"
            val sessions = case["threads"].arr()!!.map { thread ->
                val space = spaces.getValue(thread["space"].str())
                session(thread, core(space)).copy(
                    spaceId = space["id"].str(), spaceName = space["folder"].str()!!.substringAfterLast('/'), spaceFolder = space["folder"].str(),
                )
            }
            val git = spaces.values.filter { it["git"] != null }.groupBy(::core).mapValues { (_, inCore) ->
                inCore.associate { space ->
                    val folder = space["folder"].str()!!
                    folder to parseGitInfo(JsonObject(space["git"] as JsonObject + ("isGit" to JsonPrimitive(true))), folder)
                }
            }
            val catalog = buildProjectCatalog(HubState(sessions = sessions, gitByCore = git), case["mode"].str()!!)
            val threads = threadsByProject(bucketThreads(sessions, emptySet(), false) { it }, false, { it }) { catalog.projectKeyBySession[it.key] }
            val android = catalog.byActivity.map { project -> threads[project.key].orEmpty().map { it.tabId } }
            return case["expect"].arr()!!.map { group -> group.arr()!!.map { it.str() } } to android
        }

        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun cases(): List<Array<Any>> {
            fun all(key: String, check: (JsonElement) -> Pair<Any, Any>) =
                golden[key].arr()!!.map { case -> arrayOf(case["name"].str()!!, { check(case) }) }
            return all("shelves", ::shelves) + all("search", ::search) + all("projects", ::projects)
        }
    }
}
