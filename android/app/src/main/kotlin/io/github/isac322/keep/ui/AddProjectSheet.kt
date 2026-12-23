package io.github.isac322.keep.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.FolderSpecial
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.CoreRoute
import io.github.isac322.keep.data.FolderEntry
import io.github.isac322.keep.data.FolderPage
import io.github.isac322.keep.data.Hub
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun AddProjectSheet(
    hub: Hub,
    cores: List<CoreRoute>,
    onDismiss: () -> Unit,
    initialCore: String? = null,
    onAdded: (coreId: String, folder: String) -> Unit,
) {
    var selection by rememberSaveable { mutableStateOf(initialCore) }
    // As in a new thread, only the user moves the target to another machine.
    val targetCore = selection ?: cores.firstOrNull()?.coreId
    LaunchedEffect(targetCore) { selection = targetCore }
    val target = cores.firstOrNull { it.coreId == targetCore }
    val state by hub.state.collectAsState()
    var path by rememberSaveable(targetCore) { mutableStateOf("~") }
    val query = key(targetCore) { rememberTextFieldState() }
    val address = key(targetCore, path) { rememberTextFieldState() }
    val text = query.text.toString().trim()
    val proposedPath = address.text.toString().trim()
    var requestOffset by remember(target?.coreId, path, text) { mutableIntStateOf(0) }
    var retry by remember { mutableIntStateOf(0) }
    var folders by remember(target?.coreId, path, text) { mutableStateOf(emptyList<FolderEntry>()) }
    var page by remember(target?.coreId, path, text) { mutableStateOf<FolderPage?>(null) }
    var loading by remember(target?.coreId, path, text) { mutableStateOf(true) }
    var browseError by remember(target?.coreId, path, text) { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var saveError by remember(target?.coreId, path) { mutableStateOf<Int?>(null) }
    var machineMenu by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(target?.coreId, path, text, requestOffset, retry) {
        val core = target ?: return@LaunchedEffect
        loading = true
        browseError = false
        try {
            if (text.isNotEmpty() && requestOffset == 0) delay(180)
            val loaded = hub.listFolders(core.coreId, path, text, requestOffset)
            folders = if (requestOffset == 0) loaded.entries else folders + loaded.entries
            page = loaded
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            browseError = true
        } finally {
            loading = false
        }
    }

    val submit: @Composable () -> Unit = {
        val focus = LocalFocusManager.current
        val keyboard = LocalSoftwareKeyboardController.current
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            saveError?.let { FlowError(stringResource(it)) }
            if (proposedPath.isNotEmpty()) Text(stringResource(R.string.sheet_open_path_first), color = K.muted, fontSize = 13.sp)
            SheetPrimaryButton(stringResource(if (saving) R.string.sb_adding_project else R.string.sb_use_folder),
                enabled = !loading && !saving && page != null && proposedPath.isEmpty()) {
                val core = target ?: return@SheetPrimaryButton
                val folder = page?.cwd ?: return@SheetPrimaryButton
                if (saving) return@SheetPrimaryButton
                focus.clearFocus()
                keyboard?.hide()
                saving = true
                saveError = null
                scope.launch {
                    try {
                        if (hub.addProject(core.coreId, folder)) {
                            onAdded(core.coreId, folder)
                        } else saveError = R.string.sb_folder_rejected
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        saveError = R.string.flow_project_save_error
                    } finally {
                        saving = false
                    }
                }
            }
        }
    }
    ThreadSheet(onDismiss, stringResource(R.string.sb_add_project), dismissible = !saving,
        form = true, footer = submit.takeIf { target != null }) {
        val focus = LocalFocusManager.current
        val keyboard = LocalSoftwareKeyboardController.current
        fun open(folder: String) {
            focus.clearFocus()
            keyboard?.hide()
            query.clearText()
            address.clearText()
            path = folder
        }
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (cores.isEmpty()) {
                Text(stringResource(noCoreLabel(state.machines.map { it.snap.status })), color = K.muted, fontSize = 14.sp)
                return@Column
            }
            Text(stringResource(R.string.flow_project_folder_help), color = K.muted, fontSize = 13.sp, lineHeight = 18.sp)
            val machineName = target?.machineName ?: state.cores.firstOrNull { it.coreId == targetCore }?.machineName
                ?: stringResource(R.string.nt_machine)
            if (cores.size == 1 && target != null) {
                Text(stringResource(R.string.flow_project_machine, machineName), color = K.fg, fontSize = 13.sp)
            } else Box {
                KButton(stringResource(R.string.flow_project_machine, machineName), { machineMenu = true },
                    enabled = !saving, icon = Icons.Default.Computer)
                DropdownMenu(machineMenu, onDismissRequest = { machineMenu = false }, shape = KShape.panel, containerColor = K.popover) {
                    for (core in cores) DropdownMenuItem(
                        text = { Text(core.machineName, color = K.fg) },
                        leadingIcon = { MenuIcon(Icons.Default.Computer) },
                        onClick = {
                            selection = core.coreId
                            machineMenu = false
                        },
                    )
                }
            }
            if (target == null) {
                FlowError(stringResource(R.string.sheet_machine_offline, machineName))
                return@Column
            }
            Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clip(KShape.control).background(K.raised)
                .padding(start = 4.dp, end = 12.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                val cwd = page?.cwd ?: path
                val parent = parentFolder(cwd)
                KIcon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.sb_parent_folder),
                    { if (parent != null) open(parent) }, enabled = parent != null && !saving, target = 48.dp)
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.flow_project_current_folder), color = K.muted, fontSize = 12.sp)
                    SelectionContainer { Text(cwd, color = K.fg, fontSize = 13.sp, fontFamily = Mono) }
                }
            }
            KField(query, stringResource(R.string.sb_search_folders), placeholder = stringResource(R.string.sb_search))
            if (browseError) {
                FlowError(stringResource(R.string.flow_project_browse_error))
                KButton(stringResource(R.string.sb_retry), { retry++ })
            }
            if (loading || folders.isEmpty() && !browseError) {
                Text(stringResource(if (loading) R.string.sb_loading_folders else R.string.sb_no_folders),
                    color = K.muted, fontSize = 14.sp, modifier = Modifier.padding(vertical = 8.dp))
            }
            // Half a row stays visible at the end, which shows that the list goes on.
            if (folders.isNotEmpty()) LazyColumn(Modifier.fillMaxWidth().heightIn(max = 286.dp)) {
                items(folders, key = { it.path }) { folder ->
                    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(KShape.control)
                        .keepClickable(enabled = !saving, immediate = true) { open(folder.path) }
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Icon(if (folder.isGit) Icons.Default.FolderSpecial else Icons.Default.Folder, null,
                            tint = if (folder.isGit) K.fg else K.muted, modifier = Modifier.size(20.dp))
                        Text(folder.name, color = K.fg, fontSize = 15.sp, modifier = Modifier.weight(1f))
                    }
                }
                if (page?.hasMore == true && !browseError) item(key = "more") {
                    KButton(stringResource(R.string.sb_show_more_folders), { requestOffset = folders.size },
                        modifier = Modifier.fillMaxWidth(), enabled = !loading && !saving)
                }
            }
            KField(address, stringResource(R.string.flow_project_path),
                placeholder = stringResource(R.string.flow_project_path_example), mono = true)
            if (proposedPath.isNotEmpty()) KButton(stringResource(R.string.flow_project_open_path), { open(proposedPath) },
                modifier = Modifier.fillMaxWidth(), enabled = !saving)
            Spacer(Modifier.height(4.dp))
        }
    }
}

@Composable
internal fun FlowError(message: String) {
    Text(message, color = K.error, fontSize = 13.sp,
        modifier = Modifier.fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite })
}

internal fun parentFolder(folder: String): String? {
    val path = folder.trimEnd('/', '\\')
    val end = maxOf(path.lastIndexOf('/'), path.lastIndexOf('\\'))
    if (end < 0) return null
    // A UNC share is its own root; the server name above it is not a directory.
    if (path.startsWith("\\\\") && path.substring(2, end.coerceAtLeast(2)).none { it == '\\' || it == '/' }) return null
    return when {
        end == 0 -> path.substring(0, 1)
        end == 2 && path[1] == ':' -> path.substring(0, 3)
        else -> path.substring(0, end)
    }
}

internal fun sameProjectFolder(first: String, second: String): Boolean {
    val a = first.replace('\\', '/').trimEnd('/')
    val b = second.replace('\\', '/').trimEnd('/')
    val windows = a.length > 1 && a[1] == ':' && b.length > 1 && b[1] == ':'
    return a.equals(b, ignoreCase = windows)
}
