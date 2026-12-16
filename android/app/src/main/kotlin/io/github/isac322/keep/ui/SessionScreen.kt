package io.github.isac322.keep.ui

import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.foundation.shape.RoundedCornerShape
import io.github.isac322.keep.ui.sidebar.*
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import io.github.isac322.keep.term.LiveEdit
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.drop
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.Crossfade
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.input.TextFieldLineLimits
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.clearText
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AddPhotoAlternate
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.SubdirectoryArrowRight
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.core.TermKey
import io.github.isac322.keep.data.Attention
import io.github.isac322.keep.data.ChildAgent
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.MachineConn
import io.github.isac322.keep.data.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.str
import io.github.isac322.keep.term.AttachState
import io.github.isac322.keep.term.GridReason
import io.github.isac322.keep.term.GridSize
import io.github.isac322.keep.term.TerminalCanvasView
import io.github.isac322.keep.term.TerminalController
import io.github.isac322.keep.term.TerminalRange
import io.github.isac322.keep.ui.keybar.KeyBarContext
import io.github.isac322.keep.ui.keybar.KeyBarLayoutSpec
import io.github.isac322.keep.ui.keybar.KeyBarShared
import androidx.compose.foundation.focusGroup
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import io.github.isac322.keep.ui.keybar.KeyBarStyle
import io.github.isac322.keep.ui.keybar.spec
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.platform.LocalConfiguration
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class TermTab(val address: String, val label: String, val status: String?, val child: ChildAgent? = null)

