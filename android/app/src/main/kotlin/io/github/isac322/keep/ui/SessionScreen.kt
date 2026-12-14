package io.github.isac322.keep.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.net.Uri
import android.util.Base64
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.SubdirectoryArrowRight
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.KeyboardReturn
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Snooze
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.data.Attention
import io.github.isac322.keep.data.ChildAgent
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Shelf
import io.github.isac322.keep.term.AttachState
import io.github.isac322.keep.term.TerminalCanvasView
import io.github.isac322.keep.term.TerminalController
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.str

data class TermTab(val address: String, val label: String, val status: String?, val child: ChildAgent? = null)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionScreen(app: KeepApp, session: Session, showBack: Boolean, onBack: () -> Unit, toast: (String) -> Unit) {
    val hub = app.hub
    val scope = rememberCoroutineScope()
    val conn = hub.conn(session.connId) ?: return
    val connState by conn.state.collectAsState()
    val settings by app.store.settings.collectAsState()
    val layout = connState.layouts[session.coreId]?.get(session.tabId)

    val tabs = remember(layout, session.children, connState.terminals) {
        val out = ArrayList<TermTab>()
        layout?.panes?.forEachIndexed { i, p ->
            val addr = hub.address(session, p.terminal)
            val rec = connState.terminals[addr]
            out += TermTab(addr, if (i == 0) (session.agent ?: rec?.foreground ?: "main") else (rec?.foreground ?: "pane ${i + 1}"), rec?.status)
        }
        for (c in session.children) {
            val addr = hub.address(session, c.address)
            if (out.none { it.address == addr }) {
                out += TermTab(addr, c.name ?: c.agent ?: c.address, c.status, c)
            }
        }
        out
    }
    var tabIndex by remember(session.key) { mutableIntStateOf(0) }
    val current = tabs.getOrNull(tabIndex.coerceAtMost((tabs.size - 1).coerceAtLeast(0)))

    // Opening a thread marks it seen and clears a woke banner, as on desktop.
    LaunchedEffect(session.key, session.lastTurn, session.attention) {
        try {
            if (session.unread || session.lastTurn > session.seenTurn) hub.markSeen(session)
            if (session.attention == Attention.Woke) hub.dismissWoke(session)
        } catch (e: Exception) {
            android.util.Log.w("KeepUi", "mark seen ${session.key}", e)
        }
    }
    DisposableEffect(session.key) {
        app.visibleSession.value = session.key
        onDispose { if (app.visibleSession.value == session.key) app.visibleSession.value = null }
    }

    var menu by remember { mutableStateOf(false) }
    var snoozeSheet by remember { mutableStateOf(false) }
    var renameOpen by remember { mutableStateOf(false) }
    var copyText by remember { mutableStateOf<String?>(null) }
    var settleConfirm by remember { mutableStateOf(false) }

    fun act(label: String, f: suspend () -> Unit) {
        scope.launch {
            runCatching { f() }.onFailure { toast("$label failed: ${it.message}") }
        }
    }

    val controller = current?.let { tab ->
        val c = remember(session.connId, tab.address) { TerminalController(conn, tab.address, settings.fitMode) }
        DisposableEffect(c) {
            c.start()
            onDispose { c.close() }
        }
        LaunchedEffect(settings.fitMode) { c.setFit(settings.fitMode) }
        c
    }

