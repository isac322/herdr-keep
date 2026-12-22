package io.github.isac322.keep.data

import android.net.ConnectivityManager
import android.util.Log
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.ui.BiometricGate
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException

data class MachineView(val entry: MachineEntry, val snap: ConnSnapshot)

private val disconnectedPeerStates = setOf("not_installed", "unreachable", "offline", "reconnecting", "disconnected")

internal fun keepPeerNeedsAttention(peer: JsonElement?): Boolean =
    peer["protocol_mismatch"].bool() == true || peer["error_code"].str() == "not_installed" ||
        peer["state"].str()?.let(disconnectedPeerStates::contains) == true

data class CoreRoute(
    val coreId: String,
    val connId: String,
    val peerAlias: String?,
    val machineName: String,
    val available: Boolean,
)

data class HubState(
    val machines: List<MachineView> = emptyList(),
    val sessions: List<Session> = emptyList(),
    /** Registered bindings, not merged across cores. */
    val projects: List<Project> = emptyList(),
    val cores: List<CoreRoute> = emptyList(),
    val gitByCore: Map<String, Map<String, GitInfo>> = emptyMap(),
) {
    val archived = sessions.filter { it.shelf == Shelf.Archived }.sortedByDescending { it.archivedAt ?: 0 }
}

data class FolderEntry(val name: String, val path: String, val isGit: Boolean)

data class FolderPage(
    val cwd: String,
    val isGit: Boolean,
    val entries: List<FolderEntry>,
    val hasMore: Boolean,
)

data class ProjectFavicon(val coreId: String, val path: String)

internal class HubMachineUnavailable : IllegalStateException()

internal enum class KeySwitchIssue { Locked, Offline, Unmanaged, Failed }

internal data class KeySwitchState(
    val pending: Set<String> = emptySet(),
    val issues: Map<String, KeySwitchIssue> = emptyMap(),
)

/**
 * The connection that carries a core's terminals, and the core's alias there. It depends on SSH
 * alone: if it followed herdr-keepd, a daemon restart would detach the open terminal.
 */
private fun terminalRoute(coreId: String, views: List<MachineView>): Pair<MachineView, String?> {
    var best: Pair<MachineView, String?>? = null
    var bestRank = -1
    for (view in views) {
        val snap = view.snap
        val direct = coreId == snap.localCoreId
        val alias = if (direct) null else snap.aliases[coreId] ?: continue
        val rank = (if (snap.status is ConnStatus.Online) 4 else 0) + (if (direct) 2 else 0) +
            (if (alias != null && snap.terminals.keys.any { it.startsWith("$alias/") }) 1 else 0)
        if (rank > bestRank) {
            best = view to alias
            bestRank = rank
        }
    }
    return checkNotNull(best) // Something reported the core.
}

/** All machine connections, merged into one session list. */
@OptIn(ExperimentalCoroutinesApi::class)
class Hub(private val store: Store, private val scope: CoroutineScope) {
    /** Kept by KeepApp's callback: inside one, [ConnectivityManager.getActiveNetwork] can still name the old network. */
    internal val network = MutableStateFlow(store.application.getSystemService(ConnectivityManager::class.java).activeNetwork)
    private val conns = MutableStateFlow<Map<String, MachineConn>>(emptyMap())
    private val faviconLock = Mutex()
    private val favicons = LinkedHashMap<ProjectFavicon, ByteArray>(16, 0.75f, true)
    private val faviconReads = mutableMapOf<ProjectFavicon, Deferred<ByteArray?>>()
    private var faviconBytes = 0
    private val _keySwitch = MutableStateFlow(KeySwitchState())
    internal val keySwitch = _keySwitch.asStateFlow()
    private val biometricGate = BiometricGate(
        store.application,
        scope,
        store.deviceKey::probe,
        onResumed = ::retryKeys,
        onUnlocked = ::retryKeys,
    )

    init {
        scope.launch { store.machines.collect { entries -> sync(entries) } }
        scope.launch(Dispatchers.IO) {
            store.retireUnusedLegacyKey()
            try {
                store.deviceKey.publicKeyOpenssh()
            } catch (_: CoreException.KeyUnavailable) {
                // Machines shows recovery instructions if Android can't create or open the key.
            }
        }
    }

