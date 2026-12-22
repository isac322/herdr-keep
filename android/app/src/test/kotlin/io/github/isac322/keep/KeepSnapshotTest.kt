package io.github.isac322.keep

import androidx.test.core.app.ApplicationProvider
import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.core.KeySigner
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.MachineListener
import io.github.isac322.keep.core.NoHandle
import io.github.isac322.keep.data.MachineConn
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.obj
import io.github.isac322.keep.data.str
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLooper
import java.util.concurrent.TimeUnit

/** Its daemon answers a snapshot request when the test says so. */
private class SnapshotMachine(val listener: MachineListener) : Machine(NoHandle) {
    val requests = mutableListOf<CompletableDeferred<String>>()
    private val keepd = KeepdInfo(true, "0", null, false)

    override suspend fun connect(signer: KeySigner, legacyPrivateKey: String?) =
        ConnectInfo("", false, "core", "core", "0", emptyList(), keepd)
    override suspend fun keepCall(method: String, paramsJson: String) =
        CompletableDeferred<String>().also { requests += it }.await()
    override suspend fun reopenKeepd() = keepd
    override suspend fun hcCall(method: String, paramsJson: String) = "{}"
    override suspend fun disconnect() = Unit
}

/** Snapshots of the daemon and its events reach the phone in any order. */
@RunWith(RobolectricTestRunner::class)
@Config(application = KeepApp::class, shadows = [ShadowCore::class, ShadowDeviceKey::class])
class KeepSnapshotTest {
    private val app: KeepApp = ApplicationProvider.getApplicationContext()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var machine: SnapshotMachine
    private val conn = MachineConn(
        MachineEntry("m", "m", "m.test", user = "me", pinnedHostKey = "SHA256:m"), app.store, scope,
        unlock = { false }, onPinned = {}, newMachine = { _, listener -> SnapshotMachine(listener).also { machine = it } },
    )

    @After
    fun tearDown() {
        conn.stop()
        scope.cancel()
    }

    /** thread id → title */
    private val threads get() = conn.state.value.keep["core"]["sessions"].obj().orEmpty().mapValues { it.value["title"].str() }

    private fun settle() = ShadowLooper.idleMainLooper(300, TimeUnit.MILLISECONDS)

    private fun awaitRequest(count: Int) {
        repeat(500) {
            settle()
            if (this::machine.isInitialized && machine.requests.size >= count) return
            Thread.sleep(10)
        }
        throw AssertionError("no snapshot request $count")
    }

    private fun session(id: String, title: String, revision: Int) = """{"id":"$id","title":"$title","revision":$revision}"""

    private fun answer(request: Int, headSeq: Int, vararg sessions: Pair<String, String>) {
        val views = sessions.joinToString(",") { (id, view) -> "\"$id\":$view" }
        machine.requests[request - 1].complete(
            """{"local_core_id":"core","machines":{"core":{"core_id":"core","head_seq":$headSeq,"sessions":{$views}}},"peers":[]}""",
        )
        settle()
    }

    private fun event(name: String, data: String) {
        machine.listener.onKeepEvent("""{"type":"event","event":"$name","data":{"core_id":"core",$data}}""")
        ShadowLooper.idleMainLooper()
    }

    private fun upserted(session: String, seq: Int? = null) =
        event("session.upserted", """"seq":$seq,"session":$session""")

    private fun removed(id: String, seq: Int? = null) = event("session.removed", """"seq":$seq,"tab_id":"$id" """)

    private fun connect() {
        conn.start()
        awaitRequest(1)
        answer(1, 10, "a" to session("a", "A", 5))
        assertEquals(mapOf("a" to "A"), threads)
    }

    // Guards: I3
    @Test
    fun changesDuringASnapshotSurviveIt() {
        connect()
        conn.refreshKeep()
        awaitRequest(2)
        upserted(session("b", "B", 1), seq = 11)
        upserted(session("a", "A live", 6))
        removed("c", seq = 12)
        answer(2, 10, "a" to session("a", "A", 5), "c" to session("c", "C", 1))
        assertEquals(mapOf("a" to "A live", "b" to "B"), threads)
    }

    // Guards: I3
    @Test
    fun changesTheSnapshotAlreadyHasAreIgnored() {
        connect()
        upserted(session("a", "old", 4), seq = 10)
        assertEquals(mapOf("a" to "A"), threads)
        upserted(session("a", "old", 4))
        assertEquals(mapOf("a" to "A"), threads)
        removed("a", seq = 9)
        assertEquals(mapOf("a" to "A"), threads)
        settle()
        assertEquals("snapshots", 1, machine.requests.size)
    }

    // Guards: I3
    @Test
    fun removalsCountInTheSequence() {
        connect()
        removed("a", seq = 11)
        upserted(session("b", "B", 1), seq = 12)
        assertEquals(mapOf("b" to "B"), threads)
        settle()
        assertEquals("snapshots", 1, machine.requests.size)

        removed("b", seq = 14) // 13 is missing.
        awaitRequest(2)
    }

    @Test
    fun aRefreshRequestedDuringAnotherFollowsIt() {
        connect()
        event("state.patch", """"seq":11""")
        awaitRequest(2)
        event("state.patch", """"seq":12""")
        settle()
        answer(2, 11)
        awaitRequest(3)
        answer(3, 12, "b" to session("b", "B", 1))
        assertEquals(mapOf("b" to "B"), threads)
    }

    // Guards: I3
    @Test
    fun aRestartedDaemonMayCountFromTheStart() {
        connect()
        machine.listener.onKeepClosed("restart")
        repeat(4) { settle() }
        awaitRequest(2)
        upserted(session("b", "B", 1), seq = 3)
        answer(2, 2, "a" to session("a", "A", 1))
        assertEquals(mapOf("a" to "A", "b" to "B"), threads)
    }

    @Test
    fun aLiveRemovalOlderThanTheSnapshotAsksAgain() {
        connect()
        conn.refreshKeep()
        awaitRequest(2)
        removed("a")
        answer(2, 11, "a" to session("a", "A again", 1))
        assertEquals(mapOf("a" to "A again"), threads)
        awaitRequest(3)
    }

    // Guards: I3
    @Test
    fun aLiveUpdateOlderThanTheSnapshotDoesNotUndoIt() {
        connect()
        conn.refreshKeep()
        awaitRequest(2)
        upserted(session("a", "A old", 5))
        upserted(session("gone", "Gone", 1))
        answer(2, 12, "a" to session("a", "A new", 5))
        assertEquals(mapOf("a" to "A new"), threads)
        awaitRequest(3)
        answer(3, 12, "a" to session("a", "A new", 5))
        assertEquals(mapOf("a" to "A new"), threads)
        settle()
        assertEquals("snapshots", 3, machine.requests.size)
    }

    @Test
    fun eventsAreNotLostWhenASnapshotFails() {
        connect()
        conn.refreshKeep()
        awaitRequest(2)
        upserted(session("b", "B", 1), seq = 11)
        machine.requests[1].completeExceptionally(IllegalStateException("timed out"))
        settle()
        assertEquals(mapOf("a" to "A", "b" to "B"), threads)
    }
}
