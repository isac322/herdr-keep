package io.github.isac322.keep.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.text
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.ChildAgent
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.ui.sidebar.SidebarRow
import io.github.isac322.keep.ui.sidebar.ThreadMark
import io.github.isac322.keep.ui.sidebar.attentionWord
import io.github.isac322.keep.ui.sidebar.compactDuration
import io.github.isac322.keep.ui.sidebar.formatTimestamp
import io.github.isac322.keep.ui.sidebar.threadMark
import io.github.isac322.keep.ui.sidebar.timeLeft
import io.github.isac322.keep.ui.sidebar.wordColor
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

internal class SessionActions {
    var key: String? by mutableStateOf(null)
    var copy: (() -> Unit)? by mutableStateOf(null)
    var endChildTab: ((ChildAgent) -> Unit)? = null
}

@Composable
internal fun ThreadActionsSheet(
    app: KeepApp, row: SidebarRow, settings: Settings, controls: SessionActions, scope: CoroutineScope,
    onDismiss: () -> Unit, onOpenChild: (Session, ChildAgent) -> Unit,
    onAction: (Session, ThreadAction) -> Unit, toast: (String) -> Unit,
) {
    val context = LocalContext.current
    val resources = androidx.compose.ui.platform.LocalResources.current
    val session = row.session
    var helpers by remember(session.key) { mutableStateOf(false) }
    val hasHelpers = session.children.isNotEmpty() && session.shelf != Shelf.Archived
    LaunchedEffect(hasHelpers) { if (!hasHelpers) helpers = false }
    val dispatch: (ThreadAction) -> Unit = {
        onDismiss()
        onAction(session, it)
    }
    if (helpers && hasHelpers) {
        ThreadSheet({ helpers = false }, stringResource(R.string.j_helpers)) {
            session.children.forEachIndexed { index, child ->
                if (index > 0) ThreadSheetDivider()
                val name = child.name ?: child.agent ?: child.address
                Text(name, color = K.fg, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 4.dp).semantics { heading() })
                ThreadSheetRow(stringResource(R.string.ss_helper_open), Icons.Default.SubdirectoryArrowRight,
                    spokenLabel = stringResource(R.string.ss_open_helper_named, name)) {
                    onDismiss()
                    onOpenChild(session, child)
                }
                ThreadSheetRow(stringResource(R.string.ss_helper_end), Icons.Default.StopCircle, destructive = true,
                    spokenLabel = stringResource(R.string.j_end_helper_named, name)) {
                    val resetTab = controls.endChildTab.takeIf { controls.key == session.key }
                    onDismiss()
                    resetTab?.invoke(child)
                    scope.launch {
                        try { app.hub.killChild(session, child.address) }
                        catch (cancelled: CancellationException) { throw cancelled }
                        catch (error: Exception) { toast(resources.getString(R.string.ss_end_helper_error, error.message ?: error.toString())) }
                    }
                }
            }
        }
    } else ThreadSheet(onDismiss, row.title) {
        ThreadMetadata(row, settings)
        if (session.shelf == Shelf.Archived) {
            ArchivedThreadActions(dispatch)
        } else {
            val listActions = remember(session) { threadListActions(session) }
            val otherActions = listActions.drop(TriageCount)
            val awaitAction = threadAwaitAction(session)
            val sessionCount = (if (session.unloaded) 0 else 1) + (if (awaitAction != null) 1 else 0) + (if (hasHelpers) 1 else 0)
            val screenCount = 2
            val splitScreen = splitThreadScreenActions(sessionCount, screenCount)
            val copy = controls.copy.takeIf { controls.key == session.key }
            val screenActions: @Composable () -> Unit = {
                ThreadSheetRow(stringResource(R.string.ss_copy_screen), Icons.Default.ContentCopy, enabled = copy != null) {
                    onDismiss()
                    copy?.invoke()
                }
                val fitsPhone = settings.fitMode == FitMode.Phone
                ThreadSheetRow(stringResource(if (fitsPhone) R.string.ss_fit_desktop else R.string.ss_fit_phone),
                    if (fitsPhone) Icons.Default.Fullscreen else Icons.Default.FitScreen) {
                    onDismiss()
                    app.store.updateSettings { it.copy(fitMode = if (it.fitMode == FitMode.Phone) FitMode.Desktop else FitMode.Phone) }
                }
            }
            ThreadSheetGroups(
                ThreadSheetGroup(if (session.unloaded) TriageCount else listActions.size) {
                    TriageTiles(listActions.take(TriageCount), dispatch)
                    if (!session.unloaded) otherActions.forEach { action -> ThreadActionRow(action, dispatch) }
                },
                ThreadSheetGroup(if (session.unloaded) 1 else 0) {
                    ThreadSheetRow(stringResource(R.string.ss_resume), Icons.Default.PlayArrow,
                        detail = stringResource(R.string.flow_resume_detail)) {
                        onDismiss()
                        scope.launch {
                            try { app.hub.resume(session) }
                            catch (cancelled: CancellationException) { throw cancelled }
                            catch (error: Exception) { toast(sidebarError(context, R.string.ss_resume, error).message) }
                        }
                    }
                },
                ThreadSheetGroup(if (session.unloaded) otherActions.size else 0) {
                    otherActions.forEach { action -> ThreadActionRow(action, dispatch) }
                },
                ThreadSheetGroup(sessionCount + if (splitScreen) 0 else screenCount) {
                    if (!session.unloaded) ThreadActionRow(ThreadAction.Unload, dispatch)
                    if (awaitAction != null) ThreadActionRow(awaitAction, dispatch)
                    if (hasHelpers) ThreadSheetRow(stringResource(R.string.j_helpers), Icons.Default.AccountTree, closes = false) {
                        helpers = true
                    }
                    if (!splitScreen) screenActions()
                },
                ThreadSheetGroup(if (splitScreen) screenCount else 0, screenActions),
                ThreadSheetGroup(2) {
                    ThreadActionRow(ThreadAction.Archive, dispatch)
                    ThreadActionRow(ThreadAction.Delete, dispatch)
                },
            )
        }
    }
}