@Composable
internal fun SessionScreen(
    app: KeepApp,
    session: Session,
    settings: Settings,
    header: @Composable (tabs: @Composable () -> Unit, showTabs: Boolean) -> Unit,
    controls: SessionActions,
    childAddress: String?,
    onChildOpened: () -> Unit,
    ime: Boolean,
    toast: (String) -> Unit,
    onEditKeyBar: (Dp) -> Unit,
    visible: Boolean,
) {
    val hub = app.hub
    val ctx = LocalContext.current
    val conn = hub.conn(session.connId)
    if (conn == null) {
        Column(Modifier.fillMaxSize()) {
            header({}, false)
            CenterNote(stringResource(R.string.ss_waiting_thread))
        }
        return
    }
    val connState by conn.state.collectAsState()
    val layout = connState.layouts[session.coreId]?.get(session.tabId)
    val tabs = remember(layout, session.children, connState.terminals, session.agent, ctx) {
        val out = ArrayList<TermTab>()
        layout?.panes?.forEachIndexed { i, p ->
            val addr = hub.address(session, p.terminal)
            val rec = connState.terminals[addr]
            val label = if (i == 0) session.agent ?: rec?.foreground ?: ctx.getString(R.string.ss_main_tab)
            else rec?.foreground ?: ctx.getString(R.string.ss_pane_tab, i + 1)
            out += TermTab(addr, label, rec?.status)
        }
        for (c in session.children) {
            val addr = hub.address(session, c.address)
            if (out.none { it.address == addr }) {
                out += TermTab(addr, c.name ?: c.agent ?: c.address, c.status, c)
            }
        }
        out
    }
    var tabIndex by rememberSaveable { mutableIntStateOf(0) }
    val activeIndex = tabIndex.coerceAtMost(tabs.lastIndex.coerceAtLeast(0))
    val current = tabs.getOrNull(activeIndex)
    val tabScroll = rememberScrollState()

    // Opening a thread marks it seen and clears a woke banner, as on desktop.
    LaunchedEffect(visible, session.key, session.lastTurn, session.attention) {
        if (!visible) return@LaunchedEffect
        try {
            if (session.unread || session.lastTurn > session.seenTurn) hub.markSeen(session)
            if (session.attention == Attention.Woke) hub.dismissWoke(session)
        } catch (e: Exception) {
            android.util.Log.w("KeepUi", "mark seen ${session.key}", e)
        }
    }
    if (visible) {
        DisposableEffect(session.key) {
            app.visibleSession.value = session.key
            onDispose { if (app.visibleSession.value == session.key) app.visibleSession.value = null }
        }
    }

    var terminalFocused by remember { mutableStateOf(false) }
    var inputFocused by remember { mutableStateOf(false) }
    LaunchedEffect(childAddress, tabs) {
        if (childAddress != null) {
            val wanted = tabs.indexOfFirst { it.child?.address == childAddress || it.address == hub.address(session, childAddress) }
            if (wanted >= 0) {
                tabIndex = wanted
                onChildOpened()
            }
        }
    }

    val controller = current?.takeUnless { session.unloaded }?.let { tab ->
        val c = remember(conn, tab.address) { TerminalController(conn, tab.address, settings.fitMode) }
        DisposableEffect(c) {
            c.start()
            onDispose { c.close() }
        }
        LaunchedEffect(c, K.isLight) { c.applyTheme() }
        c
    }

    val activeAddress by rememberUpdatedState(current?.address)
    val showToast by rememberUpdatedState(toast)
    DisposableEffect(session.key, controller) {
        controls.key = session.key
        controls.copy = controller?.let { terminal ->
            {
                terminal.copyScreen()?.let { text ->
                    ctx.getSystemService(ClipboardManager::class.java)
                        .setPrimaryClip(ClipData.newPlainText(ctx.getString(R.string.ss_terminal), text))
                    showToast(ctx.getString(R.string.term_screen_copied))
                }
                Unit
            }
        }
        controls.endChildTab = { child -> if (activeAddress == hub.address(session, child.address)) tabIndex = 0 }
        onDispose {
            if (controls.key == session.key) {
                controls.key = null
                controls.copy = null
                controls.endChildTab = null
            }
        }
    }

    BoxWithConstraints(Modifier.fillMaxSize().background(K.canvas)) {
        val sessionWidth = maxWidth
        // Keep one input row and at least a cursor row on the cover display.
        val showKeyBar = maxHeight >= (if (tabs.size > 1) 188.dp else 160.dp)
        val compactInput = ime && maxHeight < 232.dp
        val keySpec = remember(settings.keyBarStyle) { KeyBarStyle.of(settings.keyBarStyle).spec() }
        val wide = LocalConfiguration.current.screenWidthDp >= 600
        // The input row registers its image picker here so overlay layouts can reach it too.
        val attachImage = remember { arrayOf<() -> Unit>({}) }
        val focusInput = remember { arrayOf<() -> Unit>({}) }
        val keyShared = remember(controller) { KeyBarShared() }
        val keyCtx = controller?.let {
            KeyBarContext(
                c = it, settings = settings, wide = wide, ime = ime, barFits = showKeyBar,
                focused = inputFocused || terminalFocused,
                approval = session.attention == Attention.Approval || session.attention == Attention.Input,
                onAttachImage = { attachImage[0]() }, onEdit = { onEditKeyBar(sessionWidth) }, toast = toast,
                shared = keyShared,
                onRequestInputFocus = { focusInput[0]() },
            )
        }
        Column(Modifier.fillMaxSize()) {
            header({ SessionTabs(tabs, activeIndex, tabScroll, Modifier.fillMaxWidth()) { tabIndex = it } }, tabs.size > 1)

            val gestureTarget = LocalListGestureTarget.current
            DisposableEffect(gestureTarget) { onDispose { gestureTarget?.bounds = null } }
            Row(Modifier.weight(1f).fillMaxWidth()) {
            Box(Modifier.weight(1f).fillMaxHeight().onGloballyPositioned { gestureTarget?.bounds = it.boundsInRoot() }) {
                if (controller != null) {
                    // One view per attached terminal: its input sink is bound at creation.
                    key(controller) {
                        TerminalHost(controller, settings.fontSizeSp, settings.fitMode, visible, onFocus = { terminalFocused = it }) { factor ->
                            app.store.updateSettings { it.copy(fontSizeSp = (it.fontSizeSp * factor).coerceIn(7f, 22f)) }
                        }
                    }
                } else if (!session.unloaded) {
                    CenterNote(stringResource(R.string.ss_waiting_terminal))
                }
                // Fade the dormant panel over the live surface, without animating the terminal view.
                val motion = LocalKeepMotion.current
                Crossfade(
                    targetState = session.unloaded,
                    modifier = Modifier.matchParentSize(),
                    animationSpec = motion.timing(StandardMillis),
                    label = "Dormant session",
                ) { dormant ->
                    if (dormant) DormantCard(app, session, toast, active = session.unloaded)
                }
                if (keyCtx != null && !session.unloaded) with(keySpec) { TerminalOverlay(keyCtx) }
            }
            if (keyCtx != null && !session.unloaded) keySpec.TerminalTrailing(keyCtx)
            }
            if (controller != null && keyCtx != null) {
                key(controller.address) {
                    // Focus anywhere in the key row or the input counts, so a layout's own field keeps its row up.
                    Column(Modifier.fillMaxWidth().onFocusChanged { inputFocused = it.hasFocus }.focusGroup()) {
                        SessionInput(controller, conn, keySpec, keyCtx, compactInput,
                            registerAttach = { attachImage[0] = it }, registerFocus = { focusInput[0] = it })
                    }
                }
            }
        }
    }
}

