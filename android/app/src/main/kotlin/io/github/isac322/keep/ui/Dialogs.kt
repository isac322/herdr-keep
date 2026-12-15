package io.github.isac322.keep.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Undo
import androidx.compose.material.icons.filled.Alarm
import androidx.compose.material.icons.filled.Archive
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.DoneAll
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.HourglassDisabled
import androidx.compose.material.icons.filled.HourglassTop
import androidx.compose.material.icons.filled.MarkEmailRead
import androidx.compose.material.icons.filled.MarkEmailUnread
import androidx.compose.material.icons.filled.NotificationsOff
import androidx.compose.material.icons.filled.PowerSettingsNew
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Snooze
import androidx.compose.material.icons.filled.Unarchive
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.foundation.border
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.annotation.StringRes
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.long
import io.github.isac322.keep.data.str
import io.github.isac322.keep.ui.sidebar.formatClock
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.TextStyle as JavaTextStyle
import java.time.temporal.ChronoUnit
import java.time.temporal.TemporalAdjusters
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray

internal data class SnoozePreset(val untilMs: Long, val afterMinutes: Long? = null)

private val weekdays = DayOfWeek.values().associateBy { it.name.lowercase() }

private fun parseClock(text: String): LocalTime? {
    val fields = text.split(':', limit = 3)
    if (fields.size != 2) return null
    val hours = fields[0].toIntOrNull()?.takeIf { it in 0..23 } ?: return null
    val minutes = fields[1].toIntOrNull()?.takeIf { it in 0..59 } ?: return null
    return LocalTime.of(hours, minutes)
}

/** An empty daemon list is intentional. A missing list uses the daemon defaults. */
internal fun snoozePresets(
    presets: JsonArray?,
    nowMs: Long,
    zone: ZoneId = ZoneId.systemDefault(),
): List<SnoozePreset> {
    val now = Instant.ofEpochMilli(nowMs).atZone(zone)
    val today = now.toLocalDate()
    val cutoff = nowMs + 30_000
    fun after(minutes: Long) = SnoozePreset(nowMs + minutes * 60_000, minutes)
    fun at(day: String, time: LocalTime): SnoozePreset? {
        val date = when (day) {
            "today" -> today
            "tomorrow" -> today.plusDays(1)
            else -> {
                val weekday = day.toIntOrNull()?.takeIf { it in 0..6 }?.let { DayOfWeek.of(if (it == 0) 7 else it) }
                    ?: weekdays[day] ?: DayOfWeek.MONDAY
                today.with(TemporalAdjusters.nextOrSame(weekday))
            }
        }
        val candidate = date.atTime(time).atZone(zone).toInstant().toEpochMilli()
        return when {
            day == "today" && candidate <= cutoff -> null
            day != "today" && day != "tomorrow" && candidate <= cutoff ->
                SnoozePreset(date.plusWeeks(1).atTime(time).atZone(zone).toInstant().toEpochMilli())
            else -> SnoozePreset(candidate)
        }
    }

    val options = if (presets == null) listOfNotNull(
        after(60), after(180), at("today", LocalTime.of(18, 0)),
        at("tomorrow", LocalTime.of(9, 0)), at("monday", LocalTime.of(9, 0)),
    ) else presets.take(8).mapNotNull { spec ->
        when (spec["kind"].str()) {
            "after" -> after((spec["minutes"].long()?.takeUnless { it == 0L } ?: 60L).coerceIn(1, 43_200))
            "at" -> {
                val time = parseClock(spec["time"].str().orEmpty().ifBlank { "09:00" }) ?: return@mapNotNull null
                at(spec["day"].str()?.lowercase() ?: spec["day"].long()?.toString() ?: "monday", time)
            }
            else -> null
        }
    }
    return options.distinctBy { Math.floorDiv(it.untilMs, 60_000L) }.sortedBy { it.untilMs }
}

private val customDuration = Regex("""(\d+(?:\.\d+)?)\s*(m|min|mins|분|h|hr|hrs|시간|d|day|days|일)?""")
private val customClock = Regex("""\d{1,2}:\d{2}""")