    Column(Modifier.fillMaxSize().background(K.canvas)) {
        // Header
        Row(
            Modifier.fillMaxWidth().background(K.chrome).height(52.dp).padding(end = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (showBack) KIcon(Icons.AutoMirrored.Filled.ArrowBack, "Back", onBack, tint = K.fg) else Spacer(Modifier.width(12.dp))
            StatusDot(statusColor(session), pulse = session.working)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f).clickable { renameOpen = true }) {
                Text(session.title, color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                val meta = listOfNotNull(
                    statusLabel(session),
                    layout?.spaceName?.takeIf { it.isNotBlank() },
                    session.branch?.takeIf { it.isNotBlank() },
                    session.machineName,
                ).joinToString(" · ")
                Text(meta, color = if (session.needsYou) statusColor(session) else K.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            val pinned = session.shelf == Shelf.Pinned
            KIcon(if (pinned) Icons.Filled.PushPin else Icons.Outlined.PushPin, if (pinned) "Unpin" else "Pin", {
                act("Pin") { hub.pin(session, !pinned) }
            }, tint = if (pinned) K.accentText else K.muted)
            KIcon(Icons.Default.Snooze, "Snooze", { snoozeSheet = true })
            Box {
                KIcon(Icons.Default.MoreVert, "More", { menu = true })
                DropdownMenu(menu, { menu = false }, containerColor = K.popover) {
                    @Composable
                    fun item(text: String, onClick: () -> Unit) = DropdownMenuItem(
                        text = { Text(text, color = K.fg, fontSize = 14.sp) },
                        onClick = {
                            menu = false
                            onClick()
                        },
                    )
                    if (session.shelf == Shelf.Settled) {
                        item("Unsettle") { act("Unsettle") { hub.unsettle(session) } }
                    } else {
                        item("Settle") { if (session.children.isNotEmpty()) settleConfirm = true else act("Settle") { hub.settle(session, false) } }
                    }
                    if (session.shelf == Shelf.Snoozed) item("Wake now") { act("Wake") { hub.wake(session) } }
                    item("Rename") { renameOpen = true }
                    current?.child?.let { child ->
                        item("End this helper") {
                            act("End helper") { hub.killChild(session, child.address) }
                            tabIndex = 0
                        }
                    }
                    if (!session.unloaded) item("Unload (keep resumable)") { act("Unload") { hub.unload(session) } }
                    item("Copy screen text") { copyText = controller?.copyText() ?: "" }
                    item(if (settings.fitMode == FitMode.Phone) "Keep desktop size" else "Fit to phone") {
                        app.store.updateSettings { it.copy(fitMode = if (it.fitMode == FitMode.Phone) FitMode.Desktop else FitMode.Phone) }
                    }
                    item("Archive") { act("Archive") { hub.archive(session) } }
                }
            }
        }
        if (tabs.size > 1) {
            Row(
                Modifier.fillMaxWidth().background(K.chrome).horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                tabs.forEachIndexed { i, t ->
                    val sel = i == tabIndex
                    Row(
                        Modifier
                            .heightIn(min = 36.dp)
                            .background(if (sel) K.canvas else Color.Transparent)
                            .clickable { tabIndex = i }
                            .padding(horizontal = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val c = when (t.status) {
                            "working" -> K.working
                            "blocked", "pending_approval", "awaiting_input" -> K.blocked
                            "error", "failed" -> K.error
                            "done", "completed" -> K.done
                            else -> K.idle
                        }
                        if (t.child != null) {
                            Icon(Icons.Default.SubdirectoryArrowRight, "Helper", tint = K.dim, modifier = Modifier.size(14.dp))
                            Spacer(Modifier.width(4.dp))
                        }
                        StatusDot(c, pulse = t.status == "working", size = 6.dp)
                        Spacer(Modifier.width(6.dp))
                        Text(t.label, color = if (sel) K.fg else K.muted, fontSize = 13.sp, maxLines = 1)
                    }
                }
            }
        }
        Divider()

        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                session.unloaded -> DormantCard(app, session, toast)
                controller == null -> CenterNote("Waiting for this thread's terminal…")
                // One view per attached terminal: the view's input sink is bound at creation.
                else -> key(controller) {
                    TerminalHost(controller, settings.fontSizeSp, settings.fitMode, onLongPress = { copyText = controller.copyText() }) { factor ->
                        app.store.updateSettings { it.copy(fontSizeSp = (it.fontSizeSp * factor).coerceIn(7f, 22f)) }
                    }
                }
            }
        }
        if (controller != null && !session.unloaded) {
            KeyBar(controller, toast)
            ComposeBar(controller, conn, current.address, toast)
        }
    }

    if (snoozeSheet) {
        SnoozeSheet(onDismiss = { snoozeSheet = false }) { until ->
            snoozeSheet = false
            act("Snooze") { hub.snooze(session, until) }
        }
    }
    if (renameOpen) {
        RenameDialog(session.title, onDismiss = { renameOpen = false }) { t ->
            renameOpen = false
            act("Rename") { hub.rename(session, t) }
        }
    }
    if (settleConfirm) {
        ConfirmDialog(
            title = "Settle thread",
            body = "This thread has ${session.children.size} helper agent(s). Keep them running or end them?",
            confirm = "End helpers",
            alt = "Keep helpers",
            onDismiss = { settleConfirm = false },
            onAlt = {
                settleConfirm = false
                act("Settle") { hub.settle(session, false) }
            },
        ) {
            settleConfirm = false
            act("Settle") { hub.settle(session, true) }
        }
    }
    copyText?.let { text ->
        val ctx = LocalContext.current
        ModalBottomSheet(onDismissRequest = { copyText = null }, containerColor = K.popover, sheetState = rememberBottomSheetState(SheetValue.Hidden, setOf(SheetValue.Hidden, SheetValue.Expanded))) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Select text", color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                KButton("Copy all", {
                    ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("terminal", text))
                    copyText = null
                }, tone = Tone.Quiet)
            }
            SelectionContainer {
                Text(
                    text,
                    color = K.fg,
                    fontFamily = TermMono,
                    fontSize = 12.sp,
                    modifier = Modifier.fillMaxWidth().heightIn(max = 560.dp).verticalScroll(rememberScrollState(Int.MAX_VALUE)).padding(16.dp),
                )
            }
        }
    }
}

