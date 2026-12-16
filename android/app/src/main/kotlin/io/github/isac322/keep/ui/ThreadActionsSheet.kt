package io.github.isac322.keep.ui

import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.ChildAgent
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.ui.sidebar.SidebarRow
import io.github.isac322.keep.ui.sidebar.compactDuration
import io.github.isac322.keep.ui.sidebar.formatTimestamp
import io.github.isac322.keep.ui.sidebar.timeLeft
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
    val session = row.session
    var helpers by remember(session.key) { mutableStateOf(false) }
    val copy = controls.copy.takeIf { controls.key == session.key }
    if (helpers) {
        ThreadSheet({ helpers = false }, stringResource(R.string.j_helpers)) {
            for (child in session.children) {
                val name = child.name ?: child.agent ?: child.address
                ThreadSheetRow(name, Icons.Default.SubdirectoryArrowRight) {
                    onDismiss()
                    onOpenChild(session, child)
                }
                ThreadSheetRow(stringResource(R.string.j_end_helper_named, name), Icons.Default.StopCircle, destructive = true) {
                    val resetTab = controls.endChildTab.takeIf { controls.key == session.key }
                    onDismiss()
                    resetTab?.invoke(child)
                    scope.launch {
                        try { app.hub.killChild(session, child.address) }
                        catch (cancelled: CancellationException) { throw cancelled }
                        catch (error: Exception) { toast(context.getString(R.string.ss_end_helper_error, error.message ?: error.toString())) }
                    }
                }
            }
        }
    } else ThreadSheet(onDismiss, row.title) {
        ThreadMetadata(row, settings)
        if (session.shelf != Shelf.Archived && session.unloaded) {
            ThreadSheetRow(stringResource(R.string.ss_resume), Icons.Default.PlayArrow) {
                onDismiss()
                scope.launch {
                    try { app.hub.resume(session) }
                    catch (cancelled: CancellationException) { throw cancelled }
                    catch (error: Exception) { toast(context.getString(R.string.ss_resume_error, error.message ?: error.toString())) }
                }
            }
        }
        for (action in threadMenu(session)) {
            if (action == ThreadAction.Archive || action == ThreadAction.Delete) continue
            ThreadSheetRow(stringResource(action.label), action.icon) { onDismiss(); onAction(session, action) }
        }
        if (session.shelf != Shelf.Archived) {
            if (session.children.isNotEmpty()) ThreadSheetRow(stringResource(R.string.j_helpers), Icons.Default.AccountTree) { helpers = true }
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
            ThreadSheetRow(stringResource(ThreadAction.Archive.label), ThreadAction.Archive.icon) { onDismiss(); onAction(session, ThreadAction.Archive) }
        }
        ThreadSheetRow(stringResource(ThreadAction.Delete.label), ThreadAction.Delete.icon, destructive = true) { onDismiss(); onAction(session, ThreadAction.Delete) }
    }
}

@Composable
internal fun ThreadMetadata(row: SidebarRow, settings: Settings) {
    val context = LocalContext.current
    val session = row.session
    val now by rememberSidebarClock(seconds = session.workingSince != null && session.working)
    val age = formatTimestamp(context, session.lastActivityAt, settings.timestampFormat, now)
    val subtitle = listOfNotNull(row.projectName, session.branch, session.machineName, age)
        .filter(String::isNotBlank).joinToString(" · ")
    if (subtitle.isNotEmpty()) Text(subtitle, color = K.dim, fontSize = 12.sp,
        modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 4.dp))
    val timing = when {
        session.shelf == Shelf.Snoozed && session.snoozedUntil != null -> {
            val deadline = session.snoozedUntil
            if (settings.timestampFormat == "relative") timeLeft(deadline - now).format(context)
            else formatTimestamp(context, deadline, settings.timestampFormat, now)
        }
        session.shelf == Shelf.Archived -> formatTimestamp(context, session.archivedAt, settings.timestampFormat, now)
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
    if (text.isNotEmpty()) Text(text, color = K.dim, fontSize = 12.sp,
        modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 4.dp))
}