internal fun customSnooze(text: String, now: ZonedDateTime): Long? {
    val value = text.trim().lowercase()
    customDuration.matchEntire(value)?.let { match ->
        val n = match.groupValues[1].toDoubleOrNull()?.takeIf { it.isFinite() && it > 0 } ?: return null
        val minutes = when (match.groupValues[2]) {
            "d", "day", "days", "일" -> n * 1_440
            "h", "hr", "hrs", "시간" -> n * 60
            else -> n
        }
        return now.toInstant().toEpochMilli() + (minutes.coerceIn(1.0, 43_200.0) * 60_000).toLong()
    }
    val time = parseClock(value.takeIf(customClock::matches) ?: return null) ?: return null
    val target = now.toLocalDate().atTime(time).atZone(now.zone)
    return (if (target.isAfter(now)) target else target.plusDays(1)).toInstant().toEpochMilli()
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SnoozeSheet(
    onDismiss: () -> Unit,
    presets: JsonArray?,
    timestampFormat: String,
    onPick: (Long) -> Unit,
) {
    val nowMs by rememberSidebarClock(seconds = false)
    val zone = ZoneId.systemDefault()
    val now = remember(nowMs, zone) { Instant.ofEpochMilli(nowMs).atZone(zone) }
    val options = remember(presets, nowMs, zone) { snoozePresets(presets, nowMs, zone) }
    val context = LocalContext.current
    val locale = context.resources.configuration.locales[0]
    val field = rememberTextFieldState()
    var invalidFor by remember { mutableStateOf<String?>(null) }
    val invalid = invalidFor == field.text.toString()
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = K.popover, shape = RectangleShape) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 24.dp)) {
            Text(stringResource(R.string.sb_snooze_until), color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.padding(horizontal = 16.dp))
            Row(Modifier.fillMaxWidth().padding(16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.Bottom) {
                KField(field, stringResource(R.string.sb_snooze_custom), modifier = Modifier.weight(1f),
                    placeholder = stringResource(R.string.sb_snooze_placeholder), invalid = invalid)
                KButton(stringResource(R.string.sb_snooze_set), {
                    val text = field.text.toString()
                    val until = customSnooze(text, ZonedDateTime.now())
                    if (until != null) onPick(until) else invalidFor = text
                }, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Primary)
            }
            if (invalid) Text(stringResource(R.string.sb_snooze_invalid), color = K.error,
                modifier = Modifier.padding(horizontal = 16.dp))
            for (option in options) {
                val target = Instant.ofEpochMilli(option.untilMs).atZone(now.zone)
                val days = ChronoUnit.DAYS.between(now.toLocalDate(), target.toLocalDate())
                val minutes = option.afterMinutes
                val label = when {
                    minutes != null && minutes == 1L -> stringResource(R.string.sb_snooze_minute)
                    minutes != null && minutes < 60 -> stringResource(R.string.sb_snooze_minutes, minutes)
                    minutes != null && minutes == 60L -> stringResource(R.string.sb_snooze_hour)
                    minutes != null && minutes < 1_440 && minutes % 60 == 0L ->
                        stringResource(R.string.sb_snooze_hours, minutes / 60)
                    minutes != null && minutes == 1_440L -> stringResource(R.string.sb_snooze_day)
                    minutes != null && minutes % 1_440 == 0L -> stringResource(R.string.sb_snooze_days, minutes / 1_440)
                    minutes != null -> stringResource(R.string.sb_snooze_hour_min, minutes / 60, minutes % 60)
                    days == 0L -> stringResource(when {
                        target.hour < 12 -> R.string.sb_snooze_morning
                        target.hour < 17 -> R.string.sb_snooze_afternoon
                        else -> R.string.sb_snooze_evening
                    })
                    days == 1L -> stringResource(R.string.sb_snooze_tomorrow)
                    target.dayOfWeek == DayOfWeek.MONDAY && days in 2L..7L -> stringResource(R.string.sb_snooze_next_week)
                    else -> target.dayOfWeek.getDisplayName(JavaTextStyle.FULL, locale)
                }
                val clock = formatClock(context, option.untilMs, timestampFormat, now.zone)
                val sub = if (days == 0L) clock else stringResource(R.string.sb_snooze_day_time,
                    target.dayOfWeek.getDisplayName(JavaTextStyle.SHORT, locale), clock)
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button) {
                        val current = System.currentTimeMillis()
                        if (option.afterMinutes != null) onPick(current + option.afterMinutes * 60_000)
                        else if (option.untilMs > current) onPick(option.untilMs)
                    }.padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(label, color = K.fg, fontSize = 15.sp, modifier = Modifier.weight(1f))
                    Text(sub, color = K.muted, fontSize = 13.sp)
                }
            }
        }
    }
}

