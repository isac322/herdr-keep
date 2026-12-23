package io.github.isac322.keep

import android.net.Network
import androidx.test.core.app.ApplicationProvider
import io.github.isac322.keep.core.AttachRequest
import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.CoreException
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.core.KeySigner
import io.github.isac322.keep.core.Machine
import io.github.isac322.keep.core.MachineListener
import io.github.isac322.keep.core.NoHandle
import io.github.isac322.keep.core.TermTheme
import io.github.isac322.keep.core.TerminalListener
import io.github.isac322.keep.core.TerminalSession
import io.github.isac322.keep.data.DeviceKey
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.MachineConn
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.term.GridSize
import io.github.isac322.keep.term.TerminalController
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowLooper
import org.robolectric.shadows.ShadowNetwork
import java.lang.ref.WeakReference
import java.util.concurrent.TimeUnit

/** The JVM has no Android Keystore. Set for all tests in robolectric.properties. */
@Implements(DeviceKey::class)
internal class ShadowDeviceKey {
    @Implementation
    fun probe() = Unit
}

/** Logs in and attaches when the test says so. As in Rust, nothing works after [disconnect]. */
private class SlowMachine : Machine(NoHandle) {
    val loggedIn = CompletableDeferred<Unit>()
    val attached = CompletableDeferred<Unit>()
    val viewers = mutableListOf<FakeTerminal>()
    var connecting = false
    var attaching = false
    @Volatile var disconnected = false

    override suspend fun connect(signer: KeySigner, legacyPrivateKey: String?): ConnectInfo {
        connecting = true
        loggedIn.await()
        return ConnectInfo("", false, "core", "core", "0", emptyList(), KeepdInfo(false, null, null, true))
    }

    override suspend fun attach(request: AttachRequest, theme: TermTheme, listener: TerminalListener): TerminalSession {
        attaching = true
        attached.await()
        if (disconnected) throw CoreException.Closed()
        return FakeTerminal(FakeTerminal.GridSizeArgs(request.cols.toInt(), request.rows.toInt())).also { viewers += it }
    }

    override suspend fun disconnect() { disconnected = true }
    override suspend fun finish() = disconnect()
    override fun activate() = Unit
    override fun retire() = Unit
}

/** One machine reached over changing networks. */
@RunWith(RobolectricTestRunner::class)
@Config(application = KeepApp::class)
class ConnectionHandoverTest {
    private val app: KeepApp = ApplicationProvider.getApplicationContext()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val network = MutableStateFlow<Network?>(ShadowNetwork.newInstance(1))
    private val machines = mutableListOf<SlowMachine>()
    private var controller: TerminalController? = null

    @After
    fun tearDown() {
        controller?.close()
        scope.cancel()
    }

    private fun connect(newMachine: (MachineListener) -> Machine) = MachineConn(
        MachineEntry("m", "m", "m.test", user = "me", pinnedHostKey = "SHA256:m"), app.store, scope,
        unlock = { false }, onPinned = {}, network = network, newMachine = { _, _, listener -> newMachine(listener) },
    ).also { it.start() }

    private fun connect() = connect { SlowMachine().also { machines += it } }

    private fun moveTo(id: Int) { network.value = ShadowNetwork.newInstance(id) }

    private fun openTerminal(conn: MachineConn) {
        controller = TerminalController(conn, "t1", FitMode.Phone, "core").apply {
            start()
            onGrid(GridSize(80, 24), FitMode.Phone)
        }
    }

    private fun until(what: String, condition: () -> Boolean) {
        repeat(500) {
            ShadowLooper.idleMainLooper()
            if (condition()) return
            Thread.sleep(10)
        }
        throw AssertionError("never: $what")
    }

    private fun login(index: Int): SlowMachine {
        until("login $index") { machines.size > index && machines[index].connecting }
        return machines[index].also { it.loggedIn.complete(Unit) }
    }

    /** A terminal attached over the first network. */
    private fun watchedTerminal(): SlowMachine {
        val conn = connect()
        val first = login(0)
        first.attached.complete(Unit)
        openTerminal(conn)
        until("the first attach") { first.viewers.size == 1 }
        return first
    }

    // Guards: I5
    @Test
    fun aSlowAttachKeepsTheOldViewer() {
        val first = watchedTerminal()
        moveTo(2)
        val second = login(1)
        until("the second attach") { second.attaching }
        ShadowLooper.idleMainLooper(40, TimeUnit.SECONDS)
        assertFalse("nobody watches the terminal", first.viewers.single().detached || first.disconnected)

        second.attached.complete(Unit)
        until("the old connection is closed") { first.viewers.single().detached && first.disconnected }
        assertFalse(second.viewers.single().detached || second.disconnected)
    }

    // Guards: I5
    @Test
    fun aSecondMoveDuringTheAttachKeepsTheOldViewer() {
        val first = watchedTerminal()
        moveTo(2)
        val second = login(1)
        until("the second attach") { second.attaching }
        moveTo(3)
        val third = login(2)
        until("the third attach") { third.attaching }
        ShadowLooper.idleMainLooper(40, TimeUnit.SECONDS)
        assertFalse("nobody watches the terminal", first.viewers.single().detached || first.disconnected)

        third.attached.complete(Unit)
        second.attached.complete(Unit)
        until("the old connections are closed") { first.disconnected && second.disconnected }
        assertTrue(first.viewers.single().detached && second.viewers.all { it.detached })
        assertFalse(third.viewers.single().detached || third.disconnected)
    }

    @Test
    fun removingTheMachineClosesAnUnfinishedLogin() {
        val conn = connect()
        until("the login") { machines.size == 1 && machines[0].connecting }
        conn.stop()
        until("it is closed") { machines[0].disconnected }
    }

    @Test
    fun removingTheMachineDuringAMoveClosesBothConnections() {
        val conn = connect()
        login(0)
        until("online") { conn.machine != null }
        moveTo(2)
        until("the second login") { machines.size == 2 && machines[1].connecting }
        conn.stop()
        until("both are closed") { machines.all { it.disconnected } }
        assertEquals(2, machines.size)
    }

    @Test
    fun aReplacedConnectionIsNotLeaked() {
        val rustKeeps = mutableListOf<MachineListener>()
        val seen = mutableListOf<WeakReference<Machine>>()
        val conn = connect { listener ->
            rustKeeps += listener
            SlowMachine().also {
                it.loggedIn.complete(Unit)
                it.attached.complete(Unit)
                seen += WeakReference<Machine>(it)
            }
        }
        until("online") { conn.machine != null }
        openTerminal(conn)
        until("live") { (seen[0].get() as SlowMachine?)?.viewers?.size == 1 }
        moveTo(2)
        until("moved") { seen.size == 2 && (seen[1].get() as SlowMachine?)?.viewers?.size == 1 }
        until("the first machine is collected") {
            System.gc()
            seen[0].get() == null
        }
        assertEquals(2, rustKeeps.size)
    }
}