@Composable
private fun SessionTabs(tabs: List<TermTab>, selected: Int, scroll: ScrollState, modifier: Modifier, onSelect: (Int) -> Unit) {
    Row(
        modifier.height(28.dp).selectableGroup().horizontalScroll(scroll).padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        tabs.forEachIndexed { i, tab ->
            val active = i == selected
            Row(
                Modifier.height(28.dp).widthIn(min = 44.dp)
                    
                    .selectable(selected = active, role = Role.Tab) { onSelect(i) }.padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val status = when (tab.status) {
                    "working" -> K.working
                    "blocked", "pending_approval", "awaiting_input" -> K.blocked
                    "error", "failed" -> K.error
                    "done", "completed" -> K.done
                    else -> K.idle
                }
                if (tab.child != null) {
                    Icon(Icons.Default.SubdirectoryArrowRight, stringResource(R.string.ss_helper), tint = K.dim, modifier = Modifier.size(14.dp))
                    Spacer(Modifier.width(4.dp))
                }
                StatusDot(status, size = 6.dp)
                Spacer(Modifier.width(6.dp))
                Text(tab.label, color = if (active) K.fg else K.muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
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
    visible: Boolean,
    onFocus: (Boolean) -> Unit,
    onZoom: (Float) -> Unit,
) {
    val frame by c.frame.collectAsState()
    val state by c.state.collectAsState()
    val fitCols = if (fit == FitMode.Desktop) frame?.cols?.toInt() ?: 0 else 0
    val target = LocalListGestureTarget.current
    val currentFocus by rememberUpdatedState(onFocus)
    val currentZoom by rememberUpdatedState(onZoom)
    var selectionActive by remember { mutableStateOf(false) }
    BackHandler(enabled = visible && selectionActive) { c.dismissSelection() }
    LaunchedEffect(c, visible) { if (!visible) c.dismissSelection() }
    val terminalLabel = stringResource(R.string.ss_terminal_address, c.address)
    val terminalBg = K.termBg
    Box(Modifier.fillMaxSize().background(K.canvas).padding(start = 4.dp, end = 2.dp)) {
        AndroidView(
            modifier = Modifier.fillMaxSize().clipToBounds().semantics { contentDescription = terminalLabel },
            factory = { ctx ->
                TerminalCanvasView(ctx, object : TerminalCanvasView.Sink {
                    override fun onGrid(size: GridSize, fit: FitMode, reason: GridReason) = c.onGrid(size, fit, reason)
                    override fun text(text: String, ctrl: Boolean, alt: Boolean) { c.text(text, ctrl, alt) }
                    override fun key(key: TermKey, ctrl: Boolean, alt: Boolean, shift: Boolean) { c.key(key, ctrl, alt, shift) }
                    override fun scroll(lines: Int) { c.scroll(lines) }
                    override fun select(range: TerminalRange) = c.select(range)
                    override fun selectionText() = c.selectionText()
                    override fun selectionChanged(active: Boolean) { selectionActive = active }
                    override fun clearSelection() = c.clearSelection()
                    override fun zoom(factor: Float) = currentZoom(factor)
                    override fun takeModifiers() = c.takeModifiers()
                }).also { view ->
                    c.bindCanvas(view)
                    target?.view = view
                    view.setOnFocusChangeListener { _, focused -> currentFocus(focused) }
                    view.contentDescription = terminalLabel
                }
            },
            onRelease = { view ->
                if (target?.view === view) { target.view = null; currentFocus(false) }
            },
            update = { v ->
                if (v.defaultBg != terminalBg) v.defaultBg = terminalBg
                v.configure(fontSp, fit, fitCols)
                v.frame = frame
            },
        )
        val motion = LocalKeepMotion.current
        val jump = frame?.displayOffset?.let { it > 0u } == true
        AnimatedVisibility(
            visible = jump,
            modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp),
            enter = fadeIn(motion.timing(150, EmphasizedDecelerate)),
            exit = fadeOut(motion.timing(150, EmphasizedAccelerate)),
        ) {
            ChromeButton(
                Icons.Default.KeyboardArrowDown, stringResource(R.string.ss_jump_to_latest),
                action = if (jump) ({ c.scrollToBottom() }) else null,
                modifier = Modifier.background(K.raised, RoundedCornerShape(8.dp)).border(1.dp, K.border, RoundedCornerShape(8.dp)),
            )
        }
        val attachState = state
        if (attachState == AttachState.Connecting && frame == null) CenterNote(stringResource(R.string.ss_attaching))
        TerminalBanner(
            if (attachState == AttachState.Connecting && frame != null) stringResource(R.string.ss_reconnecting) else null,
            K.blocked,
        )
        TerminalBanner(
            (attachState as? AttachState.Error)?.let { stringResource(R.string.ss_attach_error, it.message) },
            K.error,
        )
        TerminalBanner((attachState as? AttachState.Ended)?.let { ended ->
            val reason = stringResource(when (ended.reason) {
                "exited" -> R.string.ss_exited
                "killed" -> R.string.ss_killed
                else -> R.string.ss_finished
            })
            ended.exitCode?.let { stringResource(R.string.ss_exit_code, reason, it) } ?: reason
        }, K.muted)
    }
}

@Composable
private fun TerminalBanner(text: String?, color: Color) {
    val motion = LocalKeepMotion.current
    val message = retainWhileExiting(text)
    val distance = with(LocalDensity.current) { 8.dp.roundToPx() }
    AnimatedVisibility(
        visible = text != null,
        enter = fadeIn(motion.timing(EnterMillis, EmphasizedDecelerate)) +
            slideInVertically(motion.timing(EnterMillis, EmphasizedDecelerate)) { -distance },
        exit = fadeOut(motion.exitAlpha) +
            slideOutVertically(motion.timing(ExitMillis, EmphasizedAccelerate)) { -distance },
    ) {
        if (message != null) {
            Box(Modifier.fillMaxWidth().background(K.popover).padding(horizontal = 16.dp, vertical = 10.dp)) {
                Text(message, color = color, fontSize = 13.sp)
            }
        }
    }
}

@Composable
private fun SessionInput(
    c: TerminalController,
    conn: MachineConn,
    keySpec: KeyBarLayoutSpec,
    keyCtx: KeyBarContext,
    compact: Boolean,
    registerAttach: (() -> Unit) -> Unit,
    registerFocus: (() -> Unit) -> Unit,
) {
    val fieldFocus = remember { FocusRequester() }
    val toast = keyCtx.toast
    // Not saveable: the terminal line already holds what was typed, so a new view starts a new run.
    val state = remember(c) { TextFieldState() }
    val hasMessage = state.text.isNotEmpty()
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    // What the PTY has already received from this field since the last reset.
    val sent = remember(c) { arrayOf("") }
    val flush = {
        val shown = state.text.toString()
        if (shown != sent[0]) {
            val edit = LiveEdit.between(sent[0], shown)
            if (c.fieldEdit(edit.backspaces, edit.inserted)) sent[0] = shown
        }
    }
    val reset = {
        sent[0] = ""
        state.clearText()
    }
    LaunchedEffect(c) {
        // Retry an edit that found no PTY once the terminal is live again.
        combine(snapshotFlow { state.text.toString() }, c.state) { _, _ -> }.collect { flush() }
    }
    LaunchedEffect(c) {
        c.lineEpoch.drop(1).collect { reset() }
    }
    val enter = {
        flush()
        if (c.fieldKey(TermKey.ENTER)) reset()
    }
    val forward = { key: TermKey ->
        flush()
        c.key(key) // Resets the field: the line changed in ways the field cannot mirror.
    }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri: Uri? ->
        if (uri != null) scope.launch {
            uploadImage(ctx, conn, c.address, uri, toast)?.let { path ->
                state.edit {
                    if (length > 0 && !asCharSequence().endsWith(" ")) append(" ")
                    append(path)
                    append(" ")
                }
            }
        }
    }
    val attachImage = { pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) }
    SideEffect {
        registerAttach(attachImage)
        registerFocus { runCatching { fieldFocus.requestFocus() } }
    }
    keySpec.AboveInput(keyCtx)
    Row(
        Modifier.fillMaxWidth().background(K.chrome).padding(horizontal = 2.dp),
        verticalAlignment = Alignment.Bottom,
    ) {
        keySpec.InputLeading(keyCtx)
        ChromeButton(Icons.Default.AddPhotoAlternate, stringResource(R.string.ss_attach_image), attachImage, tint = K.muted)
        val messageLabel = stringResource(R.string.ss_message)
        BasicTextField(
            state = state,
            textStyle = TextStyle(color = K.fg, fontSize = 15.sp),
            cursorBrush = SolidColor(K.ring),
            lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = if (compact) 1 else 6),
            keyboardOptions = KeyboardOptions(
                capitalization = KeyboardCapitalization.None,
                autoCorrectEnabled = false,
                keyboardType = KeyboardType.Text,
                imeAction = ImeAction.Send,
            ),
            onKeyboardAction = { enter() },
            modifier = Modifier
                .weight(1f)
                .background(K.input)
                .border(1.dp, K.border)
                .heightIn(min = 44.dp)
                .focusRequester(fieldFocus)
                .onPreviewKeyEvent { event ->
                    if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                    when (event.key) {
                        Key.Enter, Key.NumPadEnter -> if (event.isShiftPressed) false else true.also { enter() }
                        Key.Backspace -> if (state.text.isEmpty()) true.also { c.fieldKey(TermKey.BACKSPACE) } else false
                        else -> fieldForwardKey(event.key)?.let { forward(it); true } ?: false
                    }
                }
                .padding(horizontal = 10.dp, vertical = 10.dp)
                .semantics { contentDescription = messageLabel },
            decorator = { inner ->
                Box {
                    if (!hasMessage) Text(stringResource(R.string.ss_message_agent), color = K.dim, fontSize = 15.sp)
                    inner()
                }
            },
        )
        ChromeButton(Icons.AutoMirrored.Filled.Send, stringResource(R.string.ss_send), { enter() },
            tint = if (hasMessage) K.accentText else K.muted,
        )
    }
}

