package io.github.isac322.keep.ui

import io.github.isac322.keep.core.ThreadAction
import io.github.isac322.keep.core.customSnooze
import io.github.isac322.keep.core.SnoozePreset
import io.github.isac322.keep.core.SessionCommand
import androidx.compose.foundation.background
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Undo
import androidx.compose.material.icons.filled.Check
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
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.foundation.border
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.draw.clip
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
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.core.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.ui.sidebar.formatClock
import java.time.DayOfWeek
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.TextStyle as JavaTextStyle
import java.time.temporal.ChronoUnit
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch

@Composable
fun SnoozeSheet(
    onDismiss: () -> Unit,
    presets: (nowMs: Long, zone: String) -> List<SnoozePreset>,
    timestampFormat: String,
    onPick: (Long) -> Unit,
) {
    val nowMs by rememberSidebarClock(seconds = false)
    val zone = ZoneId.systemDefault()
    val now = remember(nowMs, zone) { Instant.ofEpochMilli(nowMs).atZone(zone) }
    val (after, at) = remember(presets, nowMs, zone) {
        presets(nowMs, zone.id).partition { it.afterMinutes != null }
    }
    val context = LocalContext.current
    val locale = androidx.compose.ui.platform.LocalConfiguration.current.locales[0]
    val field = rememberTextFieldState()
    val value = field.text.toString()
    var invalidFor by remember { mutableStateOf<String?>(null) }
    val invalid = invalidFor == value
    val preview = remember(value, now) { customSnooze(value, nowMs, zone.id) }
    ThreadSheet(onDismiss, stringResource(R.string.sb_snooze_until), form = true) {
        val presetRows: @Composable (List<SnoozePreset>) -> Unit = { options ->
            options.forEach { option ->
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
                ThreadSheetRow(label, Icons.Default.Alarm,
                    trailing = snoozeTargetLabel(context, option.untilMs, timestampFormat, now, locale)) {
                    val current = System.currentTimeMillis()
                    when {
                        option.afterMinutes != null -> onPick(current + option.afterMinutes * 60_000)
                        option.untilMs > current -> onPick(option.untilMs)
                        // The time passed while the sheet was open, and the sheet has already left.
                        else -> onDismiss()
                    }
                }
            }
        }
        val exitThen = LocalExitSheet.current
        ThreadSheetGroups(
            ThreadSheetGroup(after.size) { presetRows(after) },
            ThreadSheetGroup(at.size) { presetRows(at) },
            ThreadSheetGroup(1) {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    KField(field, stringResource(R.string.sb_snooze_custom),
                        placeholder = stringResource(R.string.sb_snooze_placeholder), invalid = invalid)
                    Text(stringResource(R.string.flow_snooze_hint), color = K.muted, fontSize = 13.sp)
                    if (invalid) FlowError(stringResource(R.string.sb_snooze_invalid))
                    else if (preview != null) Text(
                        stringResource(R.string.flow_snooze_preview, snoozeTargetLabel(context, preview, timestampFormat, now, locale)),
                        color = K.fg, fontSize = 14.sp,
                    )
                    SheetPrimaryButton(stringResource(R.string.sb_snooze_set), enabled = value.isNotBlank(), icon = Icons.Default.Alarm) {
                        val input = field.text.toString()
                        val until = customSnooze(input, System.currentTimeMillis(), ZoneId.systemDefault().id)
                        if (until != null) exitThen { onPick(until) } else invalidFor = input
                    }
                }
            },
        )
    }
}

