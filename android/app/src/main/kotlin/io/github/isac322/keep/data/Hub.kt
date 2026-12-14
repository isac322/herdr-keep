package io.github.isac322.keep.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class MachineView(val entry: MachineEntry, val snap: ConnSnapshot)

data class HubState(
    val machines: List<MachineView> = emptyList(),
    val sessions: List<Session> = emptyList(),
    val projects: List<Project> = emptyList(),
)

/** All machine connections, merged into one session list. */
@OptIn(ExperimentalCoroutinesApi::class)
class Hub(private val store: Store, private val scope: CoroutineScope) {
    private val conns = MutableStateFlow<Map<String, MachineConn>>(emptyMap())

    init {
        scope.launch { store.machines.collect { entries -> sync(entries) } }
    }

    @Synchronized
    private fun sync(entries: List<MachineEntry>) {
        val cur = conns.value.toMutableMap()
        for (e in entries) {
            val existing = cur[e.id]
            if (existing == null || existing.entry != e) {
                existing?.stop()
                val c = MachineConn(e, store::privateKey, scope) { fp ->
                    store.upsertMachine(e.copy(pinnedHostKey = fp))
                }
                cur[e.id] = c
                c.start()
            }
        }
        for (id in cur.keys - entries.map { it.id }.toSet()) cur.remove(id)?.stop()
        conns.value = cur
    }

    fun conn(id: String): MachineConn? = conns.value[id]

    fun verifyAll() = conns.value.values.forEach { it.verify() }

    val state: StateFlow<HubState> = conns.flatMapLatest { map ->
        if (map.isEmpty()) {
            flowOf(HubState())
        } else {
            combine(map.values.map { c -> c.state.map { MachineView(c.entry, it) } }) { views ->
                derive(views.toList())
            }
        }
    }.stateIn(scope, SharingStarted.Eagerly, HubState())

    private fun derive(views: List<MachineView>): HubState {
        val sessions = LinkedHashMap<String, Session>()
        val projects = ArrayList<Project>()
        for (v in views) {
            val local = v.snap.localCoreId
            for ((core, m) in v.snap.keep) {
                val direct = core == local
                val alias = v.snap.aliases[core]
                val name = v.snap.names[core] ?: alias ?: v.entry.label
                for (sv in m["sessions"].obj()?.values.orEmpty()) {
                    val s = parseSession(sv.obj() ?: continue, core, alias, v.entry.id, name) ?: continue
                    val prev = sessions[s.key]
                    // The same core reached directly beats reaching it through a hub.
                    if (prev == null || (direct && prev.peerAlias != null)) sessions[s.key] = s
                }
                for (p in m["projects"].obj()?.values.orEmpty()) {
                    val folder = p["folder"].str() ?: continue
                    projects += Project(
                        key = p["key"].str() ?: folder,
                        name = p["name"].str() ?: folder.substringAfterLast('/'),
                        folder = folder,
                        color = parseColor(p["color"].str()),
                        coreId = core,
                    )
                }
            }
        }
        return HubState(views, sessions.values.toList(), projects.distinctBy { it.coreId + it.key })
    }

    // --- lookups ----------------------------------------------------------------

    fun layoutOf(s: Session): TabLayout? = conn(s.connId)?.state?.value?.layouts?.get(s.coreId)?.get(s.tabId)

    /** Address of a terminal on the session's machine as the phone's core sees it. */
    fun address(s: Session, terminal: String): String =
        if (s.peerAlias != null && !terminal.contains('/')) "${s.peerAlias}/$terminal" else terminal

    fun terminal(s: Session, terminal: String): TermRecord? =
        conn(s.connId)?.state?.value?.terminals?.get(address(s, terminal))

    fun projectFor(s: Session, projects: List<Project>): Project? {
        val layout = layoutOf(s)
        val cands = projects.filter { it.coreId == s.coreId }
        val folder = layout?.spaceFolder ?: s.cwd
        return cands.filter { folder != null && (folder == it.folder || folder.startsWith(it.folder + "/")) }
            .maxByOrNull { it.folder.length }
            ?: cands.firstOrNull { layout != null && it.name == layout.spaceName }
    }

