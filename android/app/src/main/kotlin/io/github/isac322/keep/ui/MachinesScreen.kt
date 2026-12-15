package io.github.isac322.keep.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.notify.WatchService
import java.util.UUID

@Composable
fun MachinesScreen(app: KeepApp, onBack: (() -> Unit)?) {
    val entries by app.store.machines.collectAsState()
    val hub by app.hub.state.collectAsState()
    var editing by remember { mutableStateOf<MachineEntry?>(null) }
    var adding by remember { mutableStateOf(entries.isEmpty()) }

    Column(Modifier.fillMaxSize().background(K.canvas)) {
        KeepPageHeader(stringResource(R.string.mc_title), onBack) {
            IconButton(onClick = { adding = true; editing = null }) {
                Icon(Icons.Default.Add, stringResource(R.string.mc_add), tint = K.fg)
            }
        }
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).wrapContentWidth()
                .widthIn(max = 640.dp).padding(16.dp),
        ) {
            PhoneKeyCard(app)
            Spacer(Modifier.height(20.dp))
            for (e in entries) {
                val st = hub.machines.firstOrNull { it.entry.id == e.id }?.snap?.status ?: ConnStatus.Idle
                MachineCard(app, e, st, onEdit = { editing = e; adding = false })
                Spacer(Modifier.height(12.dp))
            }
            if (adding || editing != null) {
                MachineForm(
                    initial = editing,
                    onCancel = if (entries.isEmpty() && editing == null) null else ({ adding = false; editing = null }),
                    onSave = { m ->
                        app.store.upsertMachine(m)
                        adding = false
                        editing = null
                        WatchService.sync(app)
                    },
                    onDelete = editing?.let { e -> { app.store.removeMachine(e.id); editing = null; WatchService.sync(app) } },
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PhoneKeyCard(app: KeepApp) {
    val ctx = LocalContext.current
    val result = remember { runCatching { app.store.publicKey() } }
    val key = result.getOrElse { stringResource(R.string.mc_key_error, it.message.orEmpty()) }
    val publicKeyLabel = stringResource(R.string.mc_public_key)
    val shareLabel = stringResource(R.string.mc_share_key)
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(16.dp)) {
        Text(stringResource(R.string.mc_ssh_key), color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(4.dp))
        Text(stringResource(R.string.mc_ssh_key_help), color = K.muted, fontSize = 13.sp)
        Spacer(Modifier.height(10.dp))
        Text(
            key,
            color = K.fg,
            fontFamily = Mono,
            fontSize = 11.sp,
            modifier = Modifier.fillMaxWidth().background(K.input).padding(10.dp).semantics { contentDescription = publicKeyLabel },
        )
        Spacer(Modifier.height(10.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            KButton(stringResource(R.string.mc_copy), {
                ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(publicKeyLabel, key))
            }, modifier = Modifier.heightIn(min = 48.dp), icon = Icons.Default.ContentCopy)
            KButton(stringResource(R.string.mc_copy_install_command), {
                val cmd = "mkdir -p ~/.ssh && echo '$key' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
                ctx.getSystemService(ClipboardManager::class.java)
                    .setPrimaryClip(ClipData.newPlainText(ctx.getString(R.string.mc_install_command), cmd))
            }, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet)
            IconButton(onClick = {
                ctx.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, key), shareLabel))
            }) {
                Icon(Icons.Default.Share, shareLabel, tint = K.muted)
            }
        }
    }
}

