package io.github.isac322.keep

import io.github.isac322.keep.ui.sidebar.ClockParts
import io.github.isac322.keep.ui.sidebar.TimeParts
import io.github.isac322.keep.ui.sidebar.TimeUnit
import io.github.isac322.keep.ui.sidebar.compactDuration
import io.github.isac322.keep.ui.sidebar.localClock
import io.github.isac322.keep.ui.sidebar.relativeAge
import io.github.isac322.keep.ui.sidebar.timeLeft
import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TimeFormatTest {
    private val now = Instant.parse("2026-12-14T12:20:00Z").toEpochMilli()
    private val day = 86_400_000L

    @Test
    fun relativeAgeUsesDesktopMinuteAndThirtyDayBoundaries() {
        assertNull(relativeAge(0, now))
        assertEquals(TimeParts(TimeUnit.Now), relativeAge(now + 1000, now))
        assertEquals(TimeParts(TimeUnit.Now), relativeAge(now - 59_999, now))
        assertEquals(TimeParts(TimeUnit.Minutes, 1), relativeAge(now - 60_000, now))
        assertEquals(TimeParts(TimeUnit.Hours, 1), relativeAge(now - 3_600_000, now))
        assertEquals(TimeParts(TimeUnit.Days, 29), relativeAge(now - 30 * day + 1, now))
        assertEquals(TimeParts(TimeUnit.Months, 1), relativeAge(now - 30 * day, now))
        assertEquals(TimeParts(TimeUnit.Months, 2), relativeAge(now - 61 * day, now))
    }

    @Test
    fun workElapsedFloorsSecondsAndSnoozeCountdownCeilsMinutes() {
        assertEquals(TimeParts(TimeUnit.Seconds), compactDuration(-10))
        assertEquals(TimeParts(TimeUnit.Seconds, 59), compactDuration(59_999))
        assertEquals(TimeParts(TimeUnit.MinuteSecond, 1, 1), compactDuration(61_400))
        assertEquals(TimeParts(TimeUnit.HourMinute, 1, 0), compactDuration(3_600_999))
        assertEquals(TimeParts(TimeUnit.Minutes), timeLeft(0))
        assertEquals(TimeParts(TimeUnit.Minutes, 1), timeLeft(1))
        assertEquals(TimeParts(TimeUnit.HourMinute, 1, 1), timeLeft(3_600_001))
        assertEquals(TimeParts(TimeUnit.DayHour, 1, 3), timeLeft(day + 3 * 3_600_000))
    }

    @Test
    fun clockUsesLocalZoneAndCorrectNoonMidnight() {
        assertEquals(ClockParts(12, 20), localClock(now, ZoneId.of("UTC")))
        assertEquals(ClockParts(21, 20), localClock(now, ZoneId.of("Asia/Seoul")))
        val midnight = localClock(Instant.parse("2026-12-14T15:05:00Z").toEpochMilli(), ZoneId.of("Asia/Seoul"))
        assertEquals(ClockParts(0, 5), midnight)
        assertEquals(12, midnight.twelveHour)
        assertFalse(midnight.isPm)
        val noon = localClock(now, ZoneId.of("UTC"))
        assertEquals(12, noon.twelveHour)
        assertTrue(noon.isPm)
    }
}
