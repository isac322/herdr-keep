package io.github.isac322.keep.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.data.ConnStatus
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.MachineEntry
import io.github.isac322.keep.notify.WatchService
import java.util.UUID

@Composable
private fun ScreenHeader(title: String, onBack: (() -> Unit)?, trailing: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().background(K.chrome).height(52.dp), verticalAlignment = Alignment.CenterVertically) {
        if (onBack != null) KIcon(Icons.AutoMirrored.Filled.ArrowBack, "Back", onBack, tint = K.fg) else Spacer(Modifier.width(16.dp))
        Text(title, color = K.fg, fontSize = 17.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
        trailing()
    }
    Divider()
}

@Composable
fun MachinesScreen(app: KeepApp, onBack: (() -> Unit)?) {
    val entries by app.store.machines.collectAsState()
    val hub by app.hub.state.collectAsState()
    var editing by remember { mutableStateOf<MachineEntry?>(null) }
    var adding by remember { mutableStateOf(entries.isEmpty()) }

    Column(Modifier.fillMaxSize().background(K.canvas)) {
        ScreenHeader("Machines", onBack) {
            KIcon(Icons.Default.Add, "Add machine", { adding = true; editing = null }, tint = K.fg)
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

@Composable
private fun PhoneKeyCard(app: KeepApp) {
    val ctx = LocalContext.current
    val key = remember { runCatching { app.store.publicKey() }.getOrElse { "error: ${it.message}" } }
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(16.dp)) {
        Text("This phone's SSH key", color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(4.dp))
        Text("Add it to ~/.ssh/authorized_keys on each machine.", color = K.muted, fontSize = 13.sp)
        Spacer(Modifier.height(10.dp))
        Text(
            key,
            color = K.fg,
            fontFamily = Mono,
            fontSize = 11.sp,
            modifier = Modifier.fillMaxWidth().background(K.input).padding(10.dp).semantics { contentDescription = "Public key" },
        )
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            KButton("Copy", {
                ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("ssh key", key))
            }, icon = Icons.Default.ContentCopy)
            KButton("Copy install command", {
                val cmd = "mkdir -p ~/.ssh && echo '$key' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
                ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("install", cmd))
            }, tone = Tone.Quiet)
            KIcon(Icons.Default.Share, "Share key", {
                ctx.startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, key), "Share key"))
            })
        }
    }
}

@Composable
private fun MachineCard(app: KeepApp, e: MachineEntry, st: ConnStatus, onEdit: () -> Unit) {
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).clickable(onClick = onEdit).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            val (c, label) = when (st) {
                is ConnStatus.Online -> K.done to "Online"
                is ConnStatus.Connecting -> K.working to "Connecting"
                is ConnStatus.NeedsHostKey -> K.blocked to "Confirm host key"
                is ConnStatus.HostKeyChanged -> K.error to "Host key changed"
                is ConnStatus.Failed -> K.error to "Offline"
                ConnStatus.Idle -> K.idle to "Idle"
            }
            StatusDot(c, pulse = st is ConnStatus.Connecting)
            Spacer(Modifier.width(10.dp))
            Text(e.label, color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            Text(label, color = c, fontSize = 12.sp)
        }
        Spacer(Modifier.height(4.dp))
        Text("${e.user}@${e.host}:${e.port}", color = K.muted, fontSize = 13.sp, fontFamily = Mono)
        when (st) {
            is ConnStatus.Online -> {
                val i = st.info
                Text(
                    "herdr-core ${i.coreVersion}" + if (i.keepdAvailable) " · keepd ${i.keepdVersion}" else " · Keep off: ${i.keepdError}",
                    color = K.dim,
                    fontSize = 12.sp,
                )
            }
            is ConnStatus.Failed -> {
                Text(st.message, color = K.error, fontSize = 12.sp)
                val ctx = LocalContext.current
                if (android.os.Build.VERSION.SDK_INT >= 37 &&
                    ctx.checkSelfPermission(android.Manifest.permission.ACCESS_LOCAL_NETWORK) != android.content.pm.PackageManager.PERMISSION_GRANTED
                ) {
                    Spacer(Modifier.height(8.dp))
                    Text("Machines on your Wi-Fi need the Nearby devices permission (VPN addresses don't).", color = K.muted, fontSize = 12.sp)
                    KButton("Open app permissions", {
                        ctx.startActivity(
                            Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                                .setData(android.net.Uri.fromParts("package", ctx.packageName, null)),
                        )
                    }, tone = Tone.Quiet)
                }
            }
            is ConnStatus.NeedsHostKey -> {
                Spacer(Modifier.height(8.dp))
                Text("First connection. Check this fingerprint matches the machine (ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub):", color = K.muted, fontSize = 12.sp)
                Text(st.fingerprint, color = K.fg, fontFamily = Mono, fontSize = 12.sp, modifier = Modifier.padding(vertical = 6.dp))
                KButton("Trust and connect", { app.hub.conn(e.id)?.acceptHostKey(st.fingerprint) }, tone = Tone.Primary)
            }
            is ConnStatus.HostKeyChanged -> {
                Spacer(Modifier.height(8.dp))
                Text("The machine's host key changed. If you did not reinstall it, someone may be intercepting the connection.", color = K.error, fontSize = 12.sp)
                Text("was ${st.expected}\nnow ${st.actual}", color = K.fg, fontFamily = Mono, fontSize = 11.sp, modifier = Modifier.padding(vertical = 6.dp))
                KButton("Trust the new key", { app.hub.conn(e.id)?.acceptHostKey(st.actual) }, tone = Tone.Danger)
            }
            else -> {}
        }
    }
}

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
        Text(if (initial == null) "Add machine" else "Edit machine", color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(12.dp))
        KField(host, "Host", placeholder = "10.0.0.2 or mac.local", keyboard = KeyboardType.Uri)
        Spacer(Modifier.height(10.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            KField(user, "User", Modifier.weight(1f), placeholder = "you")
            KField(
                port,
                "Port",
                Modifier.widthIn(max = 100.dp),
                keyboard = KeyboardType.Number,
                invalid = !portOk,
                inputTransformation = { if (!asCharSequence().all(Char::isDigit)) revertAllChanges() },
            )
        }
        Spacer(Modifier.height(10.dp))
        KField(label, "Name", placeholder = hostText.ifBlank { "My Mac" })
        Spacer(Modifier.height(16.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            KButton("Save", {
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
            }, tone = Tone.Primary, enabled = ok)
            if (onCancel != null) KButton("Cancel", onCancel, tone = Tone.Quiet)
            Box(Modifier.weight(1f))
            if (onDelete != null) KButton("Remove", onDelete, tone = Tone.Danger)
        }
    }
}

