package io.github.isac322.keep

import androidx.test.core.app.ApplicationProvider
import io.github.isac322.keep.core.ConnectInfo
import io.github.isac322.keep.core.KeepdInfo
import io.github.isac322.keep.data.ConnSnapshot
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.data.MachineView
import io.github.isac322.keep.data.TermRecord
import io.github.isac322.keep.data.json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Core "x" is connected directly and also known to other machines as their peer. */
@RunWith(RobolectricTestRunner::class)
@Config(application = KeepApp::class, shadows = [ShadowCore::class])
class TerminalRouteTest {
    private val app: KeepApp = ApplicationProvider.getApplicationContext()
    private val keep = json.parseToJsonElement("""{"sessions":{"t":{"id":"t","title":"T"}}}""") as JsonObject

    private fun view(core: String, alias: String?, keepd: Boolean = true, ssh: Boolean = true, known: Boolean = true) = MachineView(
        MachineEntry(core, core, "$core.test", user = "me"),
        ConnSnapshot(
            status = if (ssh) ConnStatus.Online(ConnectInfo("", false, core, core, "0", emptyList(), KeepdInfo(keepd, null, null, false)))
            else ConnStatus.Connecting,
            localCoreId = core,
            keep = if (known) mapOf("x" to keep) else emptyMap(),
            aliases = if (known) mapOf("x" to alias) else emptyMap(),
            terminals = alias?.let { mapOf("$it/t1" to TermRecord("$it/t1", null, null, "live", 80, 24, null, emptyMap())) }.orEmpty(),
        ),
    )

    /** connection and alias of the thread's terminals, then connection to its daemon */
    private fun routes(vararg views: MachineView) = app.hub.derive(views.toList()).let { hub ->
        val session = hub.sessions.single()
        Triple(session.connId, session.peerAlias, hub.cores.single().connId)
    }

    @Test
    fun aDaemonRestartLeavesTheTerminalOnItsConnection() {
        val peer = view("y", alias = "x-peer")
        assertEquals(Triple("x", null, "x"), routes(peer, view("x", null)))
        // The daemon can still be reached through the peer.
        assertEquals(Triple("x", null, "y"), routes(peer, view("x", null, keepd = false)))
        // The app started while the direct daemon was down.
        assertEquals(Triple("x", null, "y"), routes(peer, view("x", null, keepd = false, known = false)))
    }

    @Test
    fun aDaemonRestartOnOnePeerLeavesTheTerminalThere() {
        assertEquals(Triple("y", "a", "y"), routes(view("y", "a"), view("z", "b")))
        assertEquals(Triple("y", "a", "z"), routes(view("y", "a", keepd = false), view("z", "b")))
    }

    @Test
    fun aLostConnectionMovesTheTerminalToThePeer() {
        assertEquals(Triple("y", "x-peer", "y"), routes(view("x", null, keepd = false, ssh = false), view("y", "x-peer")))
    }
}
