package io.github.isac322.keep

import io.github.isac322.keep.ui.customSnooze
import io.github.isac322.keep.ui.snoozePresets
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SnoozePresetTest {
    private val zone = ZoneId.of("UTC")
    private fun ms(iso: String) = Instant.parse(iso).toEpochMilli()
    private val monday = buildJsonArray {
        add(buildJsonObject { put("kind", "at"); put("day", "monday"); put("time", "09:00") })
    }

    @Test
    fun mondayBeforeCutoffUsesTodayAndAfterUsesNextWeek() {
        assertEquals(ms("2026-12-14T09:00:00Z"), snoozePresets(monday, ms("2026-12-14T08:59:29Z"), zone).single().untilMs)
        assertEquals(ms("2026-12-21T09:00:00Z"), snoozePresets(monday, ms("2026-12-14T08:59:30Z"), zone).single().untilMs)
        assertEquals(ms("2026-12-21T09:00:00Z"), snoozePresets(monday, ms("2026-12-14T09:00:01Z"), zone).single().untilMs)
    }

    @Test
    fun absentAndEmptyPresetsHaveDifferentMeaningAndDefaultEveningUsesCutoff() {
        val late = ms("2026-12-14T17:59:30Z")
        val defaults = snoozePresets(null, late, zone)
        assertEquals(listOf(60L, 180L), defaults.mapNotNull { it.afterMinutes })
        assertTrue(defaults.any { it.untilMs == ms("2026-12-15T09:00:00Z") })
        assertFalse(defaults.any { it.untilMs == ms("2026-12-14T18:00:00Z") })
        assertTrue(snoozePresets(null, late - 1_000, zone).any { it.untilMs == ms("2026-12-14T18:00:00Z") })
        assertTrue(snoozePresets(JsonArray(emptyList()), late, zone).isEmpty())
    }

    @Test
    fun daemonPresetsKeepFirstWithinEachMinuteAndOnlyInspectEight() {
        val options = buildJsonArray {
            add(buildJsonObject { put("kind", "after"); put("minutes", 15) })
            add(buildJsonObject { put("kind", "at"); put("day", "today"); put("time", "10:15") })
            add(buildJsonObject { put("kind", "at"); put("day", 1); put("time", "10:01") })
            add(buildJsonObject { put("kind", "at"); put("day", "today"); put("time", "29:01") })
            for (n in 20..24) add(buildJsonObject { put("kind", "after"); put("minutes", n) })
        }
        val now = ms("2026-12-14T10:00:10Z")
        val decoded = snoozePresets(options, now, zone)
        assertEquals(ms("2026-12-14T10:01:00Z"), decoded.first().untilMs)
        assertEquals(now + 15 * 60_000, decoded[1].untilMs)
        assertEquals(listOf(15L, 20L, 21L, 22L, 23L), decoded.mapNotNull { it.afterMinutes })
    }

    @Test
    fun relativePresetUsesElapsedTimeAcrossDstAndCustomClockRollsToTomorrow() {
        val paris = ZoneId.of("Europe/Paris")
        val now = ZonedDateTime.of(2026, 3, 29, 1, 50, 0, 0, paris)
        val options = snoozePresets(null, now.toInstant().toEpochMilli(), paris)
        val hour = options.first { it.afterMinutes == 60L }
        assertEquals(3, Instant.ofEpochMilli(hour.untilMs).atZone(paris).hour)
        assertEquals(ms("2026-03-29T02:20:00Z"), customSnooze("1.5시간", now))
        assertEquals(ms("2026-03-29T23:30:00Z"), customSnooze("01:30", now))
        assertNull(customSnooze("24:90", now))
    }

    @Test
    fun customClockUsesRequestedWallTimeTomorrowAfterSpringGap() {
        val paris = ZoneId.of("Europe/Paris")
        val now = ZonedDateTime.of(2026, 3, 29, 4, 0, 0, 0, paris)
        assertEquals(ms("2026-03-30T00:30:00Z"), customSnooze("02:30", now))
    }

    @Test
    fun customClockUsesStillUpcomingOccurrenceWhenClocksFallBack() {
        val paris = ZoneId.of("Europe/Paris")
        val now = Instant.parse("2026-10-25T00:45:00Z").atZone(paris)
        assertEquals(ms("2026-10-25T01:30:00Z"), customSnooze("02:30", now))
    }
}