@Composable
private fun MachineCard(app: KeepApp, e: MachineEntry, st: ConnStatus, onEdit: () -> Unit) {
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).clickable(onClick = onEdit).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            val (c, label) = when (st) {
                is ConnStatus.Online -> K.done to R.string.mc_online
                is ConnStatus.Connecting -> K.working to R.string.mc_connecting
                is ConnStatus.NeedsHostKey -> K.blocked to R.string.mc_confirm_host_key
                is ConnStatus.HostKeyChanged -> K.error to R.string.mc_host_key_changed
                is ConnStatus.Failed -> K.error to R.string.mc_offline
                ConnStatus.Idle -> K.idle to R.string.mc_idle
            }
            StatusDot(c, pulse = st is ConnStatus.Connecting)
            Spacer(Modifier.width(10.dp))
            Text(e.label, color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            Text(stringResource(label), color = c, fontSize = 12.sp)
        }
        Spacer(Modifier.height(4.dp))
        Text("${e.user}@${e.host}:${e.port}", color = K.muted, fontSize = 13.sp, fontFamily = Mono)
        when (st) {
            is ConnStatus.Online -> {
                val i = st.info
                Text(
                    if (i.keepdAvailable) stringResource(R.string.mc_core_and_keepd, i.coreVersion, i.keepdVersion.orEmpty())
                    else stringResource(R.string.mc_core_without_keepd, i.coreVersion, i.keepdError.orEmpty()),
                    color = K.dim,
                    fontSize = 12.sp,
                )
            }
            is ConnStatus.Failed -> {
                Text(st.message, color = K.error, fontSize = 12.sp)
                val ctx = LocalContext.current
                if (Build.VERSION.SDK_INT >= 37 &&
                    ctx.checkSelfPermission(android.Manifest.permission.ACCESS_LOCAL_NETWORK) != PackageManager.PERMISSION_GRANTED
                ) {
                    Spacer(Modifier.height(8.dp))
                    Text(stringResource(R.string.mc_nearby_permission), color = K.muted, fontSize = 12.sp)
                    KButton(stringResource(R.string.mc_open_permissions), {
                        ctx.startActivity(
                            Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                                .setData(Uri.fromParts("package", ctx.packageName, null)),
                        )
                    }, tone = Tone.Quiet)
                }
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
    val label = remember(initial) { TextFieldState(initial?.label ?: "") }
    val host = remember(initial) { TextFieldState(initial?.host ?: "") }
    val port = remember(initial) { TextFieldState((initial?.port ?: 22).toString()) }
    val user = remember(initial) { TextFieldState(initial?.user ?: "") }
    val hostText = host.text.toString().trim()
    val userText = user.text.toString().trim()
    val portNum = port.text.toString().toIntOrNull()
    val portOk = portNum != null && portNum in 1..65535
    val ok = hostText.isNotEmpty() && userText.isNotEmpty() && portOk
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(16.dp)) {
        Text(stringResource(if (initial == null) R.string.mc_add else R.string.mc_edit), color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(12.dp))
        KField(host, stringResource(R.string.mc_host), placeholder = stringResource(R.string.mc_host_example), keyboard = KeyboardType.Uri)
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            KField(user, stringResource(R.string.mc_user), Modifier.weight(1f), placeholder = stringResource(R.string.mc_user_example))
            KField(
                port,
                stringResource(R.string.mc_port),
                Modifier.widthIn(max = 100.dp),
                keyboard = KeyboardType.Number,
                invalid = !portOk,
                inputTransformation = { if (!asCharSequence().all(Char::isDigit)) revertAllChanges() },
            )
        }
        Spacer(Modifier.height(10.dp))
        KField(label, stringResource(R.string.mc_name), placeholder = hostText.ifBlank { stringResource(R.string.mc_name_example) })
        Spacer(Modifier.height(16.dp))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            KButton(stringResource(R.string.mc_save), {
                onSave(
                    MachineEntry(
                        id = initial?.id ?: UUID.randomUUID().toString(),
                        label = label.text.toString().trim().ifBlank { hostText },
                        host = hostText,
                        port = portNum!!,
                        user = userText,
                        pinnedHostKey = initial?.takeIf { it.host == hostText && it.port == portNum }?.pinnedHostKey,
                    ),
                )
            }, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Primary, enabled = ok)
            if (onCancel != null) KButton(stringResource(R.string.mc_cancel), onCancel, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet)
            if (onDelete != null) KButton(stringResource(R.string.mc_remove), onDelete, modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Danger)
        }
    }
}
