package io.github.isac322.keep.ui

import io.github.isac322.keep.core.ThreadAction
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Restore
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.ui.sidebar.rememberThreadListData
import io.github.isac322.keep.ui.sidebar.SidebarThreadRow
import io.github.isac322.keep.ui.sidebar.rememberSidebarAssets

@Composable
fun ArchivedScreen(app: KeepApp, onBack: () -> Unit, embedded: Boolean = false) {
    val state by app.hub.state.collectAsState()
    val settings by app.store.settings.collectAsState()
    val machineTags = rememberMachineTags(state, settings)
    val activeCores = remember(state.cores) { state.cores.filter { it.available }.mapTo(hashSetOf()) { it.coreId } }
    val assets = rememberSidebarAssets()
    val motion = LocalKeepMotion.current
    val context = LocalContext.current
    var result by remember { mutableStateOf<SidebarResult?>(null) }
    var actionKey by remember { mutableStateOf<String?>(null) }
    val dispatch = rememberThreadActions(app, settings) { session, action, error ->
        result = threadResult(context, session, action, error)
    }
    val rows = rememberThreadListData(state, settings).archived
    Column(Modifier.fillMaxSize().background(K.chrome)) {
        if (!embedded) KeepPageHeader(stringResource(R.string.sb_archived_threads), onBack)
        LazyColumn(Modifier.weight(1f).fillMaxWidth()) {
            if (rows.isEmpty()) item(key = "archive-empty") {
                Box(motion.item(this)) {
                    SidebarNote(stringResource(R.string.sb_archived_empty), 72.dp)
                }
            }
            items(rows, key = { it.session.key }) { row ->
                Column(motion.item(this).fillMaxWidth()) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            SidebarThreadRow(row, false, assets, settings, app.hub, activeCores,
                                onOpen = { actionKey = row.session.key }, onActions = { actionKey = row.session.key },
                                machineTag = machineTags.of(row.session), titleMaxLines = 2)
                        }
                        KIcon(Icons.Default.Restore, stringResource(R.string.sb_restore_named, row.title),
                            { dispatch(row.session, ThreadAction.RESTORE) }, target = 48.dp)
                        KIcon(Icons.Default.DeleteOutline, stringResource(R.string.sb_delete_named, row.title),
                            { dispatch(row.session, ThreadAction.DELETE) }, tint = K.error, target = 48.dp)
                    }
                    Divider()
                }
            }
        }
        rows.firstOrNull { it.session.key == actionKey }?.let { row ->
            ThreadSheet({ actionKey = null }, row.title) {
                ThreadMetadata(row, settings)
                ArchivedThreadActions { action ->
                    actionKey = null
                    dispatch(row.session, action)
                }
            }
        }
        result?.let { feedback -> SidebarResultStrip(feedback, onDismiss = { result = null }, onUndo = {
            result = null
            feedback.undo?.let { (session, action) -> dispatch(session, action) }
        }) }
    }
}