@Composable
fun CenterNote(text: String, color: Color = K.muted) {
    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        Text(text, color = color, fontSize = 14.sp)
    }
}

@Composable
private fun TerminalHost(
    c: TerminalController,
    fontSp: Float,
    fit: FitMode,
    onLongPress: () -> Unit,
    onZoom: (Float) -> Unit,
) {
    val frame by c.frame.collectAsState()
    val state by c.state.collectAsState()
    val fitCols = if (fit == FitMode.Desktop) frame?.cols?.toInt() ?: 0 else 0
    Box(Modifier.fillMaxSize().background(K.canvas).padding(start = 4.dp, end = 2.dp)) {
        AndroidView(
            modifier = Modifier.fillMaxSize().clipToBounds().semantics { contentDescription = "Terminal ${c.address}" },
            factory = { ctx ->
                TerminalCanvasView(ctx, object : TerminalCanvasView.Sink {
                    override fun onGrid(cols: Int, rows: Int) = c.onGrid(cols, rows)
                    override fun text(text: String, ctrl: Boolean, alt: Boolean) { c.text(text, ctrl, alt) }
                    override fun key(key: TermKey, ctrl: Boolean, alt: Boolean, shift: Boolean) { c.key(key, ctrl, alt, shift) }
                    override fun scroll(lines: Int) { c.scroll(lines) }
                    override fun longPress() = onLongPress()
                    override fun zoom(factor: Float) = onZoom(factor)
                    override fun takeModifiers() = c.takeModifiers()
                })
            },
            update = { v ->
                v.fontSizeSp = fontSp
                v.fitColumns = fitCols
                v.frame = frame
            },
        )
        val f = frame
        if (f != null && f.displayOffset > 0u) {
            Box(
                Modifier.align(Alignment.BottomEnd).padding(12.dp).size(44.dp).background(K.raised)
                    .border(1.dp, K.border).clickable { c.scrollToBottom() }
                    .semantics { contentDescription = "Jump to latest" },
                contentAlignment = Alignment.Center,
            ) { Icon(Icons.Default.KeyboardArrowDown, null, tint = K.fg) }
        }
        when (val s = state) {
            is AttachState.Connecting -> if (frame == null) CenterNote("Attaching…") else Banner("Reconnecting…", K.blocked)
            is AttachState.Error -> Banner("Couldn't attach: ${s.message}", K.error)
            is AttachState.Ended -> Banner(
                "Program ${s.reason}" + (s.exitCode?.let { " (exit $it)" } ?: ""),
                K.muted,
            )
            AttachState.Live -> {}
        }
    }
}