    @Synchronized
    private fun sync(entries: List<MachineEntry>) {
        val cur = conns.value.toMutableMap()
        for (e in entries) {
            val existing = cur[e.id]
            if (existing == null || existing.entry != e) {
                existing?.stop()
                val c = MachineConn(
                    e, store, scope,
                    unlock = { biometricGate.unlock() },
                    onPinned = { fp -> store.upsertMachine(e.copy(pinnedHostKey = fp)) },
                    network = network,
                )
                cur[e.id] = c
                c.start()
            }
        }
        for (id in cur.keys - entries.map { it.id }.toSet()) cur.remove(id)?.stop()
        conns.value = cur
    }

    fun conn(id: String): MachineConn? = conns.value[id]

    fun verifyAll() = conns.value.values.forEach { it.verify() }

    internal fun retryKeys() = conns.value.values.forEach { it.retryKey() }

    internal fun unlockKey() {
        scope.launch { biometricGate.unlock(explicit = true) }
    }

    internal fun switchMachineKeys(ids: List<String>) {
        val current = _keySwitch.value
        if (current.pending.isNotEmpty() || ids.isEmpty()) return
        val pending = ids.toSet()
        val previousIssues = current.issues - pending
        if (!_keySwitch.compareAndSet(current, KeySwitchState(pending, previousIssues))) return
        scope.launch(Dispatchers.IO) {
            val issues = mutableMapOf<String, KeySwitchIssue>()
            var unlockTried = false
            try {
                for (id in pending) {
                    val conn = conns.value[id] ?: continue
                    while (true) {
                        try {
                            if (!conn.switchKey()) issues[id] = KeySwitchIssue.Offline
                            break
                        } catch (_: CoreException.KeyLocked) {
                            if (!unlockTried) {
                                unlockTried = true
                                if (biometricGate.unlock(explicit = true)) continue
                            }
                            issues[id] = KeySwitchIssue.Locked
                            break
                        } catch (_: CoreException.LegacyKeyUnmanaged) {
                            issues[id] = KeySwitchIssue.Unmanaged
                            break
                        } catch (e: Exception) {
                            if (e is CancellationException) throw e
                            Log.w("KeepHub", "Cannot switch an SSH key: ${e.javaClass.simpleName}")
                            issues[id] = KeySwitchIssue.Failed
                            break
                        }
                    }
                }
            } finally {
                _keySwitch.value = KeySwitchState(issues = previousIssues + issues)
            }
        }
    }

    /** The user removed the old key on the machine themselves. */
    internal fun confirmOldKeyRemoved(id: String) {
        val conn = conns.value[id] ?: return
        scope.launch(Dispatchers.IO) {
            try {
                conn.finishKeySwitch()
                _keySwitch.update { it.copy(issues = it.issues - id) }
            } catch (e: IOException) {
                // Not saved, so the cleanup stays pending.
                Log.w("KeepHub", "Cannot save the old key's removal: ${e.javaClass.simpleName}")
                _keySwitch.update { it.copy(issues = it.issues + (id to KeySwitchIssue.Failed)) }
            }
        }
    }

    val state: StateFlow<HubState> = conns.flatMapLatest { map ->
        if (map.isEmpty()) {
            flowOf(HubState())
        } else {
            combine(map.values.map { c -> c.state.map { MachineView(c.entry, it) } }) { views ->
                derive(views.toList())
            }
        }
    }.stateIn(scope, SharingStarted.Eagerly, HubState())