private fun snoozeTargetLabel(
    context: android.content.Context,
    untilMs: Long,
    timestampFormat: String,
    now: ZonedDateTime,
    locale: java.util.Locale,
): String {
    val target = Instant.ofEpochMilli(untilMs).atZone(now.zone)
    val clock = formatClock(context, untilMs, timestampFormat, now.zone)
    val days = ChronoUnit.DAYS.between(now.toLocalDate(), target.toLocalDate())
    return when (days) {
        0L -> context.getString(R.string.flow_snooze_today_at, clock)
        1L -> context.getString(R.string.flow_snooze_tomorrow_at, clock)
        else -> context.getString(R.string.sb_snooze_day_time,
            java.time.format.DateTimeFormatter.ofLocalizedDate(java.time.format.FormatStyle.MEDIUM)
                .withLocale(locale).format(target), clock)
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
    val save = { onSave(state.text.toString().trim().ifEmpty { null }) }
    ThreadSheet(onDismiss, title, form = true, footer = {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ThreadSheetButton(stringResource(R.string.sb_cancel), Modifier.weight(1f), action = onDismiss)
            ThreadSheetButton(stringResource(R.string.sb_save), Modifier.weight(1f), Tone.Primary, action = save)
        }
    }) {
        val exitThen = LocalExitSheet.current
        LaunchedEffect(Unit) { focus.requestFocus() }
        BasicTextField(
            state = state,
            lineLimits = TextFieldLineLimits.SingleLine,
            textStyle = TextStyle(color = K.fg, fontSize = 15.sp),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            onKeyboardAction = { exitThen(save) },
            cursorBrush = SolidColor(K.ring),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp).background(K.input, KShape.control)
                .border(2.dp, K.ring, KShape.control).heightIn(min = 48.dp).padding(12.dp)
                .focusRequester(focus).semantics { contentDescription = title },
        )
    }
}

@Composable
private fun ConfirmThreadSheet(
    title: String,
    body: String,
    confirm: String,
    icon: ImageVector,
    onDismiss: () -> Unit,
    alt: String? = null,
    onAlt: () -> Unit = {},
    danger: Boolean = true,
    onConfirm: () -> Unit,
) {
    // The safe choice comes last, where the thumb rests.
    ThreadSheet(onDismiss, title, footer = {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            ThreadSheetButton(confirm, tone = if (danger) Tone.Danger else Tone.Primary, icon = icon, action = onConfirm)
            if (alt != null) ThreadSheetButton(alt, icon = Icons.Default.HourglassTop, action = onAlt)
            ThreadSheetButton(stringResource(R.string.sb_cancel), action = onDismiss)
        }
    }) {
        SheetMessage(body)
    }
}

@Composable
private fun SheetMessage(text: String) {
    Text(text, color = K.muted, fontSize = 14.sp, lineHeight = 20.sp,
        modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp))
}

/** How an action is written and drawn. */
internal class ThreadActionLook(@StringRes val label: Int, @StringRes val result: Int, val icon: ImageVector)

private val actionLooks = ThreadAction.entries.associateWith {
    when (it) {
        ThreadAction.PIN -> ThreadActionLook(R.string.sb_pin_thread, R.string.sb_pinned, Icons.Filled.PushPin)
        ThreadAction.UNPIN -> ThreadActionLook(R.string.sb_unpin_thread, R.string.sb_unpinned, Icons.Outlined.PushPin)
        ThreadAction.SNOOZE -> ThreadActionLook(R.string.sb_snooze_thread, R.string.sb_snoozed, Icons.Filled.Snooze)
        ThreadAction.WAKE -> ThreadActionLook(R.string.sb_wake_thread, R.string.sb_woken, Icons.Filled.Alarm)
        ThreadAction.SETTLE -> ThreadActionLook(R.string.sb_settle_thread, R.string.sb_settled, Icons.Filled.DoneAll)
        ThreadAction.UNSETTLE -> ThreadActionLook(R.string.sb_unsettle_thread, R.string.sb_unsettled, Icons.AutoMirrored.Filled.Undo)
        ThreadAction.ARCHIVE -> ThreadActionLook(R.string.sb_archive, R.string.sb_archived, Icons.Filled.Archive)
        ThreadAction.RESTORE -> ThreadActionLook(R.string.sb_restore, R.string.sb_restored, Icons.Filled.Unarchive)
        ThreadAction.DELETE -> ThreadActionLook(R.string.sb_delete, R.string.sb_deleted, Icons.Filled.Delete)
        ThreadAction.RENAME -> ThreadActionLook(R.string.sb_rename_thread, R.string.sb_renamed, Icons.Filled.Edit)
        ThreadAction.DISMISS_WOKE -> ThreadActionLook(R.string.sb_dismiss_woke, R.string.sb_woke_dismissed, Icons.Filled.NotificationsOff)
        ThreadAction.AWAIT_CHILDREN -> ThreadActionLook(R.string.sb_await_children, R.string.sb_awaiting_children, Icons.Filled.HourglassTop)
        ThreadAction.STOP_AWAITING -> ThreadActionLook(R.string.sb_stop_awaiting, R.string.sb_stopped_awaiting, Icons.Filled.HourglassDisabled)
        ThreadAction.MARK_READ -> ThreadActionLook(R.string.sb_mark_read, R.string.sb_marked_read, Icons.Filled.MarkEmailRead)
        ThreadAction.MARK_UNREAD -> ThreadActionLook(R.string.sb_mark_unread, R.string.sb_marked_unread, Icons.Filled.MarkEmailUnread)
        ThreadAction.UNLOAD -> ThreadActionLook(R.string.sb_unload, R.string.sb_unloaded, Icons.Filled.PowerSettingsNew)
    }
}
private val ThreadAction.look get() = actionLooks.getValue(this)
internal val ThreadAction.label get() = look.label
internal val ThreadAction.result get() = look.result
internal val ThreadAction.icon get() = look.icon