@Composable
private fun Banner(text: String, color: Color) {
    Box(Modifier.fillMaxWidth().background(K.popover).padding(horizontal = 16.dp, vertical = 10.dp)) {
        Text(text, color = color, fontSize = 13.sp)
    }
}

private data class BarKey(val label: String, val desc: String, val icon: ImageVector? = null, val action: (TerminalController) -> Unit)

/**
 * Two fixed rows that always fit the narrowest cover screen: the keys agents
 * ask for most, and a second set behind ⋯. Ctrl/Alt latch for the next key.
 */
@Composable
private fun KeyBar(c: TerminalController, toast: (String) -> Unit) {
    val ctrl by c.ctrlLatched.collectAsState()
    val alt by c.altLatched.collectAsState()
    var more by remember { mutableStateOf(false) }
    val ctx = LocalContext.current
    val primary = remember {
        listOf(
            BarKey("esc", "Escape") { it.key(TermKey.ESCAPE) },
            BarKey("tab", "Tab") { it.key(TermKey.TAB) },
            BarKey("up", "Up", Icons.Default.KeyboardArrowUp) { it.key(TermKey.UP) },
            BarKey("down", "Down", Icons.Default.KeyboardArrowDown) { it.key(TermKey.DOWN) },
            BarKey("left", "Left", Icons.AutoMirrored.Filled.KeyboardArrowLeft) { it.key(TermKey.LEFT) },
            BarKey("right", "Right", Icons.AutoMirrored.Filled.KeyboardArrowRight) { it.key(TermKey.RIGHT) },
            BarKey("^C", "Control C") { it.text("c", ctrl = true) },
            BarKey("enter", "Enter", Icons.AutoMirrored.Filled.KeyboardReturn) { it.key(TermKey.ENTER) },
        )
    }
    val secondary = remember {
        listOf(
            BarKey("⇧tab", "Shift Tab") { it.key(TermKey.TAB, shift = true) },
            BarKey("/", "Slash") { it.text("/") },
            BarKey("home", "Home") { it.key(TermKey.HOME) },
            BarKey("end", "End") { it.key(TermKey.END) },
            BarKey("pgup", "Page up") { it.key(TermKey.PAGE_UP) },
            BarKey("pgdn", "Page down") { it.key(TermKey.PAGE_DOWN) },
        )
    }
    Row(Modifier.fillMaxWidth().background(K.chrome).height(44.dp), verticalAlignment = Alignment.CenterVertically) {
        if (more) {
            BarButton("alt", "Alt", Modifier.weight(1f), active = alt) { c.altLatched.value = !alt }
            for (k in secondary) BarButton(k.label, k.desc, Modifier.weight(1f)) { k.action(c) }
            BarButton("paste", "Paste clipboard", Modifier.weight(1.3f)) {
                val clip = ctx.getSystemService(ClipboardManager::class.java).primaryClip
                val t = clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(ctx)?.toString()
                if (t.isNullOrEmpty()) toast("Clipboard is empty") else c.paste(t)
            }
        } else {
            BarButton("ctrl", "Control", Modifier.weight(1.1f), active = ctrl) { c.ctrlLatched.value = !ctrl }
            for (k in primary) BarButton(k.label, k.desc, Modifier.weight(1f), icon = k.icon) { k.action(c) }
        }
        BarButton("more", if (more) "Fewer keys" else "More keys", Modifier.weight(0.8f), icon = if (more) Icons.AutoMirrored.Filled.KeyboardArrowLeft else Icons.Default.MoreHoriz) { more = !more }
    }
}

@Composable
private fun BarButton(label: String, desc: String, modifier: Modifier, active: Boolean = false, icon: ImageVector? = null, onClick: () -> Unit) {
    Box(
        modifier
            .fillMaxHeight()
            .background(if (active) K.accent else Color.Transparent)
            .clickable(onClick = onClick)
            .semantics { contentDescription = desc },
        contentAlignment = Alignment.Center,
    ) {
        if (icon != null) {
            Icon(icon, null, tint = K.fg, modifier = Modifier.size(20.dp))
        } else {
            Text(label, color = if (active) Color.White else K.fg, fontFamily = Mono, fontSize = 14.sp, maxLines = 1)
        }
    }
}