/** Hardware keys the live field hands to the terminal instead of editing its own text. */
private fun fieldForwardKey(key: Key): TermKey? = when (key) {
    Key.Tab -> TermKey.TAB
    Key.Escape -> TermKey.ESCAPE
    Key.DirectionUp -> TermKey.UP
    Key.DirectionDown -> TermKey.DOWN
    Key.DirectionLeft -> TermKey.LEFT
    Key.DirectionRight -> TermKey.RIGHT
    Key.MoveHome -> TermKey.HOME
    Key.MoveEnd -> TermKey.END
    Key.PageUp -> TermKey.PAGE_UP
    Key.PageDown -> TermKey.PAGE_DOWN
    else -> null
}

private suspend fun uploadImage(
    ctx: Context,
    conn: MachineConn,
    address: String,
    uri: Uri,
    toast: (String) -> Unit,
): String? = runCatching {
    val bytes = withContext(Dispatchers.IO) {
        ctx.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: error(ctx.getString(R.string.ss_image_unreadable))
    }
    if (bytes.size > 8 * 1024 * 1024) error(ctx.getString(R.string.ss_image_too_large))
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
    res["path"].str() ?: error(ctx.getString(R.string.ss_image_no_path))
}.onFailure {
    if (it is CancellationException) throw it
    toast(ctx.getString(R.string.ss_upload_error, it.message ?: it.toString()))
}.getOrNull()