    // --- actions ----------------------------------------------------------------

    private suspend fun call(s: Session, method: String, extra: JsonObjectBuilder.() -> Unit = {}): kotlinx.serialization.json.JsonElement {
        val c = conn(s.connId) ?: error("machine removed")
        val params = buildJsonObject {
            put("tab_id", s.tabId)
            s.peerAlias?.let { put("machine", it) }
            extra()
        }
        return c.keep(method, params)
    }

    suspend fun pin(s: Session, pinned: Boolean) = call(s, "session.pin") { put("pinned", pinned) }
    suspend fun snooze(s: Session, untilMs: Long) = call(s, "session.snooze") { put("until_ms", untilMs) }
    suspend fun wake(s: Session) = call(s, "session.wake")
    suspend fun settle(s: Session, killChildren: Boolean) = call(s, "session.settle") {
        put("settled", true)
        put("reason", "manual")
        if (killChildren) put("cascade", "kill_children")
    }
    suspend fun unsettle(s: Session) = call(s, "session.settle") { put("settled", false) }
    suspend fun archive(s: Session) = call(s, "session.archive") { put("archived", true) }
    suspend fun rename(s: Session, title: String?) = call(s, "session.rename") { put("title", title) }
    suspend fun markSeen(s: Session) = call(s, "session.mark_seen") { put("seen_turn", maxOf(s.seenTurn, s.lastTurn)) }
    suspend fun dismissWoke(s: Session) = call(s, "session.dismiss_woke")
    suspend fun unload(s: Session) = call(s, "session.unload")
    suspend fun resume(s: Session) = call(s, "session.resume") {
        put("unsettle", true)
        put("wake", true)
    }
    suspend fun preview(s: Session): List<String> =
        call(s, "session.preview")["lines"].arr().orEmpty().mapNotNull { it.str() }

    /** Kill a child agent terminal. */
    suspend fun killChild(s: Session, address: String) = call(s, "session.kill_child") { put("address", address) }

    enum class ThreadMode(val wire: String?) { Worktree("worktree"), Local("local"), Scratch(null) }

