package io.github.isac322.keep.ui

import io.github.isac322.keep.core.ThreadAction
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Restore
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.ui.sidebar.SidebarThreadRow
import io.github.isac322.keep.ui.sidebar.formatTimestamp
import io.github.isac322.keep.ui.sidebar.rememberSidebarAssets
import io.github.isac322.keep.ui.sidebar.rememberThreadListData

@Composable
fun ArchivedScreen(app: KeepApp, onBack: () -> Unit, embedded: Boolean = false) {
    val state by app.hub.state.collectAsState()
    val settings by app.store.settings.collectAsState()
    val machineTags = rememberMachineTags(state, settings)
    val activeCores = remember(state.cores) { state.cores.filter { it.available }.mapTo(hashSetOf()) { it.coreId } }
    val assets = rememberSidebarAssets()
    val motion = LocalKeepMotion.current
    val context = LocalContext.current
    val now = rememberSidebarClock(seconds = false)
    var result by remember { mutableStateOf<SidebarResult?>(null) }
    var actionKey by remember { mutableStateOf<String?>(null) }
    val dispatch = rememberThreadActions(app, settings) { session, action, error ->
        result = threadResult(context, session, action, error)
    }
    val rows = rememberThreadListData(state, settings).archived
    Column(Modifier.fillMaxSize().background(K.canvas)) {
        if (!embedded) KeepPageHeader(stringResource(R.string.sb_archived_threads), onBack)
        Box(
            Modifier.weight(1f).fillMaxWidth().wrapContentWidth().widthIn(max = 640.dp).fillMaxWidth()
                .padding(start = 16.dp, end = 16.dp, top = 8.dp),
        ) {
            if (rows.isEmpty()) {
                Column(Modifier.padding(top = 16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(stringResource(R.string.sb_archived_empty), color = K.fg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.semantics { heading() })
                    Text(stringResource(R.string.sb_archived_empty_help), color = K.muted, fontSize = 14.sp)
                }
            } else LazyColumn(Modifier.fillMaxWidth().clip(KShape.panel).background(K.chrome)) {
                items(rows, key = { it.session.key }) { row ->
                    Row(motion.item(this).fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        SidebarThreadRow(row, false, assets, settings, app.hub, activeCores,
                            onOpen = { actionKey = row.session.key }, onActions = { actionKey = row.session.key },
                            modifier = Modifier.weight(1f), machineTag = machineTags.of(row.session), titleMaxLines = 2,
                            age = formatTimestamp(context, row.session.archivedAt ?: row.session.lastActivityAt, settings.timestampFormat, now.value))
                        KIcon(Icons.Default.Restore, stringResource(R.string.sb_restore_named, row.title),
                            { dispatch(row.session, ThreadAction.RESTORE) })
                    }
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