internal fun splitThreadScreenActions(sessionCount: Int, screenCount: Int): Boolean =
    sessionCount > 0 && screenCount > 0 && sessionCount + screenCount >= 4

/** [threadListActions] starts with the actions that move a thread between states: pin, snooze, settle. */
private const val TriageCount = 3

@StringRes
private fun ThreadAction.shortLabel(): Int = when (this) {
    ThreadAction.Pin -> R.string.sheet_pin
    ThreadAction.Unpin -> R.string.sheet_unpin
    ThreadAction.Snooze -> R.string.sheet_snooze
    ThreadAction.Wake -> R.string.sheet_wake
    ThreadAction.Settle -> R.string.sheet_settle
    ThreadAction.Unsettle -> R.string.sheet_unsettle
    else -> label
}

@Composable
private fun TriageTiles(actions: List<ThreadAction>, dispatch: (ThreadAction) -> Unit) {
    val exitThen = LocalExitSheet.current
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 8.dp).height(IntrinsicSize.Min),
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (action in actions) {
            val name = stringResource(action.label)
            Column(
                Modifier.weight(1f).fillMaxHeight().heightIn(min = 64.dp).pressScale()
                    .clip(KShape.control).background(K.raised)
                    .keepClickable(immediate = true) { exitThen { dispatch(action) } }
                    .semantics {
                        contentDescription = name
                        text = AnnotatedString(name)
                    }
                    .padding(horizontal = 4.dp, vertical = 8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
            ) {
                Icon(action.icon, contentDescription = null, tint = K.fg, modifier = Modifier.size(20.dp))
                Text(stringResource(action.shortLabel()), color = K.fg, fontSize = 13.sp, lineHeight = 16.sp,
                    fontWeight = FontWeight.Medium, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.clearAndSetSemantics {})
            }
        }
    }
}