@Composable
internal fun MenuIcon(icon: ImageVector, tint: Color = K.muted) {
    Icon(icon, contentDescription = null, modifier = Modifier.size(20.dp), tint = tint)
}

internal typealias ThreadActionResult = (Session, ThreadAction, Throwable?) -> Unit

private class ThreadRequest(val session: Session, val action: ThreadAction, val onResult: ThreadActionResult?)

internal class ThreadActions(
    private val request: (Session, ThreadAction, ThreadActionResult?) -> Unit,
    /** Puts a settled or snoozed thread back: it asks nothing and stops no helper. A snooze needs its deadline. */
    val restore: (Session, ThreadAction, Long?, ThreadActionResult) -> Unit,
) {
    /** Asks first where the action needs it. [onResult] replaces the shared callback for this request alone. */
    operator fun invoke(s: Session, action: ThreadAction, onResult: ThreadActionResult? = null) = request(s, action, onResult)
}

/** Shared by sidebar rows, the session header, and Archive. */
@Composable
internal fun rememberThreadActions(
    app: KeepApp,
    settings: Settings,
    onDeleting: (Session) -> Unit = {},
    onResult: ThreadActionResult = { _, _, _ -> },
): ThreadActions {
    var pending by remember { mutableStateOf<ThreadRequest?>(null) }
    val scope = rememberCoroutineScope()
    val result by rememberUpdatedState(onResult)
    val deleting by rememberUpdatedState(onDeleting)
    val hub = app.hub
    val inFlight = remember { mutableSetOf<String>() }
    fun latest(s: Session): Session = hub.state.value.sessions.firstOrNull { it.key == s.key } ?: s
    fun invoke(request: ThreadRequest, until: Long? = null, title: String? = null, kill: Boolean? = null) {
        val s = latest(request.session)
        val action = request.action
        val report = request.onResult ?: { session, done, error -> result(session, done, error) }
        pending = null
        if (!inFlight.add(s.key)) return
        if (action == ThreadAction.DELETE) deleting(s)
        scope.launch {
            try {
                hub.run(s, when (action) {
                    ThreadAction.PIN -> SessionCommand.Pin
                    ThreadAction.UNPIN -> SessionCommand.Unpin
                    ThreadAction.SNOOZE -> SessionCommand.Snooze(requireNotNull(until))
                    ThreadAction.WAKE -> SessionCommand.Wake
                    ThreadAction.SETTLE -> SessionCommand.Settle(kill)
                    ThreadAction.UNSETTLE -> SessionCommand.Unsettle
                    ThreadAction.ARCHIVE -> SessionCommand.Archive
                    ThreadAction.RESTORE -> SessionCommand.Restore
                    ThreadAction.DELETE -> SessionCommand.Delete
                    ThreadAction.RENAME -> SessionCommand.Rename(title)
                    ThreadAction.DISMISS_WOKE -> SessionCommand.DismissWoke
                    ThreadAction.AWAIT_CHILDREN -> SessionCommand.AwaitChildren(true)
                    ThreadAction.STOP_AWAITING -> SessionCommand.AwaitChildren(false)
                    ThreadAction.MARK_READ -> SessionCommand.MarkSeen
                    ThreadAction.MARK_UNREAD -> SessionCommand.MarkUnread
                    ThreadAction.UNLOAD -> SessionCommand.Unload
                })
                report(s, action, null)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                report(s, action, error)
            } finally {
                inFlight.remove(s.key)
            }
        }
    }

    pending?.let { request ->
        val action = request.action
        val session = latest(request.session)
        val dismiss = { pending = null }
        when {
            action == ThreadAction.ARCHIVE && !session.canArchive -> ThreadSheet(dismiss, stringResource(R.string.sb_archive_blocked),
                footer = { ThreadSheetButton(stringResource(R.string.sb_ok), action = dismiss) }) {
                SheetMessage(stringResource(if (session.archiveBlockedReason == "self_busy") R.string.sb_archive_blocked_working
                    else R.string.sb_archive_blocked_children))
            }
            action == ThreadAction.SNOOZE -> SnoozeSheet(
                dismiss, { now, zone -> hub.state.value.view.snoozePresets(session.coreId, now, zone) }, settings.timestampFormat,
            ) {
                invoke(request, until = it)
            }
            action == ThreadAction.RENAME -> RenameDialog(session.storedTitle.orEmpty(), dismiss) { title ->
                invoke(request, title = title)
            }
            action == ThreadAction.SETTLE -> {
                val count = session.activeChildCount
                ConfirmThreadSheet(
                    title = stringResource(R.string.sb_confirm_cascade_title),
                    body = pluralStringResource(R.plurals.sb_confirm_cascade_body, count, count),
                    confirm = stringResource(R.string.sb_stop_and_settle),
                    icon = action.icon,
                    alt = stringResource(R.string.sb_leave_running),
                    onDismiss = dismiss,
                    onAlt = { invoke(request, kill = false) },
                    onConfirm = { invoke(request, kill = true) },
                )
            }
            else -> {
                val (title, body) = when (action) {
                    ThreadAction.UNPIN -> R.string.sb_confirm_unpin_title to R.string.sb_confirm_unpin_body
                    ThreadAction.ARCHIVE -> R.string.sb_confirm_archive_title to R.string.sb_confirm_archive_body
                    else -> R.string.sb_confirm_delete_title to R.string.sb_confirm_delete_body
                }
                ConfirmThreadSheet(stringResource(title), stringResource(body), stringResource(action.label), action.icon, dismiss,
                    danger = action == ThreadAction.DELETE, onConfirm = { invoke(request) })
            }
        }
    }

    return ThreadActions(request = { s, action, onResult ->
        val session = latest(s)
        val confirm = when (action) {
            ThreadAction.UNPIN -> settings.confirmThreadUnpin
            ThreadAction.ARCHIVE -> settings.confirmThreadArchive || !session.canArchive
            ThreadAction.DELETE -> settings.confirmThreadDelete
            ThreadAction.SETTLE -> session.settleNeedsConfirm
            ThreadAction.SNOOZE, ThreadAction.RENAME -> true
            else -> false
        }
        val request = ThreadRequest(session, action, onResult)
        if (confirm) pending = request else invoke(request)
    }, restore = { s, action, until, onResult ->
        invoke(ThreadRequest(s, action, onResult), until = until, kill = if (action == ThreadAction.SETTLE) false else null)
    })
}

/** Mutually exclusive controls which wrap rather than compress their labels. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun <T> Segmented(options: List<Pair<T, String>>, selected: T, enabled: Boolean = true, onSelect: (T) -> Unit) {
    FlowRow(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((v, label) in options) {
            val sel = v == selected
            Row(Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp).clip(KShape.control).background(if (sel) K.selected else K.input)
                .border(1.dp, if (sel) K.ring else K.border, KShape.control)
                .selectable(sel, enabled = enabled, role = Role.RadioButton) { onSelect(v) }
                .padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(label, color = if (sel) K.fg else K.muted, fontSize = 14.sp,
                    fontWeight = if (sel) FontWeight.SemiBold else FontWeight.Normal)
                if (sel) Icon(Icons.Default.Check, null, tint = K.ring, modifier = Modifier.size(18.dp))
            }
        }
    }
}
