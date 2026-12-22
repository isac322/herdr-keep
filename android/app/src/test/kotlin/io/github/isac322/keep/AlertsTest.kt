package io.github.isac322.keep

import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.isac322.keep.data.ConnSnapshot
import io.github.isac322.keep.data.CoreRoute
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.data.MachineView
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.parseSession
import io.github.isac322.keep.notify.Alerts
import io.github.isac322.keep.notify.WatchService
import kotlinx.coroutines.cancelChildren
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(AndroidJUnit4::class)
class AlertsTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val posted get() = shadowOf(manager).allNotifications

    private fun session(id: String, extra: String, core: String) = checkNotNull(parseSession(
        json.parseToJsonElement("""{"id":"$id","title":"Secret plan","liveAgent":"claude","shelf":"active"$extra}""") as JsonObject, core, null, "conn-$core", "Work laptop",
    ))

    /** Connected machines and all their threads. */
    private fun machines(vararg cores: String, threads: List<Session> = emptyList()) = HubState(
        machines = cores.map { MachineView(MachineEntry("conn-$it", it, "$it.test", user = "me"), ConnSnapshot()) },
        sessions = threads,
        cores = cores.map { CoreRoute(it, "conn-$it", null, it, available = true) },
    )

    private fun thread(extra: String = "") = machines("core", threads = listOf(session("t", extra, "core")))
    private val asking = """,
        "primaryAttention":{"kind":"pending_approval","source":"child","urgencyRank":6,"elevatesInActive":true}"""

    // Guards: C3, I2
    @Test
    fun aHelpersRequestAlertsWhileItsThreadKeepsWorking() {
        val alerts = Alerts(app)
        alerts.update(thread(""","isWorkingEffective":true"""), alertOnDone = true, visible = null)
        assertEquals(0, posted.size)
        alerts.update(thread(""","isWorkingEffective":true$asking"""), alertOnDone = true, visible = null)
        assertEquals(1, posted.size)
    }

    // Guards: C3, I2
    @Test
    fun aNewThreadThatAlreadyNeedsYouAlerts() {
        val alerts = Alerts(app)
        fun update(vararg threads: Session) = alerts.update(machines("a", threads = threads.toList()), alertOnDone = true, visible = null)
        update()
        update(session("first", asking, "a"))
        assertEquals("on a machine without threads", 1, posted.size)
        update(session("first", asking, "a"), session("second", asking, "a"))
        assertEquals("beside another thread", 2, posted.size)
        update(session("first", asking, "a"), session("second", asking, "a"), session("done", ""","lastTurn":3""", "a"))
        assertEquals("nothing new needs you", 2, posted.size)
    }

    // Guards: C3, I2
    @Test
    fun whatAMachineAlreadyHadDoesNotAlert() {
        val alerts = Alerts(app)
        val a = session("t", asking, "a")
        val b = session("t", asking, "b")
        fun update(state: HubState) = alerts.update(state, alertOnDone = true, visible = null)
        update(HubState())
        update(machines("a", threads = listOf(a)))
        update(machines("a", "b", threads = listOf(a, b)))
        update(machines("a", threads = listOf(a)))
        update(machines("a", "b", threads = listOf(a, b, session("while-removed", asking, "b"))))
        assertEquals(0, posted.size)
        update(machines("a", "b", threads = listOf(a, b, session("new", asking, "b"))))
        assertEquals(1, posted.size)
    }

    // Guards: C3, W3
    @Test
    fun requestsAndFinishedTurnsAlertWithoutThreadContentOnTheLockScreen() {
        for (event in listOf(asking, ""","lastTurn":2""")) {
            manager.cancelAll()
            val alerts = Alerts(app)
            alerts.update(thread(""","lastTurn":1"""), Settings().alertOnDone, visible = null)
            alerts.update(thread(event), Settings().alertOnDone, visible = null)
            val alert = posted.single()
            assertTrue("Secret plan" in alert.content())
            assertEquals(Notification.VISIBILITY_PRIVATE, alert.visibility)
            val lockScreen = checkNotNull(alert.publicVersion) { "no lock screen version" }.content()
            for (secret in listOf("Secret plan", "claude", "Work laptop")) assertFalse(lockScreen, secret in lockScreen)
        }
    }

    // Guards: C3
    @Test
    @Config(application = KeepApp::class, shadows = [ShadowCore::class])
    fun theAppStaysConnectedInTheBackgroundUnlessTurnedOff() {
        val keep = app as KeepApp
        keep.scope.coroutineContext.cancelChildren() // Nothing may dial.
        keep.store.upsertMachine(MachineEntry("m", "Host", "host.test", user = "me"))
        WatchService.sync(keep)
        assertEquals(WatchService::class.java.name, shadowOf(app).nextStartedService?.component?.className)
        keep.store.updateSettings { it.copy(backgroundAlerts = false) }
        WatchService.sync(keep)
        assertNull(shadowOf(app).nextStartedService)
        assertEquals(WatchService::class.java.name, shadowOf(app).nextStoppedService?.component?.className)
    }

    private fun Notification.content() = extras.keySet().mapNotNull { extras.getCharSequence(it) }.joinToString()
}