@Composable
fun SettingsScreen(app: KeepApp, onBack: () -> Unit, onMachines: () -> Unit) {
    val s by app.store.settings.collectAsState()
    Column(Modifier.fillMaxSize().background(K.canvas)) {
        ScreenHeader("Settings", onBack)
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState()).wrapContentWidth()
                .widthIn(max = 640.dp).padding(16.dp),
        ) {
            Row(
                Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).clickable(onClick = onMachines)
                    .heightIn(min = 52.dp).padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Machines", color = K.fg, fontSize = 15.sp, modifier = Modifier.weight(1f))
                Text("${app.store.machines.value.size}", color = K.muted)
            }
            SettingsSection("Terminal")
            Text("Terminal size", color = K.fg, fontSize = 14.sp)
            Text(
                "Fit to phone redraws the agent at the phone's width; the desktop pane follows until you use it there again. " +
                    "Keep desktop size never resizes and scales the text to fit.",
                color = K.muted,
                fontSize = 12.sp,
                modifier = Modifier.padding(top = 2.dp, bottom = 8.dp),
            )
            Segmented(listOf(FitMode.Phone to "Fit to phone", FitMode.Desktop to "Keep desktop size"), s.fitMode) { m ->
                app.store.updateSettings { it.copy(fitMode = m) }
            }
            Spacer(Modifier.height(16.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("Font size", color = K.fg, fontSize = 14.sp, modifier = Modifier.weight(1f))
                KIcon(Icons.Default.Remove, "Smaller text", { app.store.updateSettings { it.copy(fontSizeSp = (it.fontSizeSp - 0.5f).coerceAtLeast(7f)) } }, tint = K.fg)
                Text("${"%.1f".format(s.fontSizeSp)}sp", color = K.fg, fontFamily = Mono, fontSize = 14.sp, modifier = Modifier.widthIn(min = 56.dp))
                KIcon(Icons.Default.Add, "Larger text", { app.store.updateSettings { it.copy(fontSizeSp = (it.fontSizeSp + 0.5f).coerceAtMost(22f)) } }, tint = K.fg)
            }
            Text("Pinch the terminal to change it too.", color = K.dim, fontSize = 12.sp)
            SettingsSection("Alerts")
            Toggle("Stay connected in the background", "Shows a quiet ongoing notification so alerts arrive while the app is closed.", s.backgroundAlerts) { v ->
                app.store.updateSettings { it.copy(backgroundAlerts = v) }
                WatchService.sync(app)
            }
            Toggle("Alert when a turn finishes", "Besides approvals and questions.", s.alertOnDone) { v ->
                app.store.updateSettings { it.copy(alertOnDone = v) }
            }
            SettingsSection("About")
            Text("Keep for Android 0.1.0", color = K.muted, fontSize = 13.sp)
            Text("Bundled fonts: JetBrains Mono (OFL), Nerd Fonts symbols (MIT/OFL), Noto Sans Symbols 2 (OFL).", color = K.dim, fontSize = 12.sp)
        }
    }
}

@Composable
private fun SettingsSection(title: String) {
    Text(title.uppercase(), color = K.dim, fontSize = 11.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.8.sp, modifier = Modifier.padding(top = 28.dp, bottom = 10.dp))
}

@Composable
private fun Toggle(title: String, body: String, value: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable { onChange(!value) }.padding(vertical = 8.dp).semantics { contentDescription = title },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, color = K.fg, fontSize = 14.sp)
            Text(body, color = K.muted, fontSize = 12.sp)
        }
        Spacer(Modifier.width(12.dp))
        Switch(
            value,
            onChange,
            colors = SwitchDefaults.colors(checkedTrackColor = K.accent, checkedThumbColor = androidx.compose.ui.graphics.Color.White, uncheckedTrackColor = K.raised, uncheckedThumbColor = K.muted, uncheckedBorderColor = K.border),
        )
    }
}
