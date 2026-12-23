package io.github.isac322.keep.ui

import android.app.KeyguardManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.provider.Settings
import android.widget.Toast
import android.os.Build
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.MachineView
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.core.CoreRoute
import io.github.isac322.keep.data.DeviceKeyInfo
import io.github.isac322.keep.data.DeviceKeySecurity
import io.github.isac322.keep.data.KeySwitchIssue
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.notify.WatchService
import io.github.isac322.keep.ui.sidebar.SidebarText
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
fun MachinesScreen(app: KeepApp, onBack: (() -> Unit)?, embedded: Boolean = false) {
    val entries by app.store.machines.collectAsState()
    val hub by app.hub.state.collectAsState()
    val switches by app.hub.keySwitch.collectAsState()
    val settings by app.store.settings.collectAsState()
    val colors = rememberMachineColorIndices(hub, settings)
    var editingId by rememberSaveable { mutableStateOf<String?>(null) }
    var adding by rememberSaveable { mutableStateOf(false) }
    val editing = entries.firstOrNull { it.id == editingId }
    val firstRun = entries.isEmpty()
    val scroll = rememberScrollState()
    LaunchedEffect(adding, editingId) {
        if (adding || editingId != null) scroll.scrollTo(0)
    }
    val views = remember(hub.machines) { hub.machines.associateBy { it.entry.id } }
    val oldKeys = remember(hub.machines) { hub.machines.filter { it.snap.usesLegacyKey } }
    val peersByConnection = remember(hub.cores, hub.machines) {
        val direct = hub.machines.mapNotNullTo(hashSetOf()) { it.localCoreId }
        hub.cores.filter { it.peerAlias != null && it.coreId !in direct }.groupBy { it.connId }
    }

    fun setColor(coreId: String, index: Int) {
        if (settings.machineColors[coreId] == index) return
        app.store.updateSettings { it.copy(machineColors = it.machineColors + (coreId to index)) }
    }

    Column(Modifier.fillMaxSize().background(K.canvas)) {
        if (!embedded) {
            KeepPageHeader(stringResource(R.string.mc_title), onBack) {
                if (!firstRun && !adding && editing == null) IconButton(onClick = { adding = true }) {
                    Icon(Icons.Default.Add, stringResource(R.string.mc_add), tint = K.fg)
                }
            }
        }
        Column(
            Modifier.fillMaxSize().imePadding().verticalScroll(scroll).wrapContentWidth()
                .widthIn(max = 640.dp).fillMaxWidth().padding(16.dp),
        ) {
            if (firstRun) {
                Text(stringResource(R.string.flow_machine_setup), color = K.fg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                Text(stringResource(R.string.flow_machine_setup_help), color = K.muted, fontSize = 14.sp,
                    modifier = Modifier.padding(top = 4.dp, bottom = 12.dp))
                PhoneKeyCard(app)
                Spacer(Modifier.height(12.dp))
            }
            NetworkPermissionNotice()
            if (embedded && !firstRun && !adding && editing == null) {
                KButton(stringResource(R.string.mc_add), { adding = true }, Modifier.align(Alignment.End).heightIn(min = 48.dp),
                    icon = Icons.Default.Add)
                Spacer(Modifier.height(12.dp))
            }
            if (firstRun || adding || editing != null) key(editingId) {
                MachineForm(
                    initial = editing,
                    onCancel = if (firstRun) null else ({ adding = false; editingId = null }),
                    onSave = { m ->
                        app.store.upsertMachine(m)
                        adding = false
                        editingId = null
                        WatchService.sync(app)
                    },
                    onDelete = editing?.let { e -> { app.store.removeMachine(e.id); editingId = null; WatchService.sync(app) } },
                )
                Spacer(Modifier.height(16.dp))
            }
            if (oldKeys.isNotEmpty()) {
                Text(stringResource(R.string.bio_switch_help), color = K.muted, fontSize = 13.sp)
                KButton(
                    stringResource(R.string.bio_switch_all),
                    { app.hub.switchMachineKeys(oldKeys.map { it.entry.id }) },
                    Modifier.padding(top = 4.dp),
                    tone = Tone.Quiet,
                    enabled = switches.pending.isEmpty() && oldKeys.any { it.snap.status is ConnStatus.Online },
                )
                Spacer(Modifier.height(12.dp))
            }
            for (e in entries) {
                key(e.id) {
                    MachineCard(
                        app, e, views[e.id], switches.issues[e.id], e.id in switches.pending,
                        colors, peersByConnection[e.id].orEmpty(), ::setColor,
                        canSwitch = switches.pending.isEmpty(),
                        onSwitch = { app.hub.switchMachineKeys(listOf(e.id)) },
                        onEdit = { editingId = e.id; adding = false },
                    )
                }
                Spacer(Modifier.height(12.dp))
            }
            if (!firstRun) {
                PhoneKeyCard(app)
                Spacer(Modifier.height(12.dp))
                NotificationPermissionNotice()
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PhoneKeyCard(app: KeepApp) {
    val ctx = LocalContext.current
    val deviceKey = app.store.deviceKey
    val generation by deviceKey.generation.collectAsState()
    var retry by remember { mutableIntStateOf(0) }
    var openingLockSettings by rememberSaveable { mutableStateOf(false) }
    LifecycleResumeEffect(Unit) {
        if (openingLockSettings) {
            openingLockSettings = false
            retry++
            app.hub.retryKeys()
        }
        onPauseOrDispose {}
    }
    val result by produceState<Result<DeviceKeyInfo>?>(null, deviceKey, retry, generation) {
        value = null
        value = withContext(Dispatchers.IO) { runCatching { deviceKey.publicKeyInfo() } }
    }
    val keyInfo = result?.getOrNull()?.takeIf { it.generation == generation }
    val publicKeyLabel = stringResource(R.string.mc_public_key)
    val shareLabel = stringResource(R.string.mc_share_key)
    var showKey by rememberSaveable { mutableStateOf(false) }
    val resources = androidx.compose.ui.platform.LocalResources.current
    fun copyPublicMaterial(label: String, value: String) {
        val clipboard = ctx.getSystemService(ClipboardManager::class.java) ?: return
        clipboard.setPrimaryClip(ClipData.newPlainText(label, value))
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            Toast.makeText(ctx, resources.getString(R.string.flow_copied, label), Toast.LENGTH_SHORT).show()
        }
    }
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(16.dp)) {
        Text(stringResource(R.string.mc_ssh_key), color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(4.dp))
        val protection = if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            R.string.bio_key_protection_credential
        } else {
            R.string.bio_key_protection
        }
        Text(stringResource(protection), color = K.muted, fontSize = 13.sp)
        if (keyInfo == null) {
            Spacer(Modifier.height(10.dp))
            if (result?.isFailure != true) {
                Text(stringResource(R.string.bio_key_loading), color = K.muted, fontSize = 13.sp)
            } else {
                val lockMissing = ctx.getSystemService(KeyguardManager::class.java)?.isDeviceSecure == false
                val help = when {
                    lockMissing -> R.string.flow_screen_lock_required
                    generation != 0L -> R.string.bio_key_reset_pending
                    else -> R.string.bio_key_unavailable_help
                }
                FlowError(stringResource(help))
                FlowRow(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (lockMissing) KButton(stringResource(R.string.flow_screen_lock_settings), {
                        openingLockSettings = true
                        ctx.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS))
                    }, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Primary)
                    KButton(stringResource(R.string.bio_key_retry), { retry++; app.hub.retryKeys() },
                        modifier = Modifier.heightIn(min = 48.dp), tone = if (lockMissing) Tone.Neutral else Tone.Primary)
                }
            }
        } else {
            val key = keyInfo.openssh
            val software = keyInfo.security == DeviceKeySecurity.Software
            val storageLabel = when (keyInfo.security) {
                DeviceKeySecurity.StrongBox -> R.string.bio_key_storage_strongbox
                DeviceKeySecurity.TrustedEnvironment, DeviceKeySecurity.Hardware -> R.string.bio_key_storage_hardware
                DeviceKeySecurity.Software -> R.string.bio_key_storage_software
                DeviceKeySecurity.Unknown -> R.string.bio_key_storage_unknown
            }
            Spacer(Modifier.height(4.dp))
            Text(stringResource(storageLabel), color = if (software) K.blocked else K.muted, fontSize = 13.sp)
            if (software) {
                Text(stringResource(R.string.bio_key_storage_software_note), color = K.muted, fontSize = 13.sp)
            }
            Spacer(Modifier.height(10.dp))
            if (keyInfo.generation != 0L) {
                Text(stringResource(R.string.bio_key_reset_complete), color = K.blocked, fontSize = 13.sp)
            }
            Text(stringResource(R.string.flow_install_command_help), color = K.muted, fontSize = 14.sp)
            Spacer(Modifier.height(10.dp))
            KButton(stringResource(R.string.mc_copy_install_command), {
                val file = "~/.ssh/authorized_keys"
                val cmd = "umask 077; mkdir -p ~/.ssh && " +
                    "(grep -Fqx '$key' $file 2>/dev/null || printf '\\n%s\\n' '$key' >> $file) && chmod 600 $file"
                copyPublicMaterial(resources.getString(R.string.mc_install_command), cmd)
            }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), tone = Tone.Primary, icon = Icons.Default.ContentCopy)
            KButton(stringResource(if (showKey) R.string.flow_hide_public_key else R.string.flow_show_public_key),
                { showKey = !showKey }, modifier = Modifier.padding(top = 8.dp).heightIn(min = 48.dp),
                tone = Tone.Neutral)
            if (showKey) {
                Text(
                    key,
                    color = K.fg,
                    fontFamily = Mono,
                    fontSize = 12.sp,
                    modifier = Modifier.fillMaxWidth().background(K.input).padding(10.dp),
                )
                FlowRow(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    KButton(stringResource(R.string.flow_copy_public_key), { copyPublicMaterial(publicKeyLabel, key) },
                        modifier = Modifier.heightIn(min = 48.dp), icon = Icons.Default.ContentCopy)
                    IconButton(onClick = {
                        ctx.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain")
                            .putExtra(Intent.EXTRA_TEXT, key), shareLabel))
                    }) {
                        Icon(Icons.Default.Share, shareLabel, tint = K.muted)
                    }
                }
            }
        }
    }
}