@Composable
fun RenameDialog(
    current: String,
    onDismiss: () -> Unit,
    title: String = stringResource(R.string.sb_rename_thread),
    onSave: (String?) -> Unit,
) {
    val state = remember { TextFieldState(current, TextRange(0, current.length)) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = K.popover,
        shape = RectangleShape,
        title = { Text(title, color = K.fg, fontSize = 16.sp) },
        text = {
            BasicTextField(
                state = state,
                lineLimits = TextFieldLineLimits.SingleLine,
                textStyle = TextStyle(color = K.fg, fontSize = 15.sp),
                cursorBrush = SolidColor(K.ring),
                modifier = Modifier.fillMaxWidth().background(K.input).border(1.dp, K.border)
                    .heightIn(min = 48.dp).padding(12.dp).focusRequester(focus)
                    .semantics { contentDescription = title },
            )
        },
        confirmButton = { KButton(stringResource(R.string.sb_save), { onSave(state.text.toString().trim().ifEmpty { null }) },
            modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Primary) },
        dismissButton = { KButton(stringResource(R.string.sb_cancel), onDismiss, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet) },
    )
}

@Composable
fun ConfirmDialog(
    title: String,
    body: String,
    confirm: String,
    onDismiss: () -> Unit,
    alt: String? = null,
    onAlt: () -> Unit = {},
    danger: Boolean = true,
    onConfirm: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = K.popover,
        shape = RectangleShape,
        title = { Text(title, color = K.fg, fontSize = 16.sp) },
        text = { Text(body, color = K.muted, fontSize = 14.sp) },
        confirmButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (alt != null) KButton(alt, onAlt, modifier = Modifier.heightIn(min = 48.dp))
                KButton(confirm, onConfirm, modifier = Modifier.heightIn(min = 48.dp), tone = if (danger) Tone.Danger else Tone.Primary)
            }
        },
        dismissButton = { KButton(stringResource(R.string.sb_cancel), onDismiss, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet) },
    )
}

enum class ThreadAction(@StringRes val label: Int, @StringRes internal val result: Int, val icon: ImageVector) {
    Pin(R.string.sb_pin_thread, R.string.sb_pinned, Icons.Filled.PushPin),
    Unpin(R.string.sb_unpin_thread, R.string.sb_unpinned, Icons.Outlined.PushPin),
    Snooze(R.string.sb_snooze_thread, R.string.sb_snoozed, Icons.Filled.Snooze),
    Wake(R.string.sb_wake_thread, R.string.sb_woken, Icons.Filled.Alarm),
    Settle(R.string.sb_settle_thread, R.string.sb_settled, Icons.Filled.DoneAll),
    Unsettle(R.string.sb_unsettle_thread, R.string.sb_unsettled, Icons.AutoMirrored.Filled.Undo),
    Archive(R.string.sb_archive, R.string.sb_archived, Icons.Filled.Archive),
    Restore(R.string.sb_restore, R.string.sb_restored, Icons.Filled.Unarchive),
    Delete(R.string.sb_delete, R.string.sb_deleted, Icons.Filled.Delete),
    Rename(R.string.sb_rename_thread, R.string.sb_renamed, Icons.Filled.Edit),
    DismissWoke(R.string.sb_dismiss_woke, R.string.sb_woke_dismissed, Icons.Filled.NotificationsOff),
    AwaitChildren(R.string.sb_await_children, R.string.sb_awaiting_children, Icons.Filled.HourglassTop),
    StopAwaiting(R.string.sb_stop_awaiting, R.string.sb_stopped_awaiting, Icons.Filled.HourglassDisabled),
    MarkRead(R.string.sb_mark_read, R.string.sb_marked_read, Icons.Filled.MarkEmailRead),
    MarkUnread(R.string.sb_mark_unread, R.string.sb_marked_unread, Icons.Filled.MarkEmailUnread),
    Unload(R.string.sb_unload, R.string.sb_unloaded, Icons.Filled.PowerSettingsNew),
}

