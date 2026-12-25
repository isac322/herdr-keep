package io.github.isac322.keep.data

import android.net.ConnectivityManager
import android.util.Log
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.CoreRoute
import io.github.isac322.keep.core.FolderPage
import io.github.isac322.keep.core.HubView
import io.github.isac322.keep.core.Launch
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.MachineInput
import io.github.isac322.keep.core.NewThread
import io.github.isac322.keep.core.Project
import io.github.isac322.keep.core.ProjectFavicon
import io.github.isac322.keep.core.Session
import io.github.isac322.keep.core.SessionCommand
import io.github.isac322.keep.core.defaultAgents
import io.github.isac322.keep.core.deriveHub
import io.github.isac322.keep.core.rememberLaunch
import io.github.isac322.keep.core.undoLaunch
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
import kotlinx.coroutines.flow.scan
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

data class MachineView(
    val entry: MachineEntry,
    val snap: ConnSnapshot,
    /** Known once it was connected. */
    val localCoreId: String?,
)

/** All machines at one moment. The core derives everything but [machines] in [view]. */
data class HubState(
    val machines: List<MachineView> = emptyList(),
    val view: HubView = checkNotNull(deriveHub(null, emptyList())),
    val sessions: List<Session> = view.sessions(),
    /** Registered bindings, not merged across cores. */
    val projects: List<Project> = view.projects(),
    /** The routes to herdr-keepd; sessions name the one to their terminals. */
    val cores: List<CoreRoute> = view.cores(),
)

internal class HubMachineUnavailable : IllegalStateException()

internal enum class KeySwitchIssue { Locked, Offline, Unmanaged, Failed }

internal data class KeySwitchState(
    val pending: Set<String> = emptySet(),
    val issues: Map<String, KeySwitchIssue> = emptyMap(),
)

/** A thread that was started here. [launch] was remembered for it, and [before] is what was remembered until then. */
internal class StartedThread(
    val coreId: String, val tabId: String, val launch: Launch, val before: List<Launch>,
    /** The thread that was open. */
    val from: String?,
) {
    val key get() = "$coreId/$tabId"
}

/** Deleting a thread right after its start. */
internal class StartCancel(val key: String, val done: Boolean, val error: Exception? = null)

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
            flowOf(emptyList())
        } else {
            combine(map.values.flatMap { listOf(it.state, it.changes) }) { map.values.map { it to it.state.value } }
        }
    }.scan(HubState(), ::next).stateIn(scope, SharingStarted.Eagerly, HubState())

    private fun next(previous: HubState, conns: List<Pair<MachineConn, ConnSnapshot>>): HubState {
        val machines = conns.map { (c, snap) -> MachineView(c.entry, snap, c.reported.localCoreId()) }
        val view = deriveHub(previous.view, conns.map { (c, snap) ->
            val online = snap.status as? ConnStatus.Online
            MachineInput(c.id, c.entry.label, online != null, online?.info?.keepd?.available == true, c.reported)
        })
        return if (view == null) previous.copy(machines = machines) else HubState(machines, view)
    }

    /** Runs [block] on the connection to the herdr-keepd that knows [coreId]. */
    private suspend fun <T> on(coreId: String, block: suspend (Machine) -> T): T {
        val route = state.value.cores.firstOrNull { it.coreId == coreId && it.available } ?: throw HubMachineUnavailable()
        val c = conn(route.connId) ?: throw HubMachineUnavailable()
        return c.use(block)
    }

    suspend fun listFolders(coreId: String, path: String, query: String, offset: Int): FolderPage =
        on(coreId) { it.listFolders(coreId, path, query, offset) }

    suspend fun addProject(coreId: String, folder: String): Boolean = on(coreId) { it.addProject(coreId, folder) }

    suspend fun renameProject(project: Project, name: String) =
        on(project.coreId) { it.renameProject(project.coreId, project.key, name) }

    suspend fun favicon(key: ProjectFavicon, fetch: Boolean = true): ByteArray? {
        val read = faviconLock.withLock {
            favicons[key]?.let { return it }
            if (!fetch) return null
            faviconReads.getOrPut(key) {
                scope.async {
                    try {
                        val bytes = on(key.coreId) { it.readFavicon(key.coreId, key.path) }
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

    suspend fun run(s: Session, command: SessionCommand) =
        on(s.coreId) { it.runSession(state.value.view, s, command) }

    suspend fun preview(s: Session): List<String> = on(s.coreId) { it.preview(s.coreId, s.tabId) }

    /** Returns the new tab id. */
    suspend fun newThread(connId: String, thread: NewThread): String =
        (conn(connId) ?: throw HubMachineUnavailable()).use { it.newThread(thread) }

    // The offer to take a start back, and taking it back, outlive the activity.
    internal val started = MutableStateFlow<StartedThread?>(null)
    internal val startCancel = MutableStateFlow<StartCancel?>(null)

    /** Starts a thread, remembers its settings for the next one, and offers to take it back. */
    internal suspend fun startThread(connId: String, thread: NewThread, from: String?): StartedThread {
        val tab = newThread(connId, thread)
        val before = store.settings.value.coreLaunches
        val launch = Launch(thread.coreId, thread.folder, thread.agent, thread.mode, System.currentTimeMillis())
        saveLaunches { rememberLaunch(it, launch) }
        return StartedThread(thread.coreId, tab, launch, before, from).also { started.value = it }
    }

    internal fun cancelStart(start: StartedThread) {
        startCancel.value = StartCancel(start.key, done = false)
        scope.launch {
            val error = try {
                on(start.coreId) { it.deleteThread(start.coreId, start.tabId) }
                saveLaunches { undoLaunch(it, start.launch, start.before) }
                null
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                failure
            }
            startCancel.value = StartCancel(start.key, done = true, error)
        }
    }

    /** The thread itself does not depend on this, so a full disk must not look like a failed start. */
    private fun saveLaunches(change: (List<Launch>) -> List<Launch>) {
        try {
            store.updateSettings { it.withLaunches(change(it.coreLaunches)) }
        } catch (e: IOException) {
            Log.w("KeepHub", "Cannot save what a thread was started with: ${e.message}")
        }
    }

    /** What [probeAgents] last found on each core, to show while it asks again. */
    internal val agents = ConcurrentHashMap<String, List<String>>()

    /** The agents a new thread can run on this core. */
    suspend fun probeAgents(connId: String, coreId: String): List<String> = try {
        conn(connId)?.use { it.probeAgents(coreId) }?.also { agents[coreId] = it }
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: IllegalStateException) {
        null // It went offline.
    } ?: agents[coreId] ?: defaultAgents()
}
