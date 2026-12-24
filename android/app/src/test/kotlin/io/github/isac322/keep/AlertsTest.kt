package io.github.isac322.keep

import android.app.Application
import android.app.Notification
import android.app.NotificationManager
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.isac322.keep.core.MachineInput
import io.github.isac322.keep.core.MachineState
import io.github.isac322.keep.core.StateListener
import io.github.isac322.keep.core.deriveHub
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.notify.Alerts
import io.github.isac322.keep.notify.WatchService
import kotlinx.coroutines.cancelChildren
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The core decides what alerts (`AlertTracker` in android/core/src/hub.rs); this is what the phone shows. */
@RunWith(AndroidJUnit4::class)
class AlertsTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val manager = app.getSystemService(NotificationManager::class.java)
    private val posted get() = shadowOf(manager).allNotifications

    private fun thread(extra: String): HubState {
        val machine = MachineState("Work laptop", object : StateListener { override fun onChanged() = Unit })
        machine.playThreads("core", listOf("""{"id":"t","title":"Secret plan","liveAgent":"claude","shelf":"active"$extra}"""))
        val input = MachineInput("conn", "Work laptop", online = true, keepd = true, state = machine)
        return HubState(view = checkNotNull(deriveHub(null, listOf(input))))
    }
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
    @Config(application = KeepApp::class)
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