    /** [HubState.cores] are the routes to herdr-keepd; sessions name the one to their terminals. */
    internal fun derive(views: List<MachineView>): HubState {
        val preferred = linkedMapOf<String, Pair<CoreRoute, MachineView>>()
        for (view in views) {
            val snap = view.snap
            val online = (snap.status as? ConnStatus.Online)?.info?.keepd?.available == true
            val peers = snap.keepPeers.associateBy { it["core_id"].str() }
            for (coreId in snap.keep.keys) {
                val direct = coreId == snap.localCoreId
                val alias = snap.aliases[coreId]
                if (!direct && alias == null) continue
                val route = CoreRoute(coreId, view.entry.id, alias, snap.names[coreId] ?: alias ?: view.entry.label,
                    online && (direct || !keepPeerNeedsAttention(peers[coreId])))
                val previous = preferred[coreId]?.first
                if (previous == null || route.available && !previous.available ||
                    route.available == previous.available && direct && previous.peerAlias != null
                ) {
                    preferred[coreId] = route to view
                }
            }
        }

        val sessions = mutableListOf<Session>()
        val projects = mutableListOf<Project>()
        val gitByCore = mutableMapOf<String, Map<String, GitInfo>>()
        for ((route, view) in preferred.values) {
            val coreId = route.coreId
            val snap = view.snap
            val machine = snap.keep.getValue(coreId)
            val (link, linkAlias) = terminalRoute(coreId, views)
            val git = buildMap {
                for ((key, value) in machine["git_cache"].obj().orEmpty()) {
                    val info = parseGitInfo(value, key)
                    put(comparisonPath(key), info)
                    put(comparisonPath(info.cwd), info)
                    info.canonicalCwd?.let { put(comparisonPath(it), info) }
                }
            }
            gitByCore[coreId] = git
            val prs = buildMap {
                for (value in machine["pr_cache"].obj()?.values.orEmpty()) {
                    if (value["none"].bool() == true) continue
                    val root = value["root"].str() ?: continue
                    val branch = value["branch"].str() ?: continue
                    put(comparisonPath(root) to branch, parsePullRequest(value))
                }
            }
            val handoffs = machine["active_handoffs"].arr().orEmpty().mapNotNull { transfer ->
                val tab = transfer["srcTabId"].str() ?: return@mapNotNull null
                if (transfer["status"].str() in setOf("completed", "cancelled", "failed")) null else tab to transfer
            }.toMap()
            val scratchBase = machine["settings"]["scratchBaseDir"].str()
            val layouts = (link.snap.layouts[coreId] ?: snap.layouts[coreId]).orEmpty()
            val viewsById = machine["sessions"].obj().orEmpty()
            // Preserve the Herdr document order for desktop's stable sort ties.
            val orderedTabIds = sequence {
                yieldAll(layouts.keys)
                for (tabId in viewsById.keys) if (tabId !in layouts) yield(tabId)
            }
            for (tabId in orderedTabIds) {
                val view = viewsById[tabId].obj() ?: continue
                val session = parseSession(view, coreId, linkAlias, link.entry.id, route.machineName) ?: continue
                val layout = layouts[tabId]
                var liveCwd: String? = null
                var terminalTitle: String? = null
                if (!session.unloaded) {
                    for (pane in layout?.panes.orEmpty()) {
                        val terminal = link.snap.terminals[address(session, pane.terminal)] ?: continue
                        if (terminal.state == "finished") continue
                        liveCwd = liveCwd ?: terminal.cwd?.takeIf(String::isNotBlank)
                        terminalTitle = terminalTitle ?: (terminal.agentTitle ?: terminal.title)
                            ?.takeIf { it.isNotBlank() && it != pane.terminal && it != pane.terminal.substringAfterLast('/') }
                        if (liveCwd != null && terminalTitle != null) break
                    }
                }
                val cwd = session.cwd?.takeIf(String::isNotBlank) ?: liveCwd ?: layout?.spaceFolder
                val repo = gitAt(git, cwd) ?: gitAt(git, layout?.spaceFolder)
                val branch = session.branch?.takeIf(String::isNotBlank) ?: repo?.branch
                val root = repo?.root ?: cwd
                val handoff = handoffs[session.tabId]
                sessions += session.copy(
                    spaceId = layout?.spaceId ?: session.spaceId,
                    spaceName = layout?.spaceName,
                    spaceFolder = layout?.spaceFolder,
                    tabName = layout?.tabName,
                    cwd = cwd,
                    branch = branch,
                    isWorktree = repo?.isWorktree == true,
                    isScratch = session.isScratch || layout?.spaceName == "No project" ||
                        scratchFolder(cwd, scratchBase, repo) || scratchFolder(layout?.spaceFolder, scratchBase, repo),
                    branchPr = if (root != null && branch != null) prs[comparisonPath(root) to branch] else null,
                    terminalCount = layout?.panes?.size ?: 0,
                    terminalTitle = terminalTitle,
                    handoffTarget = handoff["targetMachine"].str() ?: session.handoffTarget,
                    handoffProgress = handoff?.let { it["stagePct"].long()?.toInt() ?: 0 },
                )
            }
            for (p in machine["projects"].obj()?.values.orEmpty()) {
                val folder = p["folder"].str()?.takeIf(String::isNotBlank) ?: continue
                if (scratchFolder(folder, scratchBase, gitAt(git, folder))) continue
                projects += Project(
                    key = p["key"].str() ?: folder,
                    name = p["name"].str().orEmpty().ifBlank { folderLeaf(folder) },
                    folder = folder,
                    color = parseColor(p["color"].str()),
                    coreId = coreId,
                    connId = route.connId,
                    peerAlias = route.peerAlias,
                    machineName = route.machineName,
                    customName = p["customName"].bool() == true,
                    customColor = p["customColor"].bool() == true,
                    faviconPath = p["faviconPath"].str()?.takeIf(String::isNotBlank),
                    icon = p["icon"].str()?.takeIf(String::isNotBlank),
                    updatedAt = p["updatedAt"].long() ?: p["createdAt"].long() ?: 0,
                )
            }
        }
        return HubState(views, sessions, projects, cores = preferred.values.map { it.first }, gitByCore = gitByCore)
    }