@Composable
private fun ComposeBar(c: TerminalController, conn: io.github.isac322.keep.data.MachineConn, address: String, toast: (String) -> Unit) {
    val state = remember(address) { TextFieldState() }
    val text = state.text.toString()
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri: Uri? ->
        if (uri != null) scope.launch { uploadImage(ctx, conn, address, uri, toast)?.let { path ->
            state.edit { if (length > 0 && !asCharSequence().endsWith(" ")) append(" "); append(path); append(" ") }
        } }
    }
    Row(
        Modifier.fillMaxWidth().background(K.chrome).padding(start = 4.dp, end = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.Bottom,
    ) {
        KIcon(Icons.Default.AddPhotoAlternate, "Attach image", {
            pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        })
        BasicTextField(
            state = state,
            textStyle = TextStyle(color = K.fg, fontSize = 15.sp),
            cursorBrush = SolidColor(K.ring),
            lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = 6),
            modifier = Modifier
                .weight(1f)
                .background(K.input)
                .border(1.dp, K.border)
                .heightIn(min = 44.dp)
                .padding(horizontal = 12.dp, vertical = 11.dp)
                .semantics { contentDescription = "Message" },
            decorator = { inner ->
                Box {
                    if (text.isEmpty()) Text("Message the agent", color = K.dim, fontSize = 15.sp)
                    inner()
                }
            },
        )
        KIcon(Icons.AutoMirrored.Filled.Send, "Send", {
            when {
                text.isEmpty() -> c.key(TermKey.ENTER)
                c.submit(text) -> state.clearText()
                else -> toast("Not connected yet; your message is kept")
            }
        }, tint = if (text.isEmpty()) K.muted else K.accentText)
    }
}

private suspend fun uploadImage(
    ctx: android.content.Context,
    conn: io.github.isac322.keep.data.MachineConn,
    address: String,
    uri: Uri,
    toast: (String) -> Unit,
): String? = runCatching {
    val bytes = withContext(Dispatchers.IO) { ctx.contentResolver.openInputStream(uri)!!.use { it.readBytes() } }
    if (bytes.size > 8 * 1024 * 1024) error("image is larger than 8 MB")
    val mime = ctx.contentResolver.getType(uri) ?: "image/png"
    val ext = mime.substringAfter('/').replace("jpeg", "jpg")
    val res = conn.hc(
        "terminal.put",
        buildJsonObject {
            put("terminal", address)
            put("name", "phone-${System.currentTimeMillis()}.$ext")
            put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
        },
    )
    res["path"].str() ?: error("no path")
}.onFailure { toast("Upload failed: ${it.message}") }.getOrNull()

@Composable
private fun DormantCard(app: KeepApp, s: Session, toast: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    var lines by remember(s.key) { mutableStateOf<List<String>?>(null) }
    var busy by remember { mutableStateOf(false) }
    LaunchedEffect(s.key) { lines = runCatching { app.hub.preview(s) }.getOrDefault(emptyList()) }
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Text("Dormant", color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(4.dp))
        Text("This thread was unloaded to save resources. Resume restarts ${s.agent ?: "the agent"} where it left off.", color = K.muted, fontSize = 13.sp)
        Spacer(Modifier.height(12.dp))
        Box(Modifier.weight(1f).fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(12.dp)) {
            val l = lines
            when {
                l == null -> Text("Loading last lines…", color = K.dim, fontSize = 12.sp)
                l.isEmpty() -> Text("No preview", color = K.dim, fontSize = 12.sp)
                else -> Text(l.joinToString("\n"), color = K.dim, fontFamily = TermMono, fontSize = 11.sp, modifier = Modifier.verticalScroll(rememberScrollState(Int.MAX_VALUE)))
            }
        }
        Spacer(Modifier.height(12.dp))
        KButton(if (busy) "Resuming…" else "Resume", {
            busy = true
            scope.launch {
                runCatching { app.hub.resume(s) }.onFailure { toast("Resume failed: ${it.message}") }
                busy = false
            }
        }, tone = Tone.Primary, enabled = !busy, modifier = Modifier.fillMaxWidth())
    }
}

