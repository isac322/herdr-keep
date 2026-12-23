package io.github.isac322.keep.data

import android.net.Network
import android.util.Log
import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.MachineConfig
import io.github.isac322.keep.core.MachineListener
import io.github.isac322.keep.core.MachineState
import io.github.isac322.keep.core.StateListener
import io.github.isac322.keep.core.reconnectDelayMs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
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

/** One SSH connection. What the machine reports is in [MachineConn.reported]. */
data class ConnSnapshot(
    val status: ConnStatus = ConnStatus.Idle,
    /** The machine may still accept the pre-upgrade key, even if this login used the device key. */
    val usesLegacyKey: Boolean = false,
    val localCoreId: String? = null,
)

/** The core keeps this alive as long as its [MachineState], so it must not lead back to one. */
private class Changes(private val count: MutableStateFlow<Long>) : StateListener {
    override fun onChanged() = count.update { it + 1 }
}

/** Keeps one machine connected: when to dial, over which network and with which key. */
class MachineConn(
    val entry: MachineEntry,
    private val store: Store,
    private val scope: CoroutineScope,
    private val unlock: suspend () -> Boolean,
    private val onPinned: (String) -> Unit,
    /** The phone's default network; null while it has none. */
    private val network: StateFlow<Network?> = MutableStateFlow(null),
    private val newMachine: (MachineConfig, MachineState, MachineListener) -> Machine = ::Machine,
) {
    val id get() = entry.id
    private val _state = MutableStateFlow(ConnSnapshot(usesLegacyKey = store.needsKeySwitch(entry.id)))
    val state: StateFlow<ConnSnapshot> = _state.asStateFlow()

    private val _changes = MutableStateFlow(0L)
    /** Counts the changes of [reported]. */
    val changes: StateFlow<Long> = _changes.asStateFlow()

    /** What the machine reported last, also while it is offline. */
    val reported = MachineState(entry.label, Changes(_changes))

    @Volatile var machine: Machine? = null
        private set
    private var loop: Job? = null
    /** Every connection that is open or being opened. Guarded by itself. */
    private val links = mutableSetOf<Link>()
    @Volatile private var wanted = false
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private var generation = 0
    private val keyRetry = MutableStateFlow(0L)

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
        if ((_state.value.status as? ConnStatus.Online)?.info?.keepd?.available == false) m.checkKeepd()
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
        var failures = 0
        while (wanted) {
            _state.update { it.copy(status = ConnStatus.Connecting) }
            try {
                serve()
                failures = 0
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
                val wait = reconnectDelayMs(failures++.toUInt())
                _state.update { it.copy(status = ConnStatus.Failed(friendly(e), System.currentTimeMillis() + wait)) }
                Log.w(TAG, "Cannot connect: ${e.javaClass.simpleName}")
                withTimeoutOrNull(wait) { wake.receive() }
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

    /** Runs [block] on the current connection and keeps that one open until it is done. */
    internal suspend fun <T> use(block: suspend (Machine) -> T): T {
        val m = machine ?: throw IllegalStateException("${entry.label} is offline")
        return hold(m).use { block(m) }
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
            val next = replacement(link) ?: break
            Log.i(TAG, "Moved to another network")
            link.events.retired = true
            link.machine.retire()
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
        link.machine.activate()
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
            reported,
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
        @Volatile var retired = false

        override fun onKeepd(info: KeepdInfo) {
            if (retired) return
            Log.i(TAG, if (info.available) "Keep reconnected" else "Keep unavailable")
            _state.update { s ->
                val online = s.status as? ConnStatus.Online ?: return@update s
                s.copy(status = online.copy(info = online.info.copy(keepd = info)))
            }
        }

        override fun onDisconnected(reason: String) {
            disconnected.trySend(reason)
        }
    }

    companion object {
        private const val TAG = "KeepConn"
    }
}
