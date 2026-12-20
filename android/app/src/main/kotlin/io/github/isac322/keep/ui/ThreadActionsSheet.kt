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
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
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
        ThreadSheet({ helpers = false }, stringResource(R.string.j_helpers), menu = "helper") {
            session.children.forEachIndexed { index, child ->
                if (index > 0) ThreadSheetDivider()
                val name = child.name ?: child.agent ?: child.address
                Text(name, color = K.fg, fontSize = 14.sp, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 4.dp).semantics { heading() })
                ThreadSheetRow(stringResource(R.string.ss_helper_open), Icons.Default.SubdirectoryArrowRight,
                    spokenLabel = stringResource(R.string.ss_open_helper_named, name)) {
                    threadSheetPick("helper", "open", index * 2)
                    onDismiss()
                    onOpenChild(session, child)
                }
                ThreadSheetRow(stringResource(R.string.ss_helper_end), Icons.Default.StopCircle, destructive = true,
                    spokenLabel = stringResource(R.string.j_end_helper_named, name)) {
                    threadSheetPick("helper", "end", index * 2 + 1)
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
    } else ThreadSheet(onDismiss, row.title, menu = "thread") {
        ThreadMetadata(row, settings, dividerAfter = true)
        if (session.shelf == Shelf.Archived) {
            ArchivedThreadActions("thread", dispatch)
        } else {
            val listActions = remember(session) { threadListActions(session) }
            val awaitAction = threadAwaitAction(session)
            val unloadCount = if (session.unloaded) 0 else 1
            val sessionCount = unloadCount + (if (awaitAction != null) 1 else 0) + (if (hasHelpers) 1 else 0)
            val screenCount = 2
            val splitScreen = splitThreadScreenActions(sessionCount, screenCount)
            val copy = controls.copy.takeIf { controls.key == session.key }
            val screenActions: @Composable (Int) -> Unit = { firstIndex ->
                ThreadSheetRow(stringResource(R.string.ss_copy_screen), Icons.Default.ContentCopy, enabled = copy != null) {
                    threadSheetPick("thread", "copy_screen", firstIndex)
                    onDismiss()
                    copy?.invoke()
                }
                val fitsPhone = settings.fitMode == FitMode.Phone
                ThreadSheetRow(stringResource(if (fitsPhone) R.string.ss_fit_desktop else R.string.ss_fit_phone),
                    if (fitsPhone) Icons.Default.Fullscreen else Icons.Default.FitScreen) {
                    threadSheetPick("thread", if (fitsPhone) "fit_desktop" else "fit_phone", firstIndex + 1)
                    onDismiss()
                    app.store.updateSettings { it.copy(fitMode = if (it.fitMode == FitMode.Phone) FitMode.Desktop else FitMode.Phone) }
                }
            }
            ThreadSheetGroups(
                ThreadSheetGroup(if (session.unloaded) 1 else 0) { index ->
                    ThreadSheetRow(stringResource(R.string.ss_resume), Icons.Default.PlayArrow,
                        detail = stringResource(R.string.flow_resume_detail)) {
                        threadSheetPick("thread", "resume", index)
                        onDismiss()
                        scope.launch {
                            try { app.hub.resume(session) }
                            catch (cancelled: CancellationException) { throw cancelled }
                            catch (error: Exception) { toast(sidebarError(context, R.string.ss_resume, error).message) }
                        }
                    }
                },
                ThreadSheetGroup(listActions.size) { firstIndex ->
                    listActions.forEachIndexed { index, action -> ThreadActionRow("thread", action, firstIndex + index, dispatch) }
                },
                ThreadSheetGroup(sessionCount + if (splitScreen) 0 else screenCount) { firstIndex ->
                    if (!session.unloaded) ThreadActionRow("thread", ThreadAction.Unload, firstIndex, dispatch)
                    if (awaitAction != null) ThreadActionRow("thread", awaitAction, firstIndex + unloadCount, dispatch)
                    if (hasHelpers) {
                        val index = firstIndex + sessionCount - 1
                        ThreadSheetRow(stringResource(R.string.j_helpers), Icons.Default.AccountTree, closes = false) {
                            threadSheetPick("thread", "helpers", index)
                            helpers = true
                        }
                    }
                    if (!splitScreen) screenActions(firstIndex + sessionCount)
                },
                ThreadSheetGroup(if (splitScreen) screenCount else 0, screenActions),
                ThreadSheetGroup(2) { firstIndex ->
                    ThreadActionRow("thread", ThreadAction.Archive, firstIndex, dispatch)
                    ThreadActionRow("thread", ThreadAction.Delete, firstIndex + 1, dispatch)
                },
            )
        }
    }
}

internal fun splitThreadScreenActions(sessionCount: Int, screenCount: Int): Boolean =
    sessionCount > 0 && screenCount > 0 && sessionCount + screenCount >= 4

@Composable
internal fun ThreadActionRow(menu: String, action: ThreadAction, index: Int, dispatch: (ThreadAction) -> Unit) {
    ThreadSheetRow(stringResource(action.label), action.icon, destructive = action == ThreadAction.Delete,
        detail = if (action == ThreadAction.Restore) stringResource(R.string.flow_restore_detail) else null) {
        threadSheetPick(menu, action.name, index)
        dispatch(action)
    }
}

@Composable
internal fun ArchivedThreadActions(menu: String, dispatch: (ThreadAction) -> Unit) {
    ThreadActionRow(menu, ThreadAction.Restore, 0, dispatch)
    ThreadSheetDivider()
    ThreadActionRow(menu, ThreadAction.Delete, 1, dispatch)
}

@Composable
internal fun ThreadMetadata(row: SidebarRow, settings: Settings, dividerAfter: Boolean = false) {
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
    if (text.isNotEmpty()) Text(text, color = K.dim, fontSize = 12.sp,
        modifier = Modifier.padding(start = 16.dp, end = 16.dp, bottom = 4.dp))
    if (dividerAfter && (subtitle.isNotEmpty() || text.isNotEmpty())) ThreadSheetDivider()
}