@Composable
private fun MachineCard(
    app: KeepApp,
    e: MachineEntry,
    machine: MachineView?,
    issue: KeySwitchIssue?,
    switching: Boolean,
    colors: Map<String, Int>,
    peers: List<CoreRoute>,
    onColor: (String, Int) -> Unit,
    canSwitch: Boolean,
    onSwitch: () -> Unit,
    onEdit: () -> Unit,
) {
    val snap = machine?.snap
    val st = snap?.status ?: ConnStatus.Idle
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(16.dp)) {
        Text(e.label, color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        Row(verticalAlignment = Alignment.CenterVertically) {
            val (c, label) = when (st) {
                is ConnStatus.Online -> K.done to R.string.mc_online
                is ConnStatus.Connecting -> K.working to R.string.mc_connecting
                is ConnStatus.NeedsHostKey -> K.blocked to R.string.mc_confirm_host_key
                is ConnStatus.HostKeyChanged -> K.error to R.string.mc_host_key_changed
                ConnStatus.KeyLocked -> K.blocked to R.string.bio_key_locked
                ConnStatus.KeyUnavailable -> K.error to R.string.bio_key_unavailable
                is ConnStatus.Failed -> K.error to R.string.mc_offline
                ConnStatus.Idle -> K.idle to R.string.mc_idle
            }
            StatusDot(c)
            Spacer(Modifier.width(10.dp))
            Text(stringResource(label), color = K.fg, fontSize = 13.sp)
        }
        Spacer(Modifier.height(4.dp))
        Text("${e.user}@${e.host}:${e.port}", color = K.muted, fontSize = 13.sp, fontFamily = Mono)
        when (st) {
            is ConnStatus.Online -> {
                val i = st.info
                Text(
                    if (i.keepd.available) stringResource(R.string.mc_core_and_keepd, i.coreVersion, i.keepd.version.orEmpty())
                    else stringResource(R.string.mc_core_without_keepd, i.coreVersion, i.keepd.error.orEmpty()),
                    color = K.dim,
                    fontSize = 12.sp,
                )
            }
            ConnStatus.KeyLocked -> {
                Spacer(Modifier.height(8.dp))
                Text(stringResource(R.string.bio_key_locked_help), color = K.muted, fontSize = 13.sp)
                KButton(stringResource(R.string.bio_unlock_action), app.hub::unlockKey, tone = Tone.Primary)
            }
            ConnStatus.KeyUnavailable -> {
                Spacer(Modifier.height(8.dp))
                Text(stringResource(R.string.bio_key_unavailable_help), color = K.muted, fontSize = 13.sp)
                KButton(stringResource(R.string.bio_key_retry), app.hub::retryKeys, tone = Tone.Quiet)
            }
            is ConnStatus.Failed -> {
                Spacer(Modifier.height(8.dp))
                Text(st.message, color = K.error, fontSize = 13.sp)
                Text(stringResource(R.string.flow_machine_retry_help), color = K.muted, fontSize = 13.sp,
                    modifier = Modifier.padding(top = 4.dp, bottom = 8.dp))
                KButton(stringResource(R.string.flow_machine_retry), { app.hub.conn(e.id)?.kick() },
                    modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Neutral)
            }
            is ConnStatus.NeedsHostKey -> {
                Spacer(Modifier.height(8.dp))
                Text(stringResource(R.string.mc_first_fingerprint), color = K.muted, fontSize = 12.sp)
                Text(st.fingerprint, color = K.fg, fontFamily = Mono, fontSize = 12.sp, modifier = Modifier.padding(vertical = 6.dp))
                KButton(stringResource(R.string.mc_trust), { app.hub.conn(e.id)?.acceptHostKey(st.fingerprint) }, tone = Tone.Primary)
            }
            is ConnStatus.HostKeyChanged -> {
                Spacer(Modifier.height(8.dp))
                Text(stringResource(R.string.mc_changed_fingerprint), color = K.error, fontSize = 12.sp)
                Text(stringResource(R.string.mc_compare_fingerprints, st.expected, st.actual),
                    color = K.fg, fontFamily = Mono, fontSize = 11.sp, modifier = Modifier.padding(vertical = 6.dp),
                )
                KButton(stringResource(R.string.mc_trust_new), { app.hub.conn(e.id)?.acceptHostKey(st.actual) }, tone = Tone.Danger)
            }
            else -> {}
        }
        KButton(stringResource(R.string.mc_edit), onEdit, modifier = Modifier.heightIn(min = 48.dp), icon = Icons.Default.Edit)
        val coreId = machine?.localCoreId
        MachineColorPicker(e.label, coreId?.let(colors::get)) { index -> if (coreId != null) onColor(coreId, index) }
        for (peer in peers) {
            key(peer.coreId) {
                MachineColorPicker(peer.machineName, colors[peer.coreId], showName = true) { onColor(peer.coreId, it) }
            }
        }
        if (snap?.usesLegacyKey == true) {
            Spacer(Modifier.height(8.dp))
            val signedInWithNewKey = st is ConnStatus.Online && !st.info.usedLegacyKey
            Text(stringResource(if (signedInWithNewKey) R.string.bio_old_key_remains else R.string.bio_uses_old_key),
                color = K.blocked, fontSize = 13.sp)
            if (issue != null) {
                val message = when (issue) {
                    KeySwitchIssue.Locked -> R.string.bio_switch_locked
                    KeySwitchIssue.Offline -> R.string.bio_switch_offline
                    KeySwitchIssue.Unmanaged -> R.string.bio_switch_unmanaged
                    KeySwitchIssue.Failed -> R.string.bio_switch_failed
                }
                Text(stringResource(message), color = K.muted, fontSize = 13.sp)
            }
            KButton(
                stringResource(when {
                    switching -> R.string.bio_switch_in_progress
                    signedInWithNewKey -> R.string.bio_remove_old_key
                    else -> R.string.bio_switch_key
                }),
                onSwitch,
                tone = Tone.Quiet,
                enabled = canSwitch && st is ConnStatus.Online,
            )
            if (signedInWithNewKey) KButton(stringResource(R.string.bio_old_key_removed),
                { app.hub.confirmOldKeyRemoved(e.id) }, tone = Tone.Quiet, enabled = canSwitch)
        }
    }
}