@Composable
internal fun MenuIcon(icon: ImageVector, tint: Color = K.muted) {
    Icon(icon, contentDescription = null, modifier = Modifier.size(20.dp), tint = tint)
}

private val blockedOwnActivities = setOf("working", "pending_approval", "awaiting_input", "failed", "plan_ready")

internal fun threadMenu(s: Session): List<ThreadAction> = buildList {
    if (s.shelf == Shelf.Archived) {
        add(ThreadAction.Restore)
        add(ThreadAction.Delete)
    } else {
        add(if (s.shelf == Shelf.Pinned) ThreadAction.Unpin else ThreadAction.Pin)
        add(if (s.shelf == Shelf.Snoozed) ThreadAction.Wake else ThreadAction.Snooze)
        add(if (s.shelf == Shelf.Settled) ThreadAction.Unsettle else ThreadAction.Settle)
        if (s.wake != null) add(ThreadAction.DismissWoke)
        if (s.shelf == Shelf.Active) {
            if (s.awaitingChildrenSince != null && s.working) add(ThreadAction.StopAwaiting)
            else if (!s.unloaded && !s.working && s.ownActivity !in blockedOwnActivities && s.workingLeftAt == null &&
                s.childrenWorking > 0 && s.childrenAttention == 0 && s.childrenFailed == 0 && !s.recentChildFailure
            ) add(ThreadAction.AwaitChildren)
        }
        add(if (s.unread) ThreadAction.MarkRead else ThreadAction.MarkUnread)
        add(ThreadAction.Rename)
        if (!s.unloaded) add(ThreadAction.Unload)
        add(ThreadAction.Archive)
        add(ThreadAction.Delete)
    }
}

