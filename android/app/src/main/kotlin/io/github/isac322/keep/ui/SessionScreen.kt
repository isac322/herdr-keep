package io.github.isac322.keep.ui

import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import io.github.isac322.keep.ui.sidebar.*
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import io.github.isac322.keep.term.LiveEdit
import kotlinx.coroutines.flow.drop
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.PersistableBundle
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
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.systemBars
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
import androidx.compose.material3.AlertDialog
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.style.TextAlign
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
import io.github.isac322.keep.term.GridSize
import io.github.isac322.keep.term.TerminalCanvasView
import io.github.isac322.keep.term.TerminalController
import io.github.isac322.keep.term.TerminalDisplay
import io.github.isac322.keep.term.TerminalRange
import io.github.isac322.keep.term.isPlainPath
import io.github.isac322.keep.term.readUpTo
import io.github.isac322.keep.ui.keybar.DeckEnter
import io.github.isac322.keep.ui.keybar.DeckFieldPadding
import io.github.isac322.keep.ui.keybar.DeckKeyBar
import io.github.isac322.keep.ui.keybar.deckBudget
import io.github.isac322.keep.ui.keybar.deckRowHeight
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
import java.io.IOException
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
    onEditKeyBar: () -> Unit,
    visible: Boolean,
    scene: Modifier = Modifier,
) {
    val hub = app.hub
    val ctx = LocalContext.current
    val resources = androidx.compose.ui.platform.LocalResources.current
    val locale = LocalConfiguration.current.locales[0]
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
    val tabs = remember(layout, session.children, connState.terminals, session.agent, locale) {
        val out = ArrayList<TermTab>()
        layout?.panes?.forEachIndexed { i, p ->
            val addr = hub.address(session, p.terminal)
            val rec = connState.terminals[addr]
            val label = if (i == 0) session.agent ?: rec?.foreground ?: resources.getString(R.string.ss_main_tab)
            else rec?.foreground ?: resources.getString(R.string.ss_pane_tab, i + 1)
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
    var selectedAddress by rememberSaveable { mutableStateOf<String?>(null) }
    val requestedTab = childAddress?.let { child ->
        tabs.indexOfFirst { it.child?.address == child || it.address == hub.address(session, child) }.takeIf { it >= 0 }
    }
    val activeIndex = requestedTab ?: tabs.indexOfFirst { it.address == selectedAddress }.coerceAtLeast(0)
    val current = tabs.getOrNull(activeIndex)
    val tabScroll = rememberScrollState()

    // Opening a thread marks it seen and clears a woke banner, as on desktop.
    LaunchedEffect(visible, session.key, session.lastTurn, session.attention) {
        if (!visible) return@LaunchedEffect
        try {
            if (session.unread || session.lastTurn > session.seenTurn) hub.markSeen(session)
            if (session.attention == Attention.Woke) hub.dismissWoke(session)
        } catch (e: Exception) {
            android.util.Log.w("KeepUi", "Cannot mark a thread as seen: ${e.javaClass.simpleName}")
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
    LaunchedEffect(childAddress, requestedTab) {
        if (requestedTab != null) {
            selectedAddress = tabs[requestedTab].address
            onChildOpened()
        }
    }

    val controller = current?.takeUnless { session.unloaded }?.let { tab ->
        val c = remember(conn, session.coreId, tab.address) {
            TerminalController(conn, tab.address, settings.fitMode, session.coreId)
        }
        DisposableEffect(c) {
            c.start()
            onDispose { c.close() }
        }
        LaunchedEffect(c, K.isLight) { c.applyTheme() }
        c
    }

    val activeAddress by rememberUpdatedState(current?.address)
    val showToast by rememberUpdatedState(toast)
    val attachState = controller?.state?.collectAsState()?.value
    val ready = visible && attachState == AttachState.Live
    DisposableEffect(session.key, controller, ready) {
        controls.key = session.key
        controls.copy = controller?.takeIf { ready }?.let { terminal ->
            {
                terminal.copyScreen()?.let { text ->
                    ctx.copyTerminalText(resources.getString(R.string.ss_terminal), text)
                    showToast(resources.getString(R.string.term_screen_copied))
                }
            }
        }
        controls.endChildTab = { child -> if (activeAddress == hub.address(session, child.address)) selectedAddress = null }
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
        val density = LocalDensity.current
        val keyboardHeight = with(density) {
            (WindowInsets.ime.getBottom(this) - WindowInsets.systemBars.getBottom(this)).coerceAtLeast(0).toDp()
        }
        // The height without the keyboard: the pad must not vanish while the keyboard rises over it.
        val fullHeight = maxHeight + keyboardHeight
        val keyStyle = KeyBarStyle.of(settings.keyLayout)
        val firstHeader = compactSessionBarHeight() + if (tabs.size > 1) 40.dp else 0.dp
        var headerPx by remember { mutableIntStateOf(with(density) { firstHeader.roundToPx() }) }
        var padOpen by remember { mutableStateOf(settings.keyPadOpen) }
        val budget = if (keyStyle != KeyBarStyle.Deck) null else with(density) {
            // About five lines of the terminal stay visible, also while its text is zoomed in.
            val terminal = (settings.fontSizeSp.coerceAtMost(14f) * 1.5f * 5).sp.toDp()
            deckBudget(
                fullHeight - headerPx.toDp() - terminal, keyboardHeight, padOpen, FieldLineHeight.toDp(), deckRowHeight(fontScale),
            )
        }
        // The other layouts keep one input row and at least a cursor row on the cover display.
        val showKeyBar = budget?.row ?: (maxHeight >= (if (tabs.size > 1) 200.dp else 160.dp))
        val fieldLines = budget?.fieldLines ?: if (ime && maxHeight < 232.dp) 1 else 6
        val keySpec = keyStyle.spec()
        val wide = LocalConfiguration.current.screenWidthDp >= 600
        // A null action state means that there is no terminal selection toolbar.
        var selectionHasLink by remember(controller) { mutableStateOf<Boolean?>(null) }
        var pillsComposer by remember(controller, keyStyle) { mutableStateOf(keyStyle == KeyBarStyle.Pills && ime && inputFocused) }
        var pillsSawIme by remember(controller, keyStyle) { mutableStateOf(pillsComposer && ime) }
        var focusRequest by remember(controller) { mutableIntStateOf(0) }
        LaunchedEffect(ime, ready, keyStyle) {
            if (!ready) {
                pillsComposer = false
                pillsSawIme = false
            } else if (keyStyle == KeyBarStyle.Pills) {
                if (ime && (pillsComposer || inputFocused)) {
                    pillsComposer = true
                    pillsSawIme = true
                } else if (!ime && pillsSawIme) {
                    pillsComposer = false
                    pillsSawIme = false
                }
            }
        }
        val requestInputFocus: () -> Unit = {
            if (ready && controller.isLive()) {
                controller.dismissSelection()
                if (keyStyle == KeyBarStyle.Pills) pillsComposer = true
                focusRequest++
            }
        }
        // The input row registers its image picker here so overlay layouts can reach it too.
        val attachImage = remember(controller) { arrayOf<() -> Unit>({}) }
        val keyShared = remember(controller) { KeyBarShared() }
        val keyCtx = controller?.let {
            KeyBarContext(
                c = it, settings = settings, wide = wide, ime = ime, barFits = showKeyBar,
                padFits = budget?.pad == true && fullHeight >= 420.dp, padOpen = padOpen, visible = visible,
                focused = inputFocused || terminalFocused,
                approval = session.attention == Attention.Approval || session.attention == Attention.Input,
                onAttachImage = { attachImage[0]() }, onEdit = onEditKeyBar, toast = toast,
                shared = keyShared,
                onRequestInputFocus = requestInputFocus,
                onPadOpen = { open ->
                    if (padOpen != open) {
                        padOpen = open
                        app.scope.launch(Dispatchers.IO) {
                            try {
                                // Reads the state now, so that the last write has the last value in any order.
                                app.store.updateSettings { s -> s.copy(keyPadOpen = padOpen) }
                            } catch (e: IOException) {
                                android.util.Log.w("KeepUi", "Cannot save the key pad state: ${e.javaClass.simpleName}")
                            }
                        }
                    }
                },
            )
        }
        Column(Modifier.fillMaxSize()) {
            Box(Modifier.fillMaxWidth().onSizeChanged { headerPx = it.height }) {
                header({
                    SessionTabs(tabs, activeIndex, tabScroll, Modifier.fillMaxWidth()) {
                        if (it != activeIndex) {
                            selectedAddress = tabs[it].address
                        }
                    }
                }, tabs.size > 1)
            }

            val gestureTarget = LocalListGestureTarget.current
            DisposableEffect(gestureTarget) { onDispose { gestureTarget?.bounds = null } }
            val bodyAccessibility = if (visible) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() }
            Column(Modifier.weight(1f).fillMaxWidth().then(bodyAccessibility)) {
                Row(Modifier.weight(1f).fillMaxWidth()) {
                    Box(Modifier.weight(1f).fillMaxHeight().onGloballyPositioned { gestureTarget?.bounds = it.boundsInRoot() }.then(scene)) {
                        if (controller != null && attachState != null) {
                            // One view per attached terminal: its input sink is bound at creation.
                            key(controller) {
                                TerminalHost(
                                    controller, settings.fontSizeSp, settings.fitMode, visible, attachState,
                                    onFocus = { terminalFocused = it },
                                    onSelectionActions = { selectionHasLink = it },
                                    onRequestComposer = if (keyStyle == KeyBarStyle.Pills) requestInputFocus else null,
                                ) { factor ->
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
                            if (dormant) DormantCard(app, session, toast, active = session.unloaded && visible)
                        }
                        if (keyCtx != null && !session.unloaded) with(keySpec) { TerminalOverlay(keyCtx) }
                    }
                    if (keyCtx != null && !session.unloaded) keySpec.TerminalTrailing(keyCtx)
                }
                if (controller != null && keyCtx != null) {
                    key(controller) {
                        // Let focus in a layout's own field keep its row visible.
                        Column(Modifier.fillMaxWidth().onFocusChanged { inputFocused = it.hasFocus }.focusGroup()) {
                            SessionInput(
                                controller, conn, keySpec, keyCtx, fieldLines,
                                narrow = sessionWidth < 340.dp,
                                ready = ready,
                                showComposer = keyStyle != KeyBarStyle.Pills || pillsComposer,
                                focusRequest = focusRequest,
                                selectionHasLink = selectionHasLink.takeIf { ready },
                                registerAttach = { attachImage[0] = it },
                            )
                            keySpec.BelowInput(keyCtx)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SessionTabs(tabs: List<TermTab>, selected: Int, scroll: ScrollState, modifier: Modifier, onSelect: (Int) -> Unit) {
    Row(
        modifier.height(40.dp).selectableGroup().horizontalScroll(scroll).padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        tabs.forEachIndexed { i, tab ->
            key(tab.address) {
                val active = i == selected
                val bringIntoView = remember { BringIntoViewRequester() }
                var focused by remember { mutableStateOf(false) }
                LaunchedEffect(active) { if (active) bringIntoView.bringIntoView() }
                LaunchedEffect(focused) { if (focused && !active) bringIntoView.bringIntoView() }
                Row(
                    Modifier.height(40.dp).widthIn(min = 48.dp, max = 180.dp)
                        .bringIntoViewRequester(bringIntoView)
                        .onFocusChanged { focused = it.isFocused }
                        .clip(KShape.control)
                        .then(if (active) Modifier.background(K.selected) else Modifier)
                        .then(if (focused) Modifier.border(2.dp, K.ring, KShape.control) else Modifier)
                        .selectable(selected = active, role = Role.Tab) { onSelect(i) }
                        .padding(horizontal = 12.dp),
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
                    Text(tab.label, color = if (active) K.accentText else K.muted, fontSize = 13.sp,
                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

@Composable
fun CenterNote(text: String) {
    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
        Text(text, Modifier.widthIn(max = 320.dp), color = K.muted, fontSize = 14.sp, textAlign = TextAlign.Center)
    }
}

@Composable
private fun TerminalHost(
    c: TerminalController,
    fontSp: Float,
    fit: FitMode,
    visible: Boolean,
    state: AttachState,
    onFocus: (Boolean) -> Unit,
    onSelectionActions: (Boolean?) -> Unit,
    onRequestComposer: (() -> Unit)?,
    onZoom: (Float) -> Unit,
) {
    val display by c.frame.collectAsState()
    val ready = visible && state == AttachState.Live
    val fitCols = if (fit == FitMode.Desktop) display?.frame?.cols?.toInt() ?: 0 else 0
    val target = LocalListGestureTarget.current
    val currentFocus by rememberUpdatedState(onFocus)
    val currentZoom by rememberUpdatedState(onZoom)
    val currentVisible by rememberUpdatedState(visible)
    val currentFit by rememberUpdatedState(fit)
    val currentSelectionActions by rememberUpdatedState(onSelectionActions)
    val currentComposer by rememberUpdatedState(onRequestComposer)
    var selectionActive by remember { mutableStateOf(false) }
    BackHandler(enabled = visible && selectionActive) { c.dismissSelection() }
    LaunchedEffect(c, visible) { if (!visible) c.dismissSelection() }
    var hiddenLink by remember(c) { mutableStateOf<Pair<String, () -> Unit>?>(null) }
    hiddenLink?.let { (host, open) ->
        AlertDialog(
            onDismissRequest = { hiddenLink = null },
            title = { Text(stringResource(R.string.term_link_title)) },
            text = { Text(stringResource(R.string.term_link_host, host)) },
            confirmButton = {
                KButton(stringResource(R.string.term_open_link), { hiddenLink = null; open() },
                    Modifier.heightIn(min = 48.dp), Tone.Primary)
            },
            dismissButton = {
                KButton(stringResource(R.string.sb_cancel), { hiddenLink = null }, Modifier.heightIn(min = 48.dp), Tone.Quiet)
            },
        )
    }
    val terminalLabel = stringResource(R.string.ss_terminal_address, c.address)
    val terminalBg = K.termBg
    Box(Modifier.fillMaxSize().background(K.canvas).padding(start = 4.dp, end = 2.dp)) {
        AndroidView(
            modifier = Modifier.fillMaxSize().clipToBounds().semantics { contentDescription = terminalLabel },
            factory = { ctx ->
                TerminalCanvasView(ctx, object : TerminalCanvasView.Sink {
                    override fun onGrid(size: GridSize, fit: FitMode) = c.onGrid(size, fit)
                    override fun text(text: String, ctrl: Boolean, alt: Boolean) { c.text(text, ctrl, alt) }
                    override fun key(key: TermKey, ctrl: Boolean, alt: Boolean, shift: Boolean) { c.key(key, ctrl, alt, shift) }
                    override fun scroll(lines: Int) { c.scroll(lines) }
                    override fun select(range: TerminalRange) = c.select(range)
                    override fun selectionText() = c.selectionText()
                    override fun selectionChanged(active: Boolean) { selectionActive = active }
                    override fun selectionActionsChanged(hasLink: Boolean?) = currentSelectionActions(hasLink)
                    override fun clearSelection() = c.clearSelection()
                    override fun inputLease() = if (currentVisible) c.liveLease() else null
                    override fun canDisplayPreview() = c.canDisplayPreview(currentFit)
                    override fun requestComposer(): Boolean {
                        val request = currentComposer ?: return false
                        request()
                        return true
                    }
                    override fun confirmLink(host: String, open: () -> Unit) { hiddenLink = host to open }
                    override fun onFrameDrawn(display: TerminalDisplay) = c.onFrameDrawn(display)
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
                v.importantForAccessibility = if (visible) android.view.View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                    else android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                if (v.defaultBg != terminalBg) v.defaultBg = terminalBg
                v.configure(fontSp, fit, fitCols)
                v.show(display, ready)
            },
        )
        val motion = LocalKeepMotion.current
        val jump = ready && display?.frame?.displayOffset?.let { it > 0u } == true
        AnimatedVisibility(
            visible = jump,
            modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp),
            enter = fadeIn(motion.timing(150, EmphasizedDecelerate)),
            exit = fadeOut(motion.timing(140, EmphasizedAccelerate)),
        ) {
            ChromeButton(
                Icons.Default.KeyboardArrowDown, stringResource(R.string.ss_jump_to_latest),
                action = if (jump) ({ c.scrollToBottom() }) else null,
                modifier = Modifier.clip(KShape.control).background(K.raised),
                tint = K.fg, width = 48.dp, height = 48.dp, ink = 20.dp,
            )
        }
        val attachState = state
        if (attachState == AttachState.Connecting) {
            val label = stringResource(R.string.ss_attaching)
            if (display == null) {
                Box(Modifier.fillMaxSize().semantics { liveRegion = LiveRegionMode.Polite }) { CenterNote(label) }
            } else {
                Text(label, color = K.muted, fontSize = 13.sp, maxLines = 1,
                    modifier = Modifier.align(Alignment.TopEnd).padding(8.dp).clip(KShape.mark).background(K.raised)
                        .padding(horizontal = 8.dp, vertical = 4.dp)
                        .semantics { liveRegion = LiveRegionMode.Polite })
            }
        }
        if (attachState is AttachState.Error) {
            Column(Modifier.align(Alignment.Center).padding(horizontal = 24.dp).widthIn(max = 400.dp),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(stringResource(R.string.ss_attach_error, attachState.message), color = K.error,
                    fontSize = 14.sp, textAlign = TextAlign.Center, maxLines = 3, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                KButton(stringResource(R.string.sb_retry), c::retryAttach)
            }
        }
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
        enter = fadeIn(motion.timing(200, EmphasizedDecelerate)) +
            slideInVertically(motion.timing(200, EmphasizedDecelerate)) { -distance },
        exit = fadeOut(motion.timing(140, EmphasizedAccelerate)) +
            slideOutVertically(motion.timing(140, EmphasizedAccelerate)) { -distance },
    ) {
        if (message != null) {
            Box(Modifier.fillMaxWidth().background(K.raised).padding(horizontal = 16.dp, vertical = 8.dp)) {
                Text(message, color = color, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
        }
    }
}

private val FieldLineHeight = 20.sp

@Composable
private fun SessionInput(
    c: TerminalController,
    conn: MachineConn,
    keySpec: KeyBarLayoutSpec,
    keyCtx: KeyBarContext,
    fieldLines: Int,
    narrow: Boolean,
    ready: Boolean,
    showComposer: Boolean,
    focusRequest: Int,
    selectionHasLink: Boolean?,
    registerAttach: (() -> Unit) -> Unit,
) {
    val fieldFocus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    val toast = keyCtx.toast
    // Not saveable: the terminal line already holds what was typed, so a new view starts a new run.
    val state = remember(c) { TextFieldState() }
    val hasMessage = state.text.isNotEmpty()
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    // What the PTY has already received from this field since the last reset.
    val sent = remember(c) { arrayOf("") }
    val sentLease = remember(c) { arrayOfNulls<Any>(1) }
    val currentReady by rememberUpdatedState(ready)
    val reset = {
        sent[0] = ""
        sentLease[0] = null
        state.clearText()
    }
    val flush = {
        val lease = c.liveLease()
        if (lease == null || (sentLease[0] != null && sentLease[0] !== lease)) {
            reset()
        } else if (currentReady) {
            val shown = state.text.toString()
            if (shown != sent[0]) {
                val edit = LiveEdit.between(sent[0], shown)
                if (c.fieldEdit(edit.backspaces, edit.inserted)) {
                    sentLease[0] = lease
                    sent[0] = shown
                }
            }
        }
    }
    LaunchedEffect(c) {
        snapshotFlow { state.text }.collect { flush() }
    }
    LaunchedEffect(c) { c.state.collect { if (it != AttachState.Live) reset() } }
    LaunchedEffect(c) {
        c.lineEpoch.drop(1).collect { reset() }
    }
    val enter = {
        flush()
        if (c.fieldKey(TermKey.ENTER)) reset()
    }
    val forward = { key: TermKey, event: KeyEvent ->
        flush()
        // Resets the field: the line changed in ways the field cannot mirror.
        c.key(key, event.isCtrlPressed, event.isAltPressed, event.isShiftPressed)
    }
    val pickerLease = remember(c) { arrayOfNulls<Any>(1) }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri: Uri? ->
        val lease = pickerLease[0]
        pickerLease[0] = null
        if (uri != null && lease != null && c.liveLease() === lease) scope.launch {
            uploadImage(ctx, conn, c.address, uri, toast, canSend = { c.liveLease() === lease })?.let { path ->
                if (c.liveLease() !== lease) return@let
                state.edit {
                    if (length > 0 && !asCharSequence().endsWith(" ")) append(" ")
                    append(path)
                    append(" ")
                }
            }
        }
    }
    val attachImage: () -> Unit = {
        if (ready && pickerLease[0] == null) c.liveLease()?.let {
            pickerLease[0] = it
            pick.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        }
    }
    SideEffect { registerAttach(attachImage) }
    var handledFocus by remember(c) { mutableIntStateOf(0) }
    val deck = keySpec === DeckKeyBar
    val deckRow = deck && DeckKeyBar.rowShown(keyCtx)
    val inputHeight = remember(c) { IntArray(1) }
    if (!deck || selectionHasLink == null) keySpec.AboveInput(keyCtx)
    if (selectionHasLink != null) {
        // As tall as the rows it replaces, so that the terminal under the finger stays put.
        val density = LocalDensity.current
        val row = with(density) { if (showComposer) inputHeight[0].toDp() else 0.dp }
        TerminalSelectionBar(c, selectionHasLink,
            Modifier.height(maxOf(row, 48.dp) + if (deckRow) deckRowHeight(density.fontScale) else 0.dp))
        return
    }
    if (!showComposer) return
    LaunchedEffect(focusRequest, ready) {
        if (ready && focusRequest > handledFocus) {
            handledFocus = focusRequest
            fieldFocus.requestFocus()
            keyboard?.show()
        }
    }
    Row(
        Modifier.fillMaxWidth().onSizeChanged { inputHeight[0] = it.height }.background(K.chrome)
            .padding(horizontal = 2.dp),
        verticalAlignment = Alignment.Bottom,
    ) {
        keySpec.InputLeading(keyCtx)
        val attachLabel = stringResource(R.string.ss_attach_image)
        if (!deck) ChromeButton(Icons.Default.AddPhotoAlternate, attachLabel, attachImage.takeIf { ready },
            tint = K.muted, width = 48.dp, height = 48.dp)
        val messageLabel = stringResource(R.string.ss_message)
        var fieldFocused by remember { mutableStateOf(false) }
        Box(Modifier.weight(1f).padding(end = if (deck) 2.dp else 0.dp)) {
            // Drawn behind instead of around the content, whose touch targets use the full height.
            Box(Modifier.matchParentSize().padding(vertical = 2.dp).background(K.input, KShape.control)
                .border(if (fieldFocused) 2.dp else 1.dp, if (fieldFocused) K.ring else K.border, KShape.control))
            Row(verticalAlignment = Alignment.Bottom) {
                BasicTextField(
                    state = state,
                    enabled = ready,
                    textStyle = TextStyle(color = K.fg, fontSize = 15.sp, lineHeight = FieldLineHeight),
                    cursorBrush = SolidColor(K.ring),
                    lineLimits = TextFieldLineLimits.MultiLine(maxHeightInLines = fieldLines),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Text,
                        imeAction = ImeAction.Send,
                    ),
                    onKeyboardAction = { enter() },
                    modifier = Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp)
                        .onFocusChanged { fieldFocused = it.isFocused }
                        .focusRequester(fieldFocus)
                        .onPreviewKeyEvent { event ->
                            if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                            when (event.key) {
                                Key.Enter, Key.NumPadEnter -> when {
                                    event.isCtrlPressed || event.isAltPressed -> true.also { forward(TermKey.ENTER, event) }
                                    event.isShiftPressed -> false
                                    else -> true.also { enter() }
                                }
                                Key.Backspace -> if (state.text.isEmpty()) true.also { c.fieldKey(TermKey.BACKSPACE) } else false
                                else -> fieldForwardKey(event.key)?.let { forward(it, event); true } ?: false
                            }
                        }
                        .padding(start = 12.dp, end = if (deck) 4.dp else 12.dp, top = DeckFieldPadding, bottom = DeckFieldPadding)
                        .semantics { contentDescription = messageLabel },
                    decorator = { inner ->
                        Box(contentAlignment = Alignment.CenterStart) {
                            if (!hasMessage) Text(
                                when {
                                    deck -> stringResource(R.string.deck_message)
                                    narrow -> messageLabel
                                    else -> stringResource(R.string.ss_message_agent)
                                },
                                color = K.muted, fontSize = 15.sp, lineHeight = FieldLineHeight,
                                maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                            inner()
                        }
                    },
                )
                if (deck) ChromeButton(Icons.Default.AddPhotoAlternate, attachLabel, attachImage.takeIf { ready },
                    tint = K.muted, width = 48.dp, height = 48.dp, ink = 20.dp)
            }
        }
        if (deck) DeckEnter(filled = hasMessage && ready, onClick = enter.takeIf { ready })
        else ChromeButton(Icons.AutoMirrored.Filled.Send, stringResource(R.string.ss_send), enter.takeIf { ready },
            tint = if (hasMessage) K.accentText else K.muted, width = 48.dp, height = 48.dp,
        )
    }
}

/** Replaces the composer while selecting, so no action covers a terminal line or handle. */
@Composable
private fun TerminalSelectionBar(c: TerminalController, hasLink: Boolean, modifier: Modifier) {
    val ctx = LocalContext.current
    val terminalLabel = stringResource(R.string.ss_terminal)
    Row(modifier.fillMaxWidth().background(K.chrome).padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        SelectionButton(stringResource(R.string.term_copy), Modifier.weight(1f), primary = true) {
            c.copySelection()?.let { text ->
                ctx.copyTerminalText(terminalLabel, text)
            }
        }
        SelectionButton(stringResource(R.string.term_select_all), Modifier.weight(1f), action = c::selectAll)
        if (hasLink) SelectionButton(stringResource(R.string.term_open_link), Modifier.weight(1f), action = c::openSelectedLink)
    }
}

@Composable
private fun SelectionButton(label: String, modifier: Modifier, primary: Boolean = false, action: () -> Unit) {
    // The cap is 40dp tall in a 48dp target: this bar can be a single 48dp row.
    Box(modifier.height(48.dp).pressScale().keepClickable(bounded = false, onClick = action).padding(vertical = 4.dp)
        .clip(KShape.control).background(if (primary) K.accent else K.raised).padding(horizontal = 8.dp),
        contentAlignment = Alignment.Center) {
        Text(label, color = if (primary) K.accentFg else K.fg, fontSize = 14.sp, lineHeight = 16.sp,
            fontWeight = FontWeight.Medium, textAlign = TextAlign.Center, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
}

/** Terminals show secrets: keep the text out of the system's clipboard preview. */
private fun Context.copyTerminalText(label: String, text: String) {
    val clip = ClipData.newPlainText(label, text)
    clip.description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
    getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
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
    canSend: () -> Boolean,
): String? = runCatching {
    val bytes = withContext(Dispatchers.IO) {
        val stream = ctx.contentResolver.openInputStream(uri) ?: error(ctx.getString(R.string.ss_image_unreadable))
        stream.use { it.readUpTo(8 * 1024 * 1024) } ?: error(ctx.getString(R.string.ss_image_too_large))
    }
    val mime = ctx.contentResolver.getType(uri) ?: "image/png"
    val ext = mime.substringAfter('/').replace("jpeg", "jpg")
    if (!canSend()) return null
    val res = conn.hc(
        "terminal.put",
        buildJsonObject {
            put("terminal", address)
            put("name", "phone-${System.currentTimeMillis()}.$ext")
            put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
        },
    )
    res["path"].str()?.takeIf(::isPlainPath) ?: error(ctx.getString(R.string.ss_image_no_path))
}.onFailure {
    if (it is CancellationException) throw it
    toast(ctx.getString(R.string.ss_upload_error, it.message ?: it.toString()))
}.getOrNull()

@Composable
private fun DormantCard(app: KeepApp, s: Session, toast: (String) -> Unit, active: Boolean) {
    val scope = rememberCoroutineScope()
    val resources = androidx.compose.ui.platform.LocalResources.current
    var lines by remember(s.key) { mutableStateOf<List<String>?>(null) }
    var busy by remember { mutableStateOf(false) }
    LaunchedEffect(s.key) { lines = runCatching { app.hub.preview(s) }.getOrDefault(emptyList()) }
    Column(Modifier.fillMaxSize().background(K.canvas).padding(16.dp)) {
        Text(stringResource(R.string.ss_dormant), color = K.fg, fontSize = 18.sp, fontWeight = FontWeight.SemiBold,
            modifier = Modifier.semantics { heading() })
        Spacer(Modifier.height(4.dp))
        Text(stringResource(R.string.ss_dormant_body, s.agent ?: stringResource(R.string.ss_default_agent)), color = K.muted, fontSize = 14.sp)
        Spacer(Modifier.height(16.dp))
        Box(Modifier.weight(1f).fillMaxWidth().clip(KShape.panel).background(K.chrome).padding(12.dp)) {
            val l = lines
            when {
                l == null -> Text(stringResource(R.string.ss_loading_preview), color = K.muted, fontSize = 13.sp)
                l.isEmpty() -> Text(stringResource(R.string.ss_no_preview), color = K.muted, fontSize = 13.sp)
                else -> Text(l.joinToString("\n"), color = K.muted, fontFamily = TermMono, fontSize = 12.sp, modifier = Modifier.verticalScroll(rememberScrollState(Int.MAX_VALUE)))
            }
        }
        Spacer(Modifier.height(16.dp))
        KButton(stringResource(if (busy) R.string.ss_resuming else R.string.ss_resume), {
            busy = true
            scope.launch {
                runCatching { app.hub.resume(s) }.onFailure {
                    if (it is CancellationException) throw it
                    toast(resources.getString(R.string.ss_resume_error, it.message ?: it.toString()))
                }
                busy = false
            }
        }, tone = Tone.Primary, enabled = active && !busy,
            modifier = Modifier.align(Alignment.CenterHorizontally).widthIn(max = 400.dp).fillMaxWidth())
    }
}