    // --- lookups ----------------------------------------------------------------

    fun layoutOf(s: Session): TabLayout? = conn(s.connId)?.state?.value?.layouts?.get(s.coreId)?.get(s.tabId)

    /** Address of a terminal on the session's machine as the phone's core sees it. */
    fun address(s: Session, terminal: String): String =
        if (s.peerAlias != null && !terminal.contains('/')) "${s.peerAlias}/$terminal" else terminal

    fun terminal(s: Session, terminal: String): TermRecord? =
        conn(s.connId)?.state?.value?.terminals?.get(address(s, terminal))

    fun projectFor(s: Session, projects: List<Project>): Project? =
        ProjectBindings(projects, state.value.gitByCore, store.settings.value.sidebarProjectGroupingMode)
            .forSession(s)?.binding

    private fun route(coreId: String): CoreRoute? = state.value.cores.firstOrNull { it.coreId == coreId }

    private fun machineSettings(s: Session): JsonElement? {
        val connId = route(s.coreId)?.connId ?: s.connId
        return conn(connId)?.state?.value?.keep?.get(s.coreId)?.get("settings")
    }

    fun snoozePresets(s: Session): JsonArray? = machineSettings(s)["snoozePresets"].arr()

    private fun shouldResume(s: Session, restoring: Boolean = false): Boolean =
        machineSettings(s)["autoResumeOnUnsettle"].bool() != false &&
            (s.unloaded || restoring && layoutOf(s) == null)

    private suspend fun projectCall(coreId: String, method: String, extra: JsonObjectBuilder.() -> Unit): JsonElement {
        val machine = route(coreId)?.takeIf { it.available } ?: throw HubMachineUnavailable()
        val c = conn(machine.connId) ?: throw HubMachineUnavailable()
        return c.keep(method, buildJsonObject {
            put("target_core", coreId)
            extra()
        })
    }

    suspend fun listFolders(coreId: String, path: String, query: String, offset: Int): FolderPage {
        val result = projectCall(coreId, "fs.dirs") {
            put("path", path)
            put("query", query)
            put("offset", offset)
            put("limit", 60)
        }
        result["error"].str()?.let { error(it) }
        return FolderPage(
            cwd = result["cwd"].str() ?: path,
            isGit = result["isGit"].bool() == true,
            entries = result["dirs"].arr().orEmpty().mapNotNull { entry ->
                val folder = entry["path"].str() ?: return@mapNotNull null
                FolderEntry(entry["name"].str() ?: folderLeaf(folder), folder, entry["isGit"].bool() == true)
            },
            hasMore = result["hasMore"].bool() == true,
        )
    }

