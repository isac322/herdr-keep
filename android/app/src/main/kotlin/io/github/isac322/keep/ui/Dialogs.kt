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
import androidx.compose.foundation.layout.width
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.foundation.border
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.DayOfWeek
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.TemporalAdjusters

data class SnoozePreset(val label: String, val untilMs: Long)

/** The desktop snooze presets (keep_core.ts computeSnoozePresetTimestamp). */
fun snoozePresets(now: LocalDateTime = LocalDateTime.now()): List<SnoozePreset> {
    val zone = ZoneId.systemDefault()
    fun ms(t: LocalDateTime) = t.atZone(zone).toInstant().toEpochMilli()
    val out = ArrayList<SnoozePreset>()
    out += SnoozePreset("1 hour", ms(now.plusMinutes(60)))
    out += SnoozePreset("3 hours", ms(now.plusMinutes(180)))
    val evening = now.withHour(18).withMinute(0).withSecond(0).withNano(0)
    if (evening.isAfter(now.plusSeconds(30))) out += SnoozePreset("Today 18:00", ms(evening))
    val tomorrow = now.plusDays(1).withHour(9).withMinute(0).withSecond(0).withNano(0)
    out += SnoozePreset("Tomorrow 09:00", ms(tomorrow))
    val monday = now.with(TemporalAdjusters.next(DayOfWeek.MONDAY)).withHour(9).withMinute(0).withSecond(0).withNano(0)
    if (monday != tomorrow) out += SnoozePreset("Monday 09:00", ms(monday))
    return out.distinctBy { it.untilMs / 60_000 }.sortedBy { it.untilMs }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SnoozeSheet(onDismiss: () -> Unit, onPick: (Long) -> Unit) {
    val presets = remember { snoozePresets() }
    val fmt = remember { DateTimeFormatter.ofPattern("EEE HH:mm") }
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = K.popover) {
        Text("Snooze until", color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 16.dp))
        Spacer(Modifier.height(8.dp))
        for (p in presets) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable { onPick(p.untilMs) }
                    .padding(horizontal = 16.dp).semantics { contentDescription = "Snooze ${p.label}" },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(p.label, color = K.fg, fontSize = 15.sp, modifier = Modifier.weight(1f))
                val t = java.time.Instant.ofEpochMilli(p.untilMs).atZone(ZoneId.systemDefault())
                Text(fmt.format(t), color = K.muted, fontSize = 13.sp)
            }
        }
        Spacer(Modifier.height(24.dp))
    }
}

@Composable
fun RenameDialog(current: String, onDismiss: () -> Unit, onSave: (String?) -> Unit) {
    val state = remember { TextFieldState(current, TextRange(0, current.length)) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = K.popover,
        title = { Text("Rename thread", color = K.fg, fontSize = 16.sp) },
        text = {
            BasicTextField(
                state = state,
                lineLimits = TextFieldLineLimits.SingleLine,
                textStyle = TextStyle(color = K.fg, fontSize = 15.sp),
                cursorBrush = SolidColor(K.ring),
                modifier = Modifier.fillMaxWidth().background(K.input).border(1.dp, K.border)
                    .heightIn(min = 44.dp).padding(12.dp).focusRequester(focus)
                    .semantics { contentDescription = "Title" },
            )
        },
        confirmButton = { KButton("Save", { onSave(state.text.toString().trim().ifEmpty { null }) }, tone = Tone.Primary) },
        dismissButton = { KButton("Cancel", onDismiss, tone = Tone.Quiet) },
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
        title = { Text(title, color = K.fg, fontSize = 16.sp) },
        text = { Text(body, color = K.muted, fontSize = 14.sp) },
        confirmButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (alt != null) KButton(alt, onAlt)
                KButton(confirm, onConfirm, tone = if (danger) Tone.Danger else Tone.Primary)
            }
        },
        dismissButton = { KButton("Cancel", onDismiss, tone = Tone.Quiet) },
    )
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
