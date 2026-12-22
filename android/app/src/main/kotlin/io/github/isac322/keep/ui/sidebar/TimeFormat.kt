package io.github.isac322.keep.ui.sidebar

import android.content.Context
import androidx.annotation.StringRes
import io.github.isac322.keep.R
import java.time.Instant
import java.time.ZoneId

internal enum class TimeUnit(@StringRes val label: Int) {
    Now(R.string.sb_time_now), Seconds(R.string.sb_time_seconds), Minutes(R.string.sb_time_minutes),
    Hours(R.string.sb_time_hours), Days(R.string.sb_time_days), Months(R.string.sb_time_months),
    MinuteSecond(R.string.sb_time_min_sec), HourMinute(R.string.sb_time_hour_min), DayHour(R.string.sb_time_day_hour),
}

internal data class TimeParts(val unit: TimeUnit, val value: Long = 0, val remainder: Long = 0) {
    fun format(context: Context): String = when (unit) {
        TimeUnit.Now -> context.getString(unit.label)
        TimeUnit.MinuteSecond, TimeUnit.HourMinute, TimeUnit.DayHour -> context.getString(unit.label, value, remainder)
        else -> context.getString(unit.label, value)
    }
}

internal fun relativeAge(timestamp: Long, now: Long): TimeParts? {
    if (timestamp <= 0) return null
    val minutes = (now - timestamp).coerceAtLeast(0) / 60_000
    return when {
        minutes == 0L -> TimeParts(TimeUnit.Now)
        minutes < 60 -> TimeParts(TimeUnit.Minutes, minutes)
        minutes < 1_440 -> TimeParts(TimeUnit.Hours, minutes / 60)
        minutes < 43_200 -> TimeParts(TimeUnit.Days, minutes / 1_440)
        else -> TimeParts(TimeUnit.Months, minutes / 43_200)
    }
}

internal fun timeLeft(ms: Long): TimeParts {
    val minutes = if (ms <= 0) 0 else 1 + (ms - 1) / 60_000
    val hours = minutes / 60
    return when {
        hours == 0L -> TimeParts(TimeUnit.Minutes, minutes)
        hours < 24 && minutes % 60 == 0L -> TimeParts(TimeUnit.Hours, hours)
        hours < 24 -> TimeParts(TimeUnit.HourMinute, hours, minutes % 60)
        hours % 24 == 0L -> TimeParts(TimeUnit.Days, hours / 24)
        else -> TimeParts(TimeUnit.DayHour, hours / 24, hours % 24)
    }
}

internal fun compactDuration(ms: Long): TimeParts {
    val seconds = ms.coerceAtLeast(0) / 1_000
    val minutes = seconds / 60
    return when {
        minutes == 0L -> TimeParts(TimeUnit.Seconds, seconds)
        minutes < 60 -> TimeParts(TimeUnit.MinuteSecond, minutes, seconds % 60)
        else -> TimeParts(TimeUnit.HourMinute, minutes / 60, minutes % 60)
    }
}

internal data class ClockParts(val hour: Int, val minute: Int) {
    val twelveHour get() = if (hour % 12 == 0) 12 else hour % 12
    val isPm get() = hour >= 12
}

internal fun localClock(timestamp: Long, zone: ZoneId): ClockParts {
    val local = Instant.ofEpochMilli(timestamp).atZone(zone)
    return ClockParts(local.hour, local.minute)
}

fun formatRelative(context: Context, timestamp: Long, now: Long = System.currentTimeMillis()): String =
    relativeAge(timestamp, now)?.format(context).orEmpty()

internal fun formatClock(context: Context, timestamp: Long, format: String, zone: ZoneId = ZoneId.systemDefault()): String {
    val clock = localClock(timestamp, zone)
    return if (format == "24h") context.getString(R.string.sb_time_clock_24, clock.hour, clock.minute)
    else context.getString(R.string.sb_time_clock_12, clock.twelveHour, clock.minute,
        context.getString(if (clock.isPm) R.string.sb_time_pm else R.string.sb_time_am))
}

internal fun usesWallClock(format: String): Boolean = format == "12h" || format == "24h" || format == "locale"

internal fun formatTimestamp(context: Context, timestamp: Long?, format: String, now: Long): String {
    if (timestamp == null || timestamp <= 0) return ""
    return if (usesWallClock(format)) formatClock(context, timestamp, format)
    else formatRelative(context, timestamp, now)
}
