package io.github.isac322.keep.data

import android.util.Log
import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.MachineConfig
import io.github.isac322.keep.core.MachineListener
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

sealed interface ConnStatus {
    data object Idle : ConnStatus
    data object Connecting : ConnStatus
    data class Online(val info: ConnectInfo) : ConnStatus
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

class MachineConn(
    val entry: MachineEntry,
    private val store: Store,
    private val scope: CoroutineScope,
    private val unlock: suspend () -> Boolean,
    private val onPinned: (String) -> Unit,
) {
    val id get() = entry.id
    private val _state = MutableStateFlow(ConnSnapshot(usesLegacyKey = store.needsKeySwitch(entry.id)))
    val state: StateFlow<ConnSnapshot> = _state.asStateFlow()

    @Volatile var machine: Machine? = null
        private set
    private var loop: Job? = null
    private val inbox = Channel<() -> Unit>(Channel.UNLIMITED)
    private var refreshJob: Job? = null
    private var keepSeq = HashMap<String, Long>()
    @Volatile private var wanted = false
    private val wake = Channel<Unit>(Channel.CONFLATED)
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
        val m = machine
        machine = null
        if (m != null) scope.launch { m.disconnect() }
        _state.update { it.copy(status = ConnStatus.Idle) }
    }

    /** Reconnect now if the loop is waiting out a backoff. */
    fun kick() {
        if (wanted) start()
    }

    /**
     * After a network change or coming back to the foreground: an online
     * connection must answer quickly or it is dropped and redialed at once;
     * an offline one skips its backoff.
     */
    fun verify() {
        val m = machine
        if (m == null) {
            if (_state.value.status != ConnStatus.KeyLocked && _state.value.status != ConnStatus.KeyUnavailable) kick()
            return
        }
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
        live.switchKey(store.deviceKey, oldKey)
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
            val disconnected = Channel<String>(Channel.CONFLATED)
            val m = Machine(
                MachineConfig(
                    host = entry.host,
                    port = entry.port.toUShort(),
                    user = entry.user,
                    pinnedHostKey = entry.pinnedHostKey,
                    clientVersion = io.github.isac322.keep.BuildConfig.VERSION_NAME,
                ),
                Listener(disconnected),
            )
            try {
                val legacy = withContext(Dispatchers.IO) {
                    store.deviceKey.probe()
                    store.legacyPrivateKey()
                }
                val info = m.connect(store.deviceKey, legacy)
                val usesLegacy = withContext(Dispatchers.IO) {
                    runCatching { store.noteConnectionKey(entry, info.usedLegacyKey) }
                        .onFailure { Log.w(TAG, "Cannot save SSH key migration progress: ${it.javaClass.simpleName}") }
                        .getOrElse { info.usedLegacyKey || store.needsKeySwitch(entry.id) }
                }
                machine = m
                backoff = 1_000L
                _state.update {
                    it.copy(status = ConnStatus.Online(info), usesLegacyKey = usesLegacy, localCoreId = info.coreId)
                }
                if (info.keepdAvailable) refreshKeep()
                refreshDoc(info.coreId, null)
                disconnected.receive()
                Log.i(TAG, "Disconnected")
                machine = null
                m.disconnect()
                _state.update { it.copy(status = ConnStatus.Connecting) }
                delay(300)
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
                machine = null
                m.disconnect()
                _state.update { it.copy(status = ConnStatus.Failed(friendly(e), System.currentTimeMillis() + backoff)) }
                Log.w(TAG, "Cannot connect: ${e.javaClass.simpleName}")
                kotlinx.coroutines.withTimeoutOrNull(backoff) { wake.receive() }
                backoff = (backoff * 2).coerceAtMost(30_000L)
            }
        }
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

    private inner class Listener(val disconnected: Channel<String>) : MachineListener {
        override fun onHcEvent(json: String) {
            inbox.trySend { applyHcEvent(json) }
        }

        override fun onKeepEvent(json: String) {
            inbox.trySend { applyKeepEvent(json) }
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
        val res = runCatching { json.parseToJsonElement(m.hcCall("doc.get", params.toString())) }.getOrNull() ?: return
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
            json.parseToJsonElement(m.keepCall("state.snapshot", """{"machine":"all"}"""))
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
        return json.parseToJsonElement(m.keepCall(method, params.toString()))
    }

    suspend fun hc(method: String, params: JsonObject): JsonElement {
        val m = machine ?: throw IllegalStateException("${entry.label} is offline")
        return json.parseToJsonElement(m.hcCall(method, params.toString()))
    }

    companion object {
        private const val TAG = "KeepConn"
    }
}