    suspend fun addProject(coreId: String, folder: String): Boolean {
        val result = projectCall(coreId, "project.upsert") {
            put("folder", folder)
            put("allow_home_git", true)
        }
        return result["skipped"].bool() != true
    }

    suspend fun renameProject(project: Project, name: String) = projectCall(project.coreId, "project.rename") {
        put("key", project.key)
        put("name", name)
    }

    suspend fun favicon(key: ProjectFavicon, fetch: Boolean = true): ByteArray? {
        val read = faviconLock.withLock {
            favicons[key]?.let { return it }
            if (!fetch) return null
            faviconReads.getOrPut(key) {
                scope.async {
                    try {
                        val hex = projectCall(key.coreId, "project.read_favicon") { put("rel_path", key.path) }["hex"].str()
                        val bytes = if (hex != null && hex.length in 2..1_048_576) {
                            runCatching { hex.hexToByteArray() }.getOrNull()
                        } else null
                        if (bytes != null) {
                            faviconLock.withLock {
                                favicons[key] = bytes
                                faviconBytes += bytes.size
                                val oldest = favicons.entries.iterator()
                                while (faviconBytes > 4 * 1024 * 1024 && oldest.hasNext()) {
                                    faviconBytes -= oldest.next().value.size
                                    oldest.remove()
                                }
                            }
                        }
                        bytes
                    } finally {
                        faviconLock.withLock { faviconReads.remove(key) }
                    }
                }
            }
        }
        return read.await()
    }

    // --- actions ----------------------------------------------------------------

    private suspend fun call(s: Session, method: String, extra: JsonObjectBuilder.() -> Unit = {}): JsonElement =
        projectCall(s.coreId, method) {
            put("tab_id", s.tabId)
            extra()
        }