/** Shared by sidebar rows, the session header, and Archive. */
@Composable
fun rememberThreadActions(
    app: KeepApp,
    settings: Settings,
    onResult: (Session, ThreadAction, Throwable?) -> Unit = { _, _, _ -> },
): (Session, ThreadAction) -> Unit {
    var pending by remember { mutableStateOf<Pair<Session, ThreadAction>?>(null) }
    val scope = rememberCoroutineScope()
    val result by rememberUpdatedState(onResult)
    val hub = app.hub
    val inFlight = remember { mutableSetOf<String>() }
    fun latest(s: Session): Session = hub.state.value.sessions.firstOrNull { it.key == s.key } ?: s
    fun invoke(s: Session, action: ThreadAction, until: Long? = null, title: String? = null, kill: Boolean? = null) {
        pending = null
        if (!inFlight.add(s.key)) return
        scope.launch {
            try {
                when (action) {
                    ThreadAction.Pin -> hub.pin(s, true)
                    ThreadAction.Unpin -> hub.pin(s, false)
                    ThreadAction.Snooze -> hub.snooze(s, requireNotNull(until))
                    ThreadAction.Wake -> hub.wake(s)
                    ThreadAction.Settle -> hub.settle(s, kill)
                    ThreadAction.Unsettle -> hub.unsettle(s)
                    ThreadAction.Archive -> hub.archive(s)
                    ThreadAction.Restore -> hub.restore(s)
                    ThreadAction.Delete -> hub.delete(s)
                    ThreadAction.Rename -> hub.rename(s, title)
                    ThreadAction.DismissWoke -> hub.dismissWoke(s)
                    ThreadAction.AwaitChildren -> hub.awaitChildren(s, true)
                    ThreadAction.StopAwaiting -> hub.awaitChildren(s, false)
                    ThreadAction.MarkRead -> hub.markSeen(s)
                    ThreadAction.MarkUnread -> hub.markUnread(s)
                    ThreadAction.Unload -> hub.unload(s)
                }
                result(s, action, null)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                result(s, action, error)
            } finally {
                inFlight.remove(s.key)
            }
        }
    }

    pending?.let { (request, action) ->
        val session = latest(request)
        val dismiss = { pending = null }
        when {
            action == ThreadAction.Archive && !session.canArchive -> AlertDialog(
                onDismissRequest = dismiss, shape = RectangleShape, containerColor = K.popover,
                title = { Text(stringResource(R.string.sb_archive_blocked)) },
                // Only the agent itself being busy uses the working copy; any attached child (even idle) blocks too.
                text = { Text(stringResource(if (session.archiveBlockedReason == "self_busy") R.string.sb_archive_blocked_working
                    else R.string.sb_archive_blocked_children)) },
                confirmButton = { KButton(stringResource(R.string.sb_ok), dismiss, modifier = Modifier.heightIn(min = 48.dp)) },
            )
            action == ThreadAction.Snooze -> SnoozeSheet(dismiss, hub.snoozePresets(session), settings.timestampFormat) {
                invoke(latest(session), action, until = it)
            }
            action == ThreadAction.Rename -> RenameDialog(session.raw["title"].str().orEmpty(), dismiss) { title ->
                invoke(latest(session), action, title = title)
            }
            action == ThreadAction.Settle -> {
                val count = session.activeChildCount.takeIf { it > 0 } ?: (session.childrenWorking + session.childrenAttention)
                ConfirmDialog(
                    title = stringResource(R.string.sb_confirm_cascade_title),
                    body = pluralStringResource(R.plurals.sb_confirm_cascade_body, count, count),
                    confirm = stringResource(R.string.sb_stop_and_settle),
                    alt = stringResource(R.string.sb_leave_running),
                    onDismiss = dismiss,
                    onAlt = { invoke(latest(session), action, kill = false) },
                    onConfirm = { invoke(latest(session), action, kill = true) },
                )
            }
            else -> {
                val (title, body) = when (action) {
                    ThreadAction.Unpin -> R.string.sb_confirm_unpin_title to R.string.sb_confirm_unpin_body
                    ThreadAction.Archive -> R.string.sb_confirm_archive_title to R.string.sb_confirm_archive_body
                    else -> R.string.sb_confirm_delete_title to R.string.sb_confirm_delete_body
                }
                ConfirmDialog(stringResource(title), stringResource(body), stringResource(action.label), dismiss,
                    danger = action == ThreadAction.Delete, onConfirm = { invoke(latest(session), action) })
            }
        }
    }

    return { request, action ->
        val session = latest(request)
        val confirm = when (action) {
            ThreadAction.Unpin -> settings.confirmThreadUnpin
            ThreadAction.Archive -> settings.confirmThreadArchive || !session.canArchive
            ThreadAction.Delete -> settings.confirmThreadDelete
            ThreadAction.Settle -> session.settleNeedsConfirm || session.activeChildCount > 0
            ThreadAction.Snooze, ThreadAction.Rename -> true
            else -> false
        }
        if (confirm) pending = session to action else invoke(session, action)
    }
}

/** A row of mutually exclusive square segments. */
@Composable
fun <T> Segmented(options: List<Pair<T, String>>, selected: T, onSelect: (T) -> Unit) {
    Row(Modifier.fillMaxWidth().background(K.input)) {
        for ((v, label) in options) {
            val sel = v == selected
            Column(
                Modifier.weight(1f).heightIn(min = 44.dp).background(if (sel) K.selected else K.input)
                    .clickable { onSelect(v) }.semantics { contentDescription = label },
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(label, color = if (sel) K.fg else K.muted, fontSize = 13.sp, fontWeight = if (sel) FontWeight.SemiBold else FontWeight.Normal)
            }
            Spacer(Modifier.width(1.dp))
        }
    }
}