    /**
     * Start a thread the way herdr-app does: keepd prepares the folder and argv,
     * then the phone runs the terminal and adds its tab to the `herdr-app`
     * document; keepd picks the tab up as a session. Returns the new tab id.
     */
    suspend fun newThread(
        connId: String,
        project: Project?,
        mode: ThreadMode,
        agent: String,
        branch: String,
    ): String {
        val c = conn(connId) ?: error("machine removed")
        val prep = c.keep(
            "workspace.prepare_thread",
            buildJsonObject {
                put("folder", project?.folder ?: "")
                if (mode != ThreadMode.Scratch) put("worktree_mode", mode.wire)
                if (branch.isNotBlank()) put("branch_name", branch.trim())
                put("is_scratch", mode == ThreadMode.Scratch)
                put("agent", agent)
                put("name", "")
            },
        )
        if (prep["ok"].bool() != true) error(prep["error"].str() ?: "prepare failed")
        val folder = prep["folder"].str() ?: error("no folder")
        val argv = prep["argv"].arr().orEmpty()
        val run = c.hc(
            "terminal.run",
            buildJsonObject {
                if (argv.isNotEmpty()) put("argv", kotlinx.serialization.json.JsonArray(argv))
                put("cwd", folder)
                put("keep", true)
                put("rm", false)
            },
        )
        val address = run["address"].str() ?: run["terminal"]["address"].str() ?: error("no terminal address")
        val core = c.state.value.localCoreId ?: error("offline")
        val spaceName = when (mode) {
            ThreadMode.Scratch -> "No project"
            else -> project?.name ?: folder.substringAfterLast('/')
        }
        var spaceId = ""
        val tabId = "tb" + hex32()
        repeat(6) { attempt ->
            val got = c.hc("doc.get", buildJsonObject { put("name", "herdr-app") })
            val version = got["version"].long() ?: 0
            val doc = got["value"].obj() ?: JsonObject(emptyMap())
            val spaces = doc["spaces"].arr().orEmpty().map { it.obj()!! }.toMutableList()
            val reuse = if (mode == ThreadMode.Local) spaces.indexOfFirst { it["folder"].str() == folder && it["machine"].str() == null } else -1
            val pane = buildJsonObject {
                put("id", "p" + hex32())
                put("type", "block")
                put("size", buildJsonObject { put("weight", 1.0) })
                put("content", buildJsonObject { put("terminal", address) })
            }
            val tab = buildJsonObject {
                put("id", tabId)
                put("name", "")
                put("active", true)
                put("root", buildJsonObject {
                    put("id", "p" + hex32())
                    put("type", "row")
                    put("children", kotlinx.serialization.json.JsonArray(listOf(pane)))
                })
            }
            fun deactivate(o: JsonObject): JsonObject = JsonObject(o + ("active" to kotlinx.serialization.json.JsonPrimitive(false)))
            val updated = spaces.map { sp ->
                val tabs = sp["tabs"].arr().orEmpty().map { deactivate(it.obj()!!) }
                JsonObject(deactivate(sp) + ("tabs" to kotlinx.serialization.json.JsonArray(tabs)))
            }.toMutableList()
            if (reuse >= 0) {
                val sp = updated[reuse]
                spaceId = sp["id"].str()!!
                updated[reuse] = JsonObject(
                    sp + ("active" to kotlinx.serialization.json.JsonPrimitive(true)) +
                        ("tabs" to kotlinx.serialization.json.JsonArray(sp["tabs"].arr().orEmpty() + tab)),
                )
            } else {
                spaceId = "sp" + hex32()
                updated += buildJsonObject {
                    put("id", spaceId)
                    put("name", spaceName)
                    put("folder", folder)
                    put("machine", null as String?)
                    put("active", true)
                    put("tabs", kotlinx.serialization.json.JsonArray(listOf(tab)))
                }
            }
            val value = JsonObject(doc + ("spaces" to kotlinx.serialization.json.JsonArray(updated)))
            val ok = runCatching {
                c.hc("doc.set", buildJsonObject {
                    put("name", "herdr-app")
                    put("value", value)
                    put("version", version)
                })
            }
            if (ok.isSuccess) {
                c.hc("terminal.label", buildJsonObject {
                    put("terminal", address)
                    put("labels", buildJsonObject {
                        put("herdr.space", spaceId)
                        put("herdr.tab", tabId)
                        put("herdr.seen", "1")
                        put("where", "space:$spaceId")
                    })
                })
                c.refreshDoc(core, null)
                return tabId
            }
            if (attempt == 5) throw ok.exceptionOrNull()!!
        }
        error("unreachable")
    }

    private fun hex32(): String {
        val b = ByteArray(16)
        java.security.SecureRandom().nextBytes(b)
        return b.joinToString("") { "%02x".format(it) }
    }

    /** Agents keepd knows how to launch, with availability on that machine. */
    suspend fun probeAgents(connId: String): List<Pair<String, Boolean>> {
        val c = conn(connId) ?: return emptyList()
        val res = runCatching { c.keep("env.probe_agents", JsonObject(emptyMap())) }.getOrNull() ?: return emptyList()
        val list = res["agents"].arr() ?: (res as? kotlinx.serialization.json.JsonArray)
        if (list != null) {
            return list.mapNotNull { a -> (a["id"].str() ?: a["agent"].str() ?: a.str())?.let { it to (a["available"].bool() ?: a["installed"].bool() ?: true) } }
        }
        return res.obj()?.mapNotNull { (k, v) -> k to (v.bool() ?: v["available"].bool() ?: v["installed"].bool() ?: true) }.orEmpty()
    }

    fun refreshAll() {
        for (c in conns.value.values) scope.launch { c.refreshKeep() }
    }
}
