package io.github.isac322.keep.data

import android.net.Network
import android.os.SystemClock
import android.util.Log
import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.MachineConfig
import io.github.isac322.keep.core.MachineListener
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.concurrent.atomic.AtomicBoolean

sealed interface ConnStatus {
    data object Idle : ConnStatus
    data object Connecting : ConnStatus
    /** [generation] tells apart two connections that report the same [info]. */
    data class Online(val info: ConnectInfo, val generation: Int = 0) : ConnStatus
    data class NeedsHostKey(val fingerprint: String) : ConnStatus
    data class HostKeyChanged(val expected: String, val actual: String) : ConnStatus
    data object KeyLocked : ConnStatus
    data object KeyUnavailable : ConnStatus
    data class Failed(val message: String, val retryAtMs: Long?) : ConnStatus
}

/** Everything one SSH connection knows. */
data class ConnSnapshot(
    val status: ConnStatus = ConnStatus.Idle,
    /** The machine may still accept the pre-upgrade key, even if this login used the device key. */
    val usesLegacyKey: Boolean = false,
    val localCoreId: String? = null,
    /** core id → keepd machine snapshot. */
    val keep: Map<String, JsonObject> = emptyMap(),
    /** core id → peer alias (null for the hub itself). */
    val aliases: Map<String, String?> = emptyMap(),
    /** core id → display name. */
    val names: Map<String, String> = emptyMap(),
    /** hc terminal address (as seen from this core) → record. */
    val terminals: Map<String, TermRecord> = emptyMap(),
    /** core id → herdr-app doc layouts by tab id. */
    val layouts: Map<String, Map<String, TabLayout>> = emptyMap(),
    /** Raw herdr-app doc (value + version) per core, for edits. */
    val docs: Map<String, Pair<JsonElement?, Long>> = emptyMap(),
    /** keepd `state.snapshot` peer status records. */
    val keepPeers: List<JsonObject> = emptyList(),
)

private const val KEEP_RETRY_MAX_MS = 30_000L
private const val KEEP_IDLE_RETRY_MS = 5 * 60_000L

/**
 * How long to wait before looking for herdr-keepd again on a connected machine.
 * One that was [seen] is probably restarting. A machine that never had it is only
 * checked now and then, in case it gets installed.
 */
internal fun keepRetryDelayMs(attempt: Int, seen: Boolean, missing: Boolean): Long {
    if (missing && !seen) return KEEP_IDLE_RETRY_MS
    return (1_000L shl attempt.coerceAtMost(10)).coerceAtMost(if (seen && !missing) KEEP_RETRY_MAX_MS else KEEP_IDLE_RETRY_MS)
}