@Composable
private fun MachineColorPicker(name: String, index: Int?, showName: Boolean = false, onColor: (Int) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val swatch = index?.let(machinePalette::get)
    val isLight = K.isLight
    val changeLabel = stringResource(R.string.machine_color_change_for, name)
    val current = stringResource(swatch?.label ?: R.string.machine_color_unknown)
    Box {
        Row(
            Modifier.heightIn(min = 48.dp).keepClickable(enabled = swatch != null, onClick = { open = true })
                .semantics { contentDescription = changeLabel; stateDescription = current }
                .padding(horizontal = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            StatusDot(swatch?.color(isLight) ?: K.dim, size = 10.dp)
            SidebarText(
                when {
                    swatch == null -> current
                    showName -> name
                    else -> stringResource(R.string.machine_color_change)
                },
                K.muted,
                modifier = Modifier.weight(1f, fill = false),
            )
            if (swatch != null) Icon(Icons.Default.ExpandMore, contentDescription = null, tint = K.muted, modifier = Modifier.width(18.dp))
        }
        DropdownMenu(expanded = open && swatch != null, onDismissRequest = { open = false },
            shape = RectangleShape, containerColor = K.popover) {
            for ((position, option) in machinePalette.withIndex()) {
                val chosen = index == position
                DropdownMenuItem(
                    text = { Text(stringResource(option.label), color = K.fg) },
                    onClick = {
                        open = false
                        onColor(position)
                    },
                    leadingIcon = { StatusDot(option.color(isLight), size = 12.dp) },
                    trailingIcon = if (chosen) ({ Icon(Icons.Default.Check, contentDescription = null, tint = K.fg) }) else null,
                    modifier = Modifier.semantics { selected = chosen },
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MachineForm(
    initial: MachineEntry?,
    onCancel: (() -> Unit)?,
    onSave: (MachineEntry) -> Unit,
    onDelete: (() -> Unit)?,
) {
    val label = rememberTextFieldState(initial?.label.orEmpty())
    val host = rememberTextFieldState(initial?.host.orEmpty())
    val port = rememberTextFieldState((initial?.port ?: 22).toString())
    val user = rememberTextFieldState(initial?.user.orEmpty())
    val hostText = host.text.toString().trim()
    val userText = user.text.toString().trim()
    val portNum = port.text.toString().toIntOrNull()
    val portOk = portNum != null && portNum in 1..65535
    val ok = hostText.isNotEmpty() && userText.isNotEmpty() && portOk
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(16.dp)) {
        Text(stringResource(if (initial == null) R.string.mc_add else R.string.mc_edit), color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        Text(stringResource(R.string.flow_machine_form_help), color = K.muted, fontSize = 14.sp,
            modifier = Modifier.padding(top = 4.dp, bottom = 12.dp))
        KField(host, stringResource(R.string.flow_machine_host), placeholder = stringResource(R.string.mc_host_example), keyboard = KeyboardType.Uri)
        Text(stringResource(R.string.flow_machine_host_help), color = K.muted, fontSize = 13.sp,
            modifier = Modifier.padding(top = 4.dp, bottom = 10.dp))
        KField(user, stringResource(R.string.flow_machine_user), placeholder = stringResource(R.string.mc_user_example))
        Spacer(Modifier.height(10.dp))
        KField(
            port,
            stringResource(R.string.flow_machine_port),
            keyboard = KeyboardType.Number,
            invalid = !portOk,
            inputTransformation = { if (!asCharSequence().all(Char::isDigit)) revertAllChanges() },
        )
        if (!portOk) FlowError(stringResource(R.string.flow_machine_port_error))
        Spacer(Modifier.height(10.dp))
        KField(label, stringResource(R.string.flow_machine_name), placeholder = hostText.ifBlank { stringResource(R.string.mc_name_example) })
        Spacer(Modifier.height(16.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            KButton(stringResource(if (initial == null) R.string.flow_machine_connect else R.string.mc_save), {
                val savedPort = portNum ?: return@KButton
                onSave(
                    MachineEntry(
                        id = initial?.id ?: UUID.randomUUID().toString(),
                        label = label.text.toString().trim().ifBlank { hostText },
                        host = hostText,
                        port = savedPort,
                        user = userText,
                        pinnedHostKey = initial?.takeIf { it.host == hostText && it.port == savedPort }?.pinnedHostKey,
                    ),
                )
            }, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Primary, enabled = ok)
            if (onCancel != null) KButton(stringResource(R.string.mc_cancel), onCancel, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet)
            if (onDelete != null) KButton(stringResource(R.string.mc_remove), onDelete, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Danger)
        }
    }
}
