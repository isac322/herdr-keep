package io.github.isac322.keep.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.core.ThreadMark
import io.github.isac322.keep.data.Hub
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.ui.sidebar.ProjectMark
import io.github.isac322.keep.ui.sidebar.SidebarBuckets
import io.github.isac322.keep.ui.sidebar.SidebarRow
import io.github.isac322.keep.ui.sidebar.SidebarText
import io.github.isac322.keep.ui.sidebar.formatTimestamp
import io.github.isac322.keep.ui.sidebar.wordColor

internal val SidebarRow.branchName: String?
    get() = session.branch?.takeUnless(String::isBlank)

/** Where a thread runs: project and branch. */
internal val SidebarRow.place: String
    get() = listOfNotNull(projectName, branchName).joinToString(" · ")

/**
 * What the session area shows while no thread is open: the threads that need the user now.
 * [offline] says why no machine reports; then all rows are the last known ones. [unreachable] names the machines
 * that don't report while others do. The content rises into place when [entering].
 */
@Composable
internal fun FocusHome(
    buckets: SidebarBuckets, settings: Settings, hub: Hub, activeCores: Set<String>,
    machineTags: MachineTags, wide: Boolean, offline: String?, unreachable: List<String>, entering: Boolean, onEntered: () -> Unit,
    onOpen: (SidebarRow) -> Unit, onNew: () -> Unit,
) {
    val waiting = buckets.waiting
    val recent = buckets.recent
    val now = rememberSidebarClock(seconds = false)
    val motion = LocalKeepMotion.current
    val entrance = remember { Animatable(if (entering && !motion.reduced) 0f else 1f) }
    LaunchedEffect(Unit) {
        onEntered()
        entrance.animateTo(1f, motion.timing(180, EmphasizedDecelerate))
    }
    val column = Modifier.widthIn(max = 560.dp).fillMaxWidth()
    LazyColumn(
        // On a wide screen the last 48dp of the window belong to the footer of the list.
        Modifier.fillMaxSize().background(K.canvas).padding(bottom = if (wide) 56.dp else 0.dp).graphicsLayer {
            alpha = entrance.value
            translationY = (1f - entrance.value) * 8.dp.toPx()
        },
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 24.dp, bottom = if (wide) 0.dp else 56.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        item("heading") {
            Column(motion.item(this).then(column).padding(bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    offline ?: if (waiting.isEmpty()) stringResource(R.string.home_nothing)
                    else pluralStringResource(R.plurals.home_need_you, waiting.size, waiting.size),
                    color = K.fg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.semantics { heading() },
                )
                if (offline != null) {
                    if (waiting.isNotEmpty() || recent.isNotEmpty()) {
                        Text(stringResource(R.string.home_last_known), color = K.muted, fontSize = 13.sp)
                    }
                } else if (waiting.isEmpty()) {
                    val working = buckets.working.size + buckets.pinned.count { it.session.working }
                    val rest = listOfNotNull(
                        if (working > 0) stringResource(R.string.home_working, working) else null,
                        if (buckets.snoozed.isNotEmpty()) stringResource(R.string.home_snoozed, buckets.snoozed.size) else null,
                    )
                    if (rest.isNotEmpty()) Text(rest.joinToString(" · "), color = K.muted, fontSize = 13.sp)
                }
                if (offline == null && unreachable.isNotEmpty()) {
                    Text(stringResource(R.string.home_unreachable, unreachable.joinToString()), color = K.muted, fontSize = 13.sp)
                }
            }
        }
        items(waiting, key = { it.session.key }) { row ->
            Box(motion.item(this).then(column).padding(bottom = 6.dp)) {
                HomeRow(row, loud = true, now, settings, hub, activeCores, machineTags.of(row.session)) { onOpen(row) }
            }
        }
        if (recent.isNotEmpty()) {
            item("continue") {
                Text(stringResource(R.string.home_continue), color = K.muted, fontSize = 13.sp,
                    modifier = motion.item(this).then(column)
                        .padding(top = if (waiting.isEmpty()) 8.dp else 18.dp, bottom = 4.dp).semantics { heading() })
            }
            items(recent, key = { it.session.key }) { row ->
                Box(motion.item(this).then(column)) {
                    HomeRow(row, loud = false, now, settings, hub, activeCores, machineTags.of(row.session)) { onOpen(row) }
                }
            }
        }
        item("new") {
            Box(motion.item(this).then(column).padding(top = 16.dp)) {
                KButton(stringResource(R.string.sb_new_thread), onNew, icon = Icons.Default.Add)
            }
        }
    }
}

/** Spoken as its texts, without a contentDescription: that belongs to the same thread's row in the list. */
@Composable
private fun HomeRow(
    row: SidebarRow, loud: Boolean, now: State<Long>, settings: Settings, hub: Hub, activeCores: Set<String>,
    machineTag: MachineTag?, onClick: () -> Unit,
) {
    val session = row.session
    val mark = session.mark
    val color = mark.wordColor()
    Row(
        Modifier.fillMaxWidth().heightIn(min = if (loud) 64.dp else 52.dp).pressScale().clip(KShape.control)
            .then(if (loud) Modifier.background(K.wash(color)) else Modifier)
            .keepClickable(onClick = onClick).padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.width(34.dp).clearAndSetSemantics {}, contentAlignment = Alignment.Center) {
            ProjectMark(row.project, row.projectName, settings, hub, activeCores, size = if (loud) 34.dp else 24.dp,
                scratch = session.isScratch || row.project?.isScratch == true)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            SidebarText(row.title, size = 15.sp, weight = if (loud) FontWeight.SemiBold else FontWeight.Normal, maxLines = if (loud) 2 else 1)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (mark != ThreadMark.IDLE) SidebarText(threadStatus(session, mark), color, 12.sp, weight = FontWeight.Medium)
                if (machineTag != null) {
                    Box(Modifier.size(6.dp).background(machineTag.color, CircleShape))
                }
                SidebarText(listOfNotNull(machineTag?.label, row.place).joinToString(" · "), K.muted, 12.sp, Modifier.weight(1f))
            }
        }
        val age = formatTimestamp(LocalContext.current, session.ageSince, settings.timestampFormat, now.value)
        if (age.isNotEmpty()) Text(age, color = K.muted, fontSize = 12.sp, maxLines = 1, style = TextStyle(fontFeatureSettings = "tnum"))
    }
}