@Composable
internal fun ThreadActionRow(action: ThreadAction, dispatch: (ThreadAction) -> Unit) {
    ThreadSheetRow(stringResource(action.label), action.icon, destructive = action == ThreadAction.Delete,
        detail = if (action == ThreadAction.Restore) stringResource(R.string.flow_restore_detail) else null) {
        dispatch(action)
    }
}

@Composable
internal fun ArchivedThreadActions(dispatch: (ThreadAction) -> Unit) {
    ThreadActionRow(ThreadAction.Restore, dispatch)
    ThreadSheetDivider()
    ThreadActionRow(ThreadAction.Delete, dispatch)
}

@Composable
internal fun ThreadMetadata(row: SidebarRow, settings: Settings) {
    val context = LocalContext.current
    val session = row.session
    val now by rememberSidebarClock(seconds = session.workingSince != null && session.working)
    val age = formatTimestamp(context, session.lastActivityAt, settings.timestampFormat, now)
    val subtitle = listOfNotNull(row.projectName, session.branch, session.machineName, age)
        .filter(String::isNotBlank).joinToString(" · ")
    val mark = threadMark(session)
    val status = mark.attentionWord() ?: when {
        session.shelf == Shelf.Archived -> null
        mark == ThreadMark.Dormant -> stringResource(when (session.shelf) {
            Shelf.Snoozed -> R.string.sb_snoozed_shelf
            Shelf.Settled -> R.string.sb_settled_shelf
            else -> R.string.st_status_dormant
        })
        session.handoffProgress != null -> stringResource(R.string.j_handoff)
        else -> statusLabel(session)
    }
    val line = buildAnnotatedString {
        if (status != null) {
            withStyle(SpanStyle(color = mark.wordColor(), fontWeight = FontWeight.SemiBold)) { append(status) }
            if (subtitle.isNotEmpty()) append(" · ")
        }
        append(subtitle)
    }
    // Long branch names may take a second line; the age at the end must stay readable.
    if (line.isNotEmpty()) Text(line, color = K.muted, fontSize = 13.sp, lineHeight = 18.sp,
        style = TextStyle(fontFeatureSettings = "tnum"),
        modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 4.dp))
    val timing = when {
        session.shelf == Shelf.Snoozed && session.snoozedUntil != null -> {
            val deadline = session.snoozedUntil
            val wakeTime = if (settings.timestampFormat == "relative") timeLeft(deadline - now).format(context)
                else formatTimestamp(context, deadline, settings.timestampFormat, now)
            stringResource(R.string.flow_snoozed_timing, wakeTime)
        }
        session.shelf == Shelf.Archived && session.archivedAt != null ->
            stringResource(R.string.flow_archived_timing, formatTimestamp(context, session.archivedAt, settings.timestampFormat, now))
        session.shelf == Shelf.Settled -> formatTimestamp(context, session.settledAt, settings.timestampFormat, now)
        session.working && session.workingSince != null -> compactDuration(now - session.workingSince).format(context)
        else -> null
    }
    val tracked = session.trackedPrs.orEmpty()
    val lead = tracked.firstOrNull() ?: session.branchPr
    val prLabel = lead?.let {
        val number = it.number?.let { n -> stringResource(R.string.sb_pr_number, n) } ?: stringResource(R.string.sb_pr_pushed)
        val extra = (tracked.size - 1).takeIf { n -> n > 0 }?.let { n -> stringResource(R.string.sb_diff_add, n) }
        listOfNotNull(number, extra).joinToString(" ")
    }
    val handoff = session.handoffTarget?.let { stringResource(R.string.sb_handoff_to, it) }
    val text = listOfNotNull(timing?.takeUnless { it == age }, prLabel, handoff)
        .filter(String::isNotBlank).joinToString(" · ")
    if (text.isNotEmpty()) Text(text, color = K.dim, fontSize = 12.sp, style = TextStyle(fontFeatureSettings = "tnum"),
        modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 4.dp))
}