@Composable
private fun DormantCard(app: KeepApp, s: Session, toast: (String) -> Unit, active: Boolean) {
    val scope = rememberCoroutineScope()
    val ctx = LocalContext.current
    var lines by remember(s.key) { mutableStateOf<List<String>?>(null) }
    var busy by remember { mutableStateOf(false) }
    LaunchedEffect(s.key) { lines = runCatching { app.hub.preview(s) }.getOrDefault(emptyList()) }
    Column(Modifier.fillMaxSize().background(K.canvas).padding(16.dp)) {
        Text(stringResource(R.string.ss_dormant), color = K.fg, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.height(4.dp))
        Text(stringResource(R.string.ss_dormant_body, s.agent ?: stringResource(R.string.ss_default_agent)), color = K.muted, fontSize = 13.sp)
        Spacer(Modifier.height(12.dp))
        Box(Modifier.weight(1f).fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(12.dp)) {
            val l = lines
            when {
                l == null -> Text(stringResource(R.string.ss_loading_preview), color = K.dim, fontSize = 12.sp)
                l.isEmpty() -> Text(stringResource(R.string.ss_no_preview), color = K.dim, fontSize = 12.sp)
                else -> Text(l.joinToString("\n"), color = K.dim, fontFamily = TermMono, fontSize = 11.sp, modifier = Modifier.verticalScroll(rememberScrollState(Int.MAX_VALUE)))
            }
        }
        Spacer(Modifier.height(12.dp))
        KButton(stringResource(if (busy) R.string.ss_resuming else R.string.ss_resume), {
            busy = true
            scope.launch {
                runCatching { app.hub.resume(s) }.onFailure {
                    if (it is CancellationException) throw it
                    toast(ctx.getString(R.string.ss_resume_error, it.message ?: it.toString()))
                }
                busy = false
            }
        }, tone = Tone.Primary, enabled = active && !busy, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp))
    }
}

