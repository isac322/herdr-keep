package io.github.isac322.keep

import android.app.Application
import android.app.NotificationManager
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.parseSession
import io.github.isac322.keep.notify.Alerts
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Shadows.shadowOf

@RunWith(AndroidJUnit4::class)
class AlertsTest {
    private val app = ApplicationProvider.getApplicationContext<Application>()
    private val posted get() = shadowOf(app.getSystemService(NotificationManager::class.java)).allNotifications.size

    @Test
    fun aHelpersRequestAlertsWhileItsThreadKeepsWorking() {
        fun working(extra: String = "") = listOf(checkNotNull(parseSession(
            json.parseToJsonElement("""{"id":"t","shelf":"active","isWorkingEffective":true$extra}""") as JsonObject, "core", null, "conn", "Host",
        )))
        val alerts = Alerts(app)
        alerts.update(working(), alertOnDone = true, visible = null)
        assertEquals(0, posted)
        alerts.update(
            working(""","primaryAttention":{"kind":"pending_approval","source":"child","urgencyRank":6,"elevatesInActive":true}"""),
            alertOnDone = true, visible = null,
        )
        assertEquals(1, posted)
    }
}