    suspend fun pin(s: Session, pinned: Boolean) = call(s, "session.pin") {
        put("pinned", pinned)
        if (pinned && shouldResume(s)) put("resume_if_unloaded", true)
    }
    suspend fun snooze(s: Session, untilMs: Long) = call(s, "session.snooze") { put("until_ms", untilMs) }
    suspend fun wake(s: Session) = call(s, "session.wake") {
        if (shouldResume(s)) put("resume_if_unloaded", true)
    }
    suspend fun settle(s: Session, killChildren: Boolean? = null) = call(s, "session.settle") {
        put("settled", true)
        put("reason", "manual")
        killChildren?.let { put("cascade", if (it) "kill_children" else "keep_children") }
    }
    suspend fun unsettle(s: Session) = call(s, "session.settle") {
        put("settled", false)
        if (shouldResume(s)) put("resume_if_unloaded", true)
    }
    suspend fun archive(s: Session) = call(s, "session.archive") { put("archived", true) }
    suspend fun restore(s: Session) = call(s, "session.archive") {
        put("archived", false)
        if (shouldResume(s, restoring = true)) put("resume_if_unloaded", true)
    }
    suspend fun delete(s: Session) = call(s, "session.delete")
    suspend fun awaitChildren(s: Session, awaiting: Boolean) = call(s, "session.await_children") { put("awaiting", awaiting) }
    suspend fun markUnread(s: Session) = call(s, "session.mark_unread")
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
        coreId: String? = project?.coreId,
    ): String {
        val c = conn(connId) ?: throw HubMachineUnavailable()
        val core = coreId ?: c.state.value.localCoreId ?: throw HubMachineUnavailable()
        val alias = peerAlias(c, core)
        val prep = c.keep(
            "workspace.prepare_thread",
            buildJsonObject {
                put("target_core", core)
                put("folder", if (mode == ThreadMode.Scratch) "" else project?.folder.orEmpty())
                if (mode != ThreadMode.Scratch) put("worktree_mode", mode.wire)
                if (branch.isNotBlank()) put("branch_name", branch.trim())
                put("is_scratch", mode == ThreadMode.Scratch)
                put("agent", agent)
                put("name", "")
            },
        )
        if (prep["ok"].bool() != true) throw prep["error"].str()?.let(::IllegalStateException) ?: NewThreadFailure(NewThreadFailure.Step.Prepare)
        val folder = prep["folder"].str() ?: throw NewThreadFailure(NewThreadFailure.Step.Folder)
        val argv = prep["argv"].arr().orEmpty()
        val run = c.hc(
            "terminal.run",
            buildJsonObject {
                alias?.let { put("on", it) }
                if (argv.isNotEmpty()) put("argv", JsonArray(argv))
                put("cwd", folder)
                put("keep", true)
                put("rm", false)
            },
        )
        val address = run["address"].str() ?: run["terminal"]["address"].str() ?: throw NewThreadFailure(NewThreadFailure.Step.Terminal)
        val localAddress = alias?.let { address.removePrefix("$it/") } ?: address
        val spaceName = when (mode) {
            ThreadMode.Scratch -> "No project" // Herdr's persisted scratch identity, not UI copy.
            else -> project?.name ?: folderLeaf(folder)
        }
        val tabId = "tb" + hex32()
        repeat(6) { attempt ->
            val got = c.hc("doc.get", buildJsonObject {
                alias?.let { put("on", it) }
                put("name", "herdr-app")
            })
            val version = got["version"].long() ?: 0
            val doc = got["value"].obj() ?: JsonObject(emptyMap())
            val spaces = doc["spaces"].arr().orEmpty().map { it.obj()!! }.toMutableList()
            val reuse = if (mode == ThreadMode.Local) spaces.indexOfFirst { it["folder"].str() == folder && it["machine"].str() == null } else -1
            val pane = buildJsonObject {
                put("id", "p" + hex32())
                put("type", "block")
                put("size", buildJsonObject { put("weight", 1.0) })
                put("content", buildJsonObject { put("terminal", localAddress) })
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
            val spaceId: String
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
                    alias?.let { put("on", it) }
                    put("name", "herdr-app")
                    put("value", value)
                    put("version", version)
                })
            }
            if (ok.isSuccess) {
                c.hc("terminal.label", buildJsonObject {
                    alias?.let { put("on", it) }
                    put("terminal", localAddress)
                    put("labels", buildJsonObject {
                        put("herdr.space", spaceId)
                        put("herdr.tab", tabId)
                        put("herdr.seen", "1")
                        put("where", "space:$spaceId")
                    })
                })
                c.refreshDoc(core, alias)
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

    private fun peerAlias(c: MachineConn, coreId: String): String? {
        val snap = c.state.value
        if (coreId == snap.localCoreId) return null
        return snap.aliases[coreId] ?: throw HubMachineUnavailable()
    }

    /** Agents keepd knows how to launch, with availability on the requested core. */
    suspend fun probeAgents(connId: String, coreId: String? = null): List<Pair<String, Boolean>> {
        val c = conn(connId) ?: return emptyList()
        val res = runCatching {
            c.keep("env.probe_agents", buildJsonObject { coreId?.let { put("target_core", it) } })
        }.getOrNull() ?: return emptyList()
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

internal const val SCRATCH_PROJECT_KEY = "__no_project__"

data class UnifiedProject(
    val key: String,
    val name: String,
    val bindings: List<Project>,
    val remoteSlug: String?,
    val color: Long?,
    val icon: String?,
    val favicon: ProjectFavicon?,
    val updatedAt: Long,
    val hostCount: Int,
) {
    val isScratch get() = key == SCRATCH_PROJECT_KEY
}

data class ProjectCatalog(
    val projects: List<UnifiedProject>,
    val projectKeyBySession: Map<String, String>,
    val aliases: Map<String, String>,
) {
    /** The order of the by-project view, as on desktop. */
    val byActivity = projects.sortedByDescending { it.updatedAt }
}

private fun comparisonPath(path: String): String {
    val clean = path.replace('\\', '/').trimEnd('/').ifEmpty { if (path.isEmpty()) "" else "/" }
    return if (clean.length > 1 && clean[1] == ':') clean.lowercase() else clean
}

private fun folderLeaf(path: String): String = path.replace('\\', '/').trimEnd('/').substringAfterLast('/')

private fun gitAt(git: Map<String, GitInfo>?, path: String?): GitInfo? = path?.takeIf(String::isNotBlank)
    ?.let { git?.get(comparisonPath(it)) }

private val homeFolder = Regex("(?:[a-z]:)?/(?:Users|home|var/home)/[^/]+|/root", RegexOption.IGNORE_CASE)
private val homePrefix = Regex("^(?:${homeFolder.pattern})(?=/|$)", RegexOption.IGNORE_CASE)
private val scratchSegment = Regex("(?:^|/)\\.(?:herdr|keep)/scratch(?:/|$)")

private fun scratchFolder(path: String?, configuredBase: String?, git: GitInfo?): Boolean {
    val norm = comparisonPath(path.orEmpty())
    if (scratchSegment.containsMatchIn(norm)) return true
    if (homeFolder.matches(norm) && git?.isGit != true && git?.commonDir == null) return true
    if (configuredBase.isNullOrBlank()) return false
    val configured = comparisonPath(configuredBase)
    val prefix = if (configured.startsWith("~/")) {
        val home = homePrefix.find(norm)?.value ?: return false
        home + configured.drop(1)
    } else configured
    return norm == prefix || norm.startsWith("$prefix/")
}

private data class ProjectCandidate(
    val localKey: String,
    val binding: Project,
    val git: GitInfo?,
)

private class ProjectBindings(
    projects: List<Project>,
    private val gitByCore: Map<String, Map<String, GitInfo>>,
    private val mode: String,
) {
    private val byCore = projects.groupBy { it.coreId }

    private fun localKey(core: String, root: String, git: GitInfo?, space: String?): String = when {
        mode == "separate" && space != null -> "space:$core:$space"
        mode == "repository" && git?.commonDir != null -> "repo:$core:${comparisonPath(git.commonDir)}"
        else -> "path:$core:${comparisonPath(root)}"
    }

    fun forSession(session: Session): ProjectCandidate? {
        val core = session.coreId
        if (session.isScratch) {
            return ProjectCandidate(SCRATCH_PROJECT_KEY, Project(
                SCRATCH_PROJECT_KEY, "", "", null, core, session.connId, session.peerAlias, session.machineName,
                isScratch = true, registered = false,
            ), null)
        }
        val git = gitByCore[core]
        val folder = session.spaceFolder?.takeIf(String::isNotBlank) ?: session.cwd
        val info = gitAt(git, folder) ?: gitAt(git, session.cwd)
        val root = info?.root ?: info?.canonicalCwd ?: folder
        val exact = comparisonPath(info?.canonicalCwd ?: folder.orEmpty())
        val common = info?.commonDir?.let(::comparisonPath)
        // A checkout can have several paths, but an unrelated parent directory or a matching
        // display name does not make it the same project.
        val eligible = byCore[core].orEmpty()
        val registered = eligible.firstOrNull { comparisonPath(it.folder) == exact }
            ?: eligible.firstOrNull { candidate ->
                val gi = gitAt(git, candidate.folder)
                comparisonPath(gi?.canonicalCwd ?: candidate.folder) == exact ||
                    comparisonPath(candidate.folder) == comparisonPath(root.orEmpty()) ||
                    (mode == "repository" && common != null && common == gi?.commonDir?.let(::comparisonPath))
            }
        val mainRoot = info?.commonDir?.takeIf { mode == "repository" && it.endsWith("/.git") }?.removeSuffix("/.git")
        val place = when (mode) {
            "separate" -> info?.canonicalCwd ?: folder
            "repository" -> mainRoot ?: root
            else -> root
        } ?: registered?.folder ?: ""
        val id = localKey(core, root ?: session.spaceId ?: session.tabId, info, session.spaceId ?: session.tabId)
        val name = registered?.takeIf { it.customName }?.name
            ?: mainRoot?.takeIf { info?.isWorktree == true }?.let(::folderLeaf)
            ?: session.spaceName?.takeIf(String::isNotBlank)
            ?: registered?.name
            ?: folderLeaf(place)
        if (place.isBlank() && name.isBlank()) return null
        val binding = registered?.copy(folder = place, name = name) ?: Project(
            id, name, place, null, core, session.connId, session.peerAlias, session.machineName, registered = false,
        )
        return ProjectCandidate(id, binding, info ?: registered?.let { gitAt(git, it.folder) })
    }

    fun forRegistered(project: Project): ProjectCandidate {
        val git = gitAt(gitByCore[project.coreId], project.folder)
        val root = git?.root ?: git?.canonicalCwd ?: project.folder
        val local = if (mode == "separate") "project:${project.coreId}:${project.key}" else localKey(project.coreId, root, git, null)
        return ProjectCandidate(local, project, git)
    }
}

/** Desktop grouping, with Core IDs (never names or aliases) as the checkout namespace. */
fun buildProjectCatalog(state: HubState, mode: String): ProjectCatalog {
    val resolver = ProjectBindings(state.projects, state.gitByCore, mode)
    val projects = linkedMapOf<String, MutableList<ProjectCandidate>>()
    val threadKeys = mutableMapOf<String, String>()
    val aliases = mutableMapOf<String, String>()
    val activityByProject = mutableMapOf<String, Long>()
    val usedRegistrations = hashSetOf<Pair<String, String>>()
    fun idOf(candidate: ProjectCandidate): String =
        if (mode == "separate") candidate.localKey
        else candidate.git?.repoIdentity?.let { "remote:$it" } ?: candidate.localKey
    fun add(candidate: ProjectCandidate, id: String) {
        val binding = candidate.binding
        val entries = projects.getOrPut(id) { mutableListOf() }
        val index = entries.indexOfFirst {
            it.binding.coreId == binding.coreId && comparisonPath(it.binding.folder) == comparisonPath(binding.folder)
        }
        if (index < 0) entries += candidate
        else if (!entries[index].binding.registered && binding.registered) entries[index] = candidate
        aliases[candidate.localKey] = id
        if (binding.registered) {
            val registration = binding.coreId to binding.key
            usedRegistrations += registration
            aliases.putIfAbsent("project:${binding.coreId}:${binding.key}", id)
        }
    }
    for (session in state.sessions) {
        if (session.shelf == Shelf.Archived) continue
        val candidate = resolver.forSession(session) ?: continue
        val id = idOf(candidate)
        threadKeys[session.key] = id
        val lastActive = session.lastActivityAt.takeIf { it != 0L } ?: session.updatedAt
        activityByProject[id] = maxOf(lastActive, activityByProject[id] ?: 0L)
        add(candidate, id)
    }
    for (project in state.projects) {
        if ((project.coreId to project.key) in usedRegistrations) continue
        val candidate = resolver.forRegistered(project)
        add(candidate, idOf(candidate))
    }
    for (session in state.archived) {
        val candidate = resolver.forSession(session) ?: continue
        threadKeys[session.key] = idOf(candidate)
    }
    val unified = projects.map { (key, group) ->
        val candidates = group.sortedWith(compareBy<ProjectCandidate> { it.binding.peerAlias != null }
            .thenBy { it.binding.machineName.lowercase() }.thenBy { it.binding.folder })
        val bindings = candidates.map { it.binding }
        val name = bindings.firstOrNull { it.customName }?.name ?: bindings.first().name
        val color = bindings.firstOrNull { it.customColor && it.color != null }?.color
            ?: bindings.firstNotNullOfOrNull { it.color }
        val favicon = bindings.firstNotNullOfOrNull { binding ->
            binding.faviconPath?.let { path -> ProjectFavicon(binding.coreId, path) }
        }
        UnifiedProject(
            key, name, bindings, candidates.firstNotNullOfOrNull { it.git?.remoteSlug }, color,
            bindings.firstNotNullOfOrNull { it.icon }, favicon,
            maxOf(bindings.maxOf { it.updatedAt }, activityByProject[key] ?: 0L),
            bindings.mapTo(hashSetOf()) { it.coreId }.size,
        )
    }
    return ProjectCatalog(unified, threadKeys, aliases)
}

/** A new-thread step failed without a daemon message; the UI shows localized copy. */
class NewThreadFailure(val step: Step) : Exception("new thread: $step") {
    enum class Step { Prepare, Folder, Terminal }
}