class MachineConn(
    val entry: MachineEntry,
    private val store: Store,
    private val scope: CoroutineScope,
    private val unlock: suspend () -> Boolean,
    private val onPinned: (String) -> Unit,
    /** The phone's default network; null while it has none. */
    private val network: StateFlow<Network?> = MutableStateFlow(null),
    private val newMachine: (MachineConfig, MachineListener) -> Machine = ::Machine,
) {
    val id get() = entry.id
    private val _state = MutableStateFlow(ConnSnapshot(usesLegacyKey = store.needsKeySwitch(entry.id)))
    val state: StateFlow<ConnSnapshot> = _state.asStateFlow()

    @Volatile var machine: Machine? = null
        private set
    private var loop: Job? = null
    /** Every connection that is open or being opened. Guarded by itself. */
    private val links = mutableSetOf<Link>()
    private val inbox = Channel<() -> Unit>(Channel.UNLIMITED)
    private var refreshJob: Job? = null
    private var keepSeq = HashMap<String, Long>()
    @Volatile private var wanted = false
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val keepWake = Channel<Unit>(Channel.CONFLATED)
    private var keepSeen = false
    private var generation = 0
    private val keyRetry = MutableStateFlow(0L)

    init {
        scope.launch { for (f in inbox) runCatching(f).onFailure { Log.w(TAG, "Cannot apply an event: ${it.javaClass.simpleName}") } }
    }

    fun start() {
        wanted = true
        if (loop?.isActive == true) {
            wake.trySend(Unit)
            return
        }
        loop = scope.launch { runLoop() }
    }

    fun stop() {
        wanted = false
        loop?.cancel()
        loop = null
        machine = null
        synchronized(links) { links.toList() }.forEach(::close)
        inbox.close()
        _state.update { it.copy(status = ConnStatus.Idle) }
    }

    /** Reconnect now if the loop is waiting out a backoff. */
    fun kick() {
        if (wanted) start()
    }

    /**
     * After a network change or coming back to the foreground: an online
     * connection must answer quickly or it is dropped and redialed at once;
     * an offline one skips its backoff. The same goes for herdr-keepd on a live
     * connection.
     */
    fun verify() {
        val m = machine
        if (m == null) {
            if (_state.value.status != ConnStatus.KeyLocked && _state.value.status != ConnStatus.KeyUnavailable) kick()
            return
        }
        if ((_state.value.status as? ConnStatus.Online)?.info?.keepd?.available == false) keepWake.trySend(Unit)
        scope.launch { m.ping(4_000u) }
    }

    /** Retry after an activity resumes or a user unlocks the device key. */
    internal fun retryKey() {
        if (_state.value.status == ConnStatus.KeyLocked || _state.value.status == ConnStatus.KeyUnavailable) {
            keyRetry.update { it + 1 }
        }
    }

    /** Keep the live SSH session while the core verifies and installs the new identity. */
    internal suspend fun switchKey(): Boolean {
        if (!_state.value.usesLegacyKey) return true
        val live = machine ?: return false
        store.deviceKey.probe()
        val oldKey = store.beginKeySwitch(entry) ?: return true
        hold(live).use { live.switchKey(store.deviceKey, oldKey) }
        finishKeySwitch()
        return true
    }

    /** Also the user's word that they removed the old key themselves. */
    internal fun finishKeySwitch() {
        store.finishKeySwitch(entry)
        _state.update { it.copy(usesLegacyKey = false) }
    }

    fun acceptHostKey(fp: String) {
        onPinned(fp)
    }

    private suspend fun runLoop() {
        var backoff = 1_000L
        while (wanted) {
            _state.update { it.copy(status = ConnStatus.Connecting) }
            try {
                serve()
                backoff = 1_000L
            } catch (e: CoreException.HostKeyUnknown) {
                _state.update { it.copy(status = ConnStatus.NeedsHostKey(e.fingerprint)) }
                wanted = false
                return
            } catch (e: CoreException.HostKeyMismatch) {
                _state.update { it.copy(status = ConnStatus.HostKeyChanged(e.expected, e.actual)) }
                wanted = false
                return
            } catch (_: CoreException.KeyLocked) {
                val retry = keyRetry.value
                _state.update { it.copy(status = ConnStatus.KeyLocked) }
                if (!unlock()) keyRetry.first { it != retry }
            } catch (_: CoreException.KeyUnavailable) {
                val retry = keyRetry.value
                _state.update { it.copy(status = ConnStatus.KeyUnavailable) }
                keyRetry.first { it != retry }
            } catch (e: CoreException) {
                _state.update { it.copy(status = ConnStatus.Failed(friendly(e), System.currentTimeMillis() + backoff)) }
                Log.w(TAG, "Cannot connect: ${e.javaClass.simpleName}")
                withTimeoutOrNull(backoff) { wake.receive() }
                backoff = (backoff * 2).coerceAtMost(30_000L)
            }
        }
    }

    /** A new connection, or none: it is closed if this fails or is cancelled. */
    private suspend fun dial(): Link {
        val link = Link()
        synchronized(links) { links += link }
        var opened = false
        try {
            val legacy = withContext(Dispatchers.IO) {
                store.deviceKey.probe()
                store.legacyPrivateKey()
            }
            val info = link.machine.connect(store.deviceKey, legacy)
            link.info = info
            link.usesLegacyKey = withContext(Dispatchers.IO) {
                runCatching { store.noteConnectionKey(entry, info.usedLegacyKey) }
                    .onFailure { Log.w(TAG, "Cannot save SSH key migration progress: ${it.javaClass.simpleName}") }
                    .getOrElse { info.usedLegacyKey || store.needsKeySwitch(entry.id) }
            }
            opened = true
            return link
        } finally {
            if (!opened) close(link)
        }
    }

    /**
     * Keep the connection behind [m] open until the result is closed, also after the phone moved
     * to another one. Losing the connection or removing the machine still closes it.
     */
    internal fun hold(m: Machine): AutoCloseable {
        val link = synchronized(links) { links.find { it.machine === m }?.also { it.holders++ } }
        val held = AtomicBoolean(link != null)
        return AutoCloseable { if (held.getAndSet(false)) release(link!!) }
    }

    private fun release(link: Link) {
        // One step, so that hold() cannot pick up a link that is about to close.
        if (synchronized(links) { --link.holders == 0 && links.remove(link) }) disconnect(link)
    }

    private fun close(link: Link) {
        if (synchronized(links) { links.remove(link) }) disconnect(link)
    }

    private fun disconnect(link: Link) {
        scope.launch { link.machine.disconnect() }
    }

    /** Connect and stay online until the connection is lost, moving to a new one when the phone changes networks. */
    private suspend fun serve() {
        var link = dial()
        publish(link)
        while (true) {
            val next = coroutineScope {
                val updates = launch {
                    launch { refreshDoc(link.info.coreId, null) }
                    followKeep(link.machine, link.info.keepd, link.events.keepClosed)
                }
                replacement(link).also { updates.cancel() }
            } ?: break
            Log.i(TAG, "Moved to another network")
            link.events.retired = true
            publish(next)
            release(link) // Terminals hold it until they are attached to the new one.
            link = next
        }
        Log.i(TAG, "Disconnected")
        machine = null
        close(link)
        _state.update { it.copy(status = ConnStatus.Connecting) }
        delay(300)
    }

    private fun publish(link: Link) {
        machine = link.machine
        generation++
        _state.update {
            it.copy(status = ConnStatus.Online(link.info, generation), usesLegacyKey = link.usesLegacyKey, localCoreId = link.info.coreId)
        }
    }

    /**
     * Android closes the connections of the network it left after about 30 s. Connect over the
     * new one while the old connection still works: when a terminal's last viewer leaves,
     * herdr-core resizes it to its headless size. Returns null when [link] is lost.
     */
    private suspend fun replacement(link: Link): Link? {
        var current = link.dialedOn
        while (true) {
            current = coroutineScope {
                val moved = async { network.first { it != null && it != current } }
                select {
                    link.events.disconnected.onReceive { null }
                    moved.onAwait { it }
                }.also { moved.cancel() }
            } ?: return null
            try {
                return coroutineScope {
                    val watch = launch {
                        val reason = link.events.disconnected.receive()
                        machine = null
                        _state.update { it.copy(status = ConnStatus.Connecting) }
                        link.events.disconnected.trySend(reason)
                    }
                    val next = try {
                        dial()
                    } catch (e: CoreException.KeyLocked) {
                        // Ask now, not after the old connection is gone. In the background this doesn't ask.
                        if (!unlock()) throw e
                        dial()
                    }
                    watch.cancel()
                    next
                }
            } catch (e: CoreException) {
                Log.i(TAG, "Cannot move to another network: ${e.javaClass.simpleName}")
            }
        }
    }

    /** Reopen herdr-keepd whenever it goes away, on the SSH connection the terminals keep using. */
    private suspend fun followKeep(m: Machine, first: KeepdInfo, closed: Channel<String>) {
        var keepd = first
        var attempt = 0
        while (true) {
            if (keepd.available) {
                keepSeen = true
                val since = SystemClock.elapsedRealtime()
                refreshKeep()
                keepd = KeepdInfo(available = false, version = null, error = closed.receive(), missing = false)
                Log.i(TAG, "Keep disconnected")
                setKeepd(keepd)
                // One that keeps dying right after it starts must not reset the backoff.
                if (SystemClock.elapsedRealtime() - since >= KEEP_RETRY_MAX_MS) attempt = 0
            }
            val woken = withTimeoutOrNull(keepRetryDelayMs(attempt++, keepSeen, keepd.missing)) { keepWake.receive() }
            if (woken != null) attempt = 0
            keepd = m.reopenKeepd()
            if (keepd.available) Log.i(TAG, "Keep reconnected")
            setKeepd(keepd)
        }
    }

    private fun setKeepd(keepd: KeepdInfo) = _state.update { s ->
        val online = s.status as? ConnStatus.Online ?: return@update s
        s.copy(status = online.copy(info = online.info.copy(keepd = keepd)))
    }

    private fun friendly(e: CoreException): String = when (e) {
        is CoreException.Auth -> e.detail
        is CoreException.Connect -> "Can't reach ${entry.host}:${entry.port} (${e.detail})"
        is CoreException.Unavailable -> e.detail
        is CoreException.Rpc -> "${e.kind}: ${e.detail}"
        is CoreException.Other -> e.detail
        is CoreException.Closed -> "Connection closed"
        else -> e.toString()
    }

    /**
     * One SSH connection and the network it was opened on. This class owns it; [hold] only delays
     * its end.
     */
    private inner class Link {
        val dialedOn: Network? = network.value
        val events = Events()
        val machine = newMachine(
            MachineConfig(
                host = entry.host,
                port = entry.port.toUShort(),
                user = entry.user,
                pinnedHostKey = entry.pinnedHostKey,
                clientVersion = io.github.isac322.keep.BuildConfig.VERSION_NAME,
            ),
            events,
        )
        lateinit var info: ConnectInfo
        var usesLegacyKey = false
        /** Starts with this class's own hold. Guarded by [links]. */
        var holders = 1
    }

    /** Rust keeps this alive as long as its [Machine], so it must not lead back to the machine. */
    private inner class Events : MachineListener {
        val disconnected = Channel<String>(Channel.CONFLATED)
        val keepClosed = Channel<String>(Channel.CONFLATED)
        @Volatile var retired = false

        override fun onHcEvent(json: String) {
            if (!retired) inbox.trySend { applyHcEvent(json) }
        }

        override fun onKeepEvent(json: String) {
            if (!retired) inbox.trySend { applyKeepEvent(json) }
        }

        override fun onKeepClosed(reason: String) {
            keepClosed.trySend(reason)
        }

        override fun onDisconnected(reason: String) {
            disconnected.trySend(reason)
        }
    }

    // --- herdr-core events ---------------------------------------------------

    private fun applyHcEvent(text: String) {
        val v = json.parseToJsonElement(text)
        when (v["method"].str()) {
            "snapshot", "missed" -> {
                val terms = v["params"]["terminals"].arr().orEmpty().mapNotNull { parseTermRecord(it) }
                _state.update { s -> s.copy(terminals = terms.associateBy { it.address }) }
            }
            "event" -> {
                val p = v["params"]
                val type = p["type"].str()
                val addr = p["terminal"].str()
                val data = p["data"]
                if (type == "doc") {
                    val name = data["name"].str()
                    if (name == "herdr-app") {
                        val machineName = p["machine"].str()
                        val core = machineName?.let { coreIdForAlias(it) } ?: _state.value.localCoreId
                        if (core != null) scope.launch { refreshDoc(core, machineName) }
                    }
                    return
                }
                if (addr == null) return
                _state.update { s ->
                    val t = s.terminals.toMutableMap()
                    val cur = t[addr]
                    when (type) {
                        "created", "restarted" -> parseTermRecord(data)?.let { t[addr] = it }
                        "removed" -> t.remove(addr)
                        "finished" -> cur?.let { t[addr] = it.copy(state = "finished") }
                        "status" -> cur?.let { t[addr] = it.copy(status = data["status"].str()) }
                        "title" -> cur?.let { t[addr] = it.copy(title = data["title"].str()) }
                        "size" -> cur?.let {
                            t[addr] = it.copy(cols = data["cols"].long()?.toInt() ?: it.cols, rows = data["rows"].long()?.toInt() ?: it.rows)
                        }
                        "labels" -> cur?.let {
                            t[addr] = it.copy(labels = data["labels"].obj()?.mapNotNull { (k, x) -> x.str()?.let { k to it } }?.toMap().orEmpty())
                        }
                        "foreground" -> cur?.let { t[addr] = it.copy(foreground = data["name"].str()) }
                    }
                    s.copy(terminals = t)
                }
            }
        }
    }

    private fun coreIdForAlias(alias: String): String? =
        _state.value.aliases.entries.firstOrNull { it.value == alias }?.key

    suspend fun refreshDoc(coreId: String, alias: String?) {
        val m = machine ?: return
        val params = buildJsonObject {
            put("name", "herdr-app")
            if (alias != null) put("on", alias)
        }
        val res = runCatching { json.parseToJsonElement(hold(m).use { m.hcCall("doc.get", params.toString()) }) }.getOrNull() ?: return
        val value = res["value"]
        val version = res["version"].long() ?: 0
        _state.update { s ->
            s.copy(
                layouts = s.layouts + (coreId to parseHerdrAppDoc(value)),
                docs = s.docs + (coreId to (value to version)),
            )
        }
    }

    // --- herdr-keepd ----------------------------------------------------------

    private fun applyKeepEvent(text: String) {
        val v = json.parseToJsonElement(text)
        val ev = v["event"].str()
        val data = v["data"]
        val core = data["core_id"].str() ?: v["core_id"].str()
        when (ev) {
            "session.upserted" -> {
                val sess = data["session"].obj() ?: return scheduleRefresh()
                if (core == null || core !in _state.value.keep) return scheduleRefresh()
                val seq = data["seq"].long()
                if (seq != null) {
                    val last = keepSeq[core]
                    if (last != null && seq > last + 1) return scheduleRefresh()
                    keepSeq[core] = seq
                }
                val id = sess["id"].str() ?: return
                _state.update { s ->
                    val m = s.keep[core] ?: return@update s
                    val sessions = (m["sessions"].obj() ?: JsonObject(emptyMap())).toMutableMap()
                    sessions[id] = sess
                    s.copy(keep = s.keep + (core to JsonObject(m + ("sessions" to JsonObject(sessions)))))
                }
            }
            "session.removed" -> {
                val id = data["tab_id"].str() ?: return
                if (core == null) return scheduleRefresh()
                _state.update { s ->
                    val m = s.keep[core] ?: return@update s
                    val sessions = (m["sessions"].obj() ?: JsonObject(emptyMap())).toMutableMap()
                    sessions.remove(id)
                    s.copy(keep = s.keep + (core to JsonObject(m + ("sessions" to JsonObject(sessions)))))
                }
            }
            "heartbeat", null -> {}
            else -> scheduleRefresh()
        }
    }

    private fun scheduleRefresh() {
        if (refreshJob?.isActive == true) return
        refreshJob = scope.launch {
            delay(250)
            refreshKeep()
        }
    }

    suspend fun refreshKeep() {
        val m = machine ?: return
        val res = runCatching {
            json.parseToJsonElement(hold(m).use { m.keepCall("state.snapshot", """{"machine":"all"}""") })
        }.getOrElse {
            Log.w(TAG, "Cannot read state.snapshot: ${it.javaClass.simpleName}")
            return
        }
        val local = res["local_core_id"].str()
        val keep = HashMap<String, JsonObject>()
        val aliases = HashMap<String, String?>()
        val names = HashMap<String, String>()
        val machines = res["machines"]
        val list: List<JsonObject> = when (machines) {
            is kotlinx.serialization.json.JsonArray -> machines.mapNotNull { it.obj() }
            is JsonObject -> machines.values.mapNotNull { it.obj() }
            else -> emptyList()
        }
        for (mo in list) {
            val core = mo["core_id"].str() ?: continue
            keep[core] = mo
            keepSeq[core] = mo["head_seq"].long() ?: 0
            aliases[core] = if (core == local) null else mo["machine"].str()
        }
        for (p in res["peers"].arr().orEmpty()) {
            val core = p["core_id"].str() ?: continue
            names[core] = p["name"].str() ?: p["alias"].str() ?: core.take(8)
            if (aliases[core] == null && core != local) aliases[core] = p["name"].str() ?: p["alias"].str()
        }
        // The machine you added is named by you; peers keep their own names.
        if (local != null) names[local] = entry.label
        val peers = res["peers"].arr().orEmpty().mapNotNull { it.obj() }
        _state.update { it.copy(localCoreId = local ?: it.localCoreId, keep = keep, aliases = aliases, names = names, keepPeers = peers) }
        for ((core, alias) in aliases) {
            if (alias != null && core !in _state.value.layouts) refreshDoc(core, alias)
        }
    }

    suspend fun keep(method: String, params: JsonObject): JsonElement {
        val m = machine ?: throw IllegalStateException("${entry.label} is offline")
        return json.parseToJsonElement(hold(m).use { m.keepCall(method, params.toString()) })
    }

    suspend fun hc(method: String, params: JsonObject): JsonElement {
        val m = machine ?: throw IllegalStateException("${entry.label} is offline")
        return json.parseToJsonElement(hold(m).use { m.hcCall(method, params.toString()) })
    }

    companion object {
        private const val TAG = "KeepConn"
    }
}
