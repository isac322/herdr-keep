package io.github.isac322.keep.ui.keybar

import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CornerSize
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.maxLength
import androidx.compose.foundation.text.input.rememberTextFieldState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.DragHandle
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.RemoveCircleOutline
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.zIndex
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.ui.Divider
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KButton
import io.github.isac322.keep.ui.KField
import io.github.isac322.keep.ui.KShape
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.Tone
import io.github.isac322.keep.ui.pressScale
import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json

private val draftSaver = Saver<KeyBarConfig, String>(
    save = { it.encode().toString() },
    restore = { KeyBarConfig.decode(Json.parseToJsonElement(it)) },
)

internal class KeyBarEditorDraft(private val config: MutableState<KeyBarConfig>) {
    var value by config
    var discardAction by mutableStateOf<(() -> Unit)?>(null)
        private set

    fun requestLeave(app: KeepApp, leave: () -> Unit) {
        if (value == app.store.settings.value.keyBarConfig()) leave()
        else discardAction = leave
    }

    fun closeDiscardDialog(app: KeepApp, discard: Boolean) {
        val leave = discardAction
        discardAction = null
        if (discard && leave != null) {
            value = app.store.settings.value.keyBarConfig()
            leave()
        }
    }
}

@Composable
internal fun rememberKeyBarEditorDraft(app: KeepApp): KeyBarEditorDraft {
    val config = rememberSaveable(stateSaver = draftSaver) {
        mutableStateOf(app.store.settings.value.keyBarConfig())
    }
    return remember(config) { KeyBarEditorDraft(config) }
}

@Composable
internal fun KeyBarDiscardDialog(draft: KeyBarEditorDraft, app: KeepApp) {
    if (draft.discardAction != null) {
        EditorConfirmDialog(
            R.string.kb_discard_title, R.string.kb_discard_description, R.string.kb_discard,
            onCancel = { draft.closeDiscardDialog(app, discard = false) },
            onConfirm = { draft.closeDiscardDialog(app, discard = true) },
        )
    }
}

internal fun KeyBarConfig.canSaveOver(saved: KeyBarConfig): Boolean {
    if (this == saved || version != KeyBarConfig.VERSION || rows !in 1..2 || keys.size > KeyBarConfig.MAX_KEYS) return false
    val ids = HashSet<String>(keys.size)
    return keys.all { ids.add(it.id) && it.isValid() }
}

@Composable
internal fun KeyBarEditorScreen(
    app: KeepApp,
    onBack: () -> Unit,
    editorDraft: KeyBarEditorDraft,
    /** Width of the terminal this window would show, which is wider than this page beside the settings list. */
    sessionWidth: Dp,
    embedded: Boolean = false,
    routeActive: Boolean = true,
) {
    val settings by app.store.settings.collectAsState()
    val saved = remember(settings.keyBar, settings.keyLayout) { settings.keyBarConfig() }
    val selected = KeyBarStyle.of(settings.keyLayout)
    val draft = editorDraft.value
    val canSave = remember(draft, saved) { draft.canSaveOver(saved) }
    var adding by rememberSaveable { mutableStateOf<PaletteSection?>(null) }
    var reset by rememberSaveable { mutableStateOf<KeyBarPreset?>(null) }
    var writeError by rememberSaveable { mutableStateOf(false) }
    val leave = { editorDraft.requestLeave(app, onBack) }
    BackHandler(enabled = routeActive && !embedded, onBack = leave)
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val drag = remember(list) { KeyOrderDrag(list) }
    val density = LocalDensity.current
    val edgeDistance = with(density) { 48.dp.toPx() }
    val scrollStep = with(density) { 8.dp.toPx() }
    val motion = LocalKeepMotion.current
    val wide = LocalConfiguration.current.screenWidthDp >= 600
    val edge by remember(drag, edgeDistance) { derivedStateOf { drag.edgeDirection(edgeDistance) } }

    fun writeSettings(update: () -> Unit): Boolean = try {
        update()
        writeError = false
        true
    } catch (_: IOException) {
        writeError = true
        false
    }

    fun move(id: String, target: String, direction: Float) {
        val current = editorDraft.value
        val keys = current.keys
        val from = keys.indexOfFirst { it.id == id }
        val to = keys.indexOfFirst { it.id == target }
        if (from < 0 || to < 0 || (to - from) * direction <= 0) return
        val reordered = keys.toMutableList()
        val key = reordered.removeAt(from)
        reordered.add(to, key)
        editorDraft.value = current.copy(keys = reordered)
    }

    LaunchedEffect(edge, scrollStep) {
        if (edge == 0) return@LaunchedEffect
        while (drag.id != null) {
            withFrameNanos { }
            val delta = list.scrollBy(edge * scrollStep)
            if (delta == 0f) break
            val id = drag.id ?: break
            drag.target(id, delta)?.let { move(id, it, delta) }
        }
    }

    Column(Modifier.fillMaxSize().background(K.canvas)) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 52.dp).background(K.chrome)
                .padding(start = if (embedded) 16.dp else 0.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (!embedded) EditorIcon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.kb_back), onClick = leave)
            Text(
                stringResource(R.string.kb_editor_title), color = K.fg,
                fontSize = 18.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f).semantics { heading() },
            )
            KButton(
                stringResource(R.string.kb_save_current), {
                    val current = editorDraft.value
                    if (current.canSaveOver(app.store.settings.value.keyBarConfig()) &&
                        writeSettings { app.store.updateSettings { it.copy(keyBar = current.encode()) } } && !embedded
                    ) onBack()
                }, Modifier.padding(horizontal = 4.dp).heightIn(min = 48.dp),
                if (canSave) Tone.Primary else Tone.Quiet, enabled = canSave,
            )
        }
        Divider()
        if (writeError) {
            Text(
                stringResource(R.string.kb_save_error), color = K.error,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
        }
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val pageWidth = maxWidth
            val previewWidth = if (selected.customizable) sessionWidth else pageWidth
            val sessionPx = with(density) { sessionWidth.roundToPx() }
            // Deck scrolls its keys, so it cuts none off.
            val onBar = if (selected == KeyBarStyle.Deck) null else remember(draft, sessionPx, density) {
                KeyBarLayout.fit(draft, sessionPx) { dp -> with(density) { dp.dp.roundToPx() } }.rows.sumOf { it.keys.size }
            }
            LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(bottom = 24.dp)) {
                item {
                    KeyBarStylePicker(selected, Modifier.editorPage()) { style ->
                        val before = app.store.settings.value
                        if (style != KeyBarStyle.of(before.keyLayout) &&
                            writeSettings { app.store.updateSettings { it.copy(keyLayout = style.id) } } &&
                            editorDraft.value == before.keyBarConfig()
                        ) {
                            // Layouts have different default keys. An untouched draft follows them.
                            editorDraft.value = app.store.settings.value.keyBarConfig()
                        }
                    }
                }
                stickyHeader {
                    EditorPreview(selected, draft, previewWidth, scrolls = previewWidth > pageWidth, unsaved = canSave)
                }
                item {
                    KeyListControls(
                        draft, selected, wide, Modifier.editorPage(),
                        onRows = { editorDraft.value = draft.copy(rows = it) },
                        onAdd = { adding = it },
                    )
                }
                itemsIndexed(draft.keys, key = { _, key -> key.id }) { index, key ->
                    val active = drag.id == key.id
                    Column(
                        // The dragged row follows the finger, so only the rows it passes are animated.
                        (if (active) Modifier else motion.item(this)).editorPage().padding(horizontal = 8.dp)
                            .zIndex(if (active) 1f else 0f).graphicsLayer { translationY = drag.translation(key.id) },
                    ) {
                        if (index == onBar) {
                            Text(
                                stringResource(R.string.kb_cut_marker, sessionWidth.value.toInt()),
                                color = K.accentText, fontSize = 12.sp,
                                modifier = Modifier.fillMaxWidth().background(K.chrome).padding(horizontal = 16.dp, vertical = 8.dp),
                            )
                        }
                        KeyEditorRow(
                            key, drag, fixed = selected == KeyBarStyle.Deck && key.action.fixedOnDeck(wide),
                            first = index == 0, last = index == draft.keys.lastIndex,
                            onDragMove = { delta -> drag.target(key.id, delta)?.let { move(key.id, it, delta) } },
                            onMoveUp = { draft.keys.getOrNull(index - 1)?.let { move(key.id, it.id, -1f) } },
                            onMoveDown = { draft.keys.getOrNull(index + 1)?.let { move(key.id, it.id, 1f) } },
                            onRemove = { editorDraft.value = draft.copy(keys = draft.keys.filterNot { it.id == key.id }) },
                            onResize = { size ->
                                editorDraft.value = draft.copy(keys = draft.keys.map { if (it.id == key.id) it.copy(size = size) else it })
                            },
                        )
                    }
                }
                item {
                    Box(Modifier.editorPage().padding(start = 16.dp, end = 16.dp, top = 24.dp)) {
                        EditorPicker(
                            stringResource(R.string.kb_reset), stringResource(R.string.kb_choose_preset), KeyBarPreset.entries,
                            { preset ->
                                stringResource(when (preset) {
                                    KeyBarPreset.Deck -> R.string.kb_preset_deck
                                    KeyBarPreset.Agent -> R.string.kb_preset_agent
                                    KeyBarPreset.Shell -> R.string.kb_preset_shell
                                })
                            },
                            pick = { if (draft != KeyBarConfig.preset(it)) reset = it },
                        )
                    }
                }
            }
        }
    }

    reset?.let { preset ->
        EditorConfirmDialog(
            R.string.kb_reset, R.string.kb_reset_description, R.string.kb_replace_keys,
            onCancel = { reset = null },
            onConfirm = {
                editorDraft.value = KeyBarConfig.preset(preset)
                reset = null
            },
        )
    }
    adding?.let { section ->
        KeyPalette(section, onCancel = { adding = null }) { key ->
            val current = editorDraft.value
            if (adding != null && current.keys.size < KeyBarConfig.MAX_KEYS && key.isValid()) {
                adding = null
                editorDraft.value = current.copy(keys = current.keys + key)
                val covered = list.previewBottom()
                scope.launch { list.animateScrollToItem(KeysIndex + current.keys.size, -covered) }
            }
        }
    }
}

/** Position of the preview, which stays at the top, and of the first key in the list. */
private const val PreviewIndex = 1
private const val KeysIndex = 3

private fun LazyListState.previewBottom(): Int =
    layoutInfo.visibleItemsInfo.firstOrNull { it.index == PreviewIndex }?.let { it.offset + it.size } ?: 0

private fun Modifier.editorPage() = fillMaxWidth().wrapContentWidth().widthIn(max = 640.dp).fillMaxWidth()

@Composable
private fun EditorPreview(style: KeyBarStyle, draft: KeyBarConfig, width: Dp, scrolls: Boolean, unsaved: Boolean) {
    // Above a dragged row, which is raised over its neighbors.
    Column(Modifier.zIndex(2f).fillMaxWidth().background(K.chrome)) {
        Row(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(stringResource(R.string.kb_preview_style, stringResource(style.title)), color = K.muted, fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f).semantics { heading() })
            if (unsaved) Text(stringResource(R.string.kb_unsaved), color = K.accentText, fontSize = 12.sp)
        }
        key(style) {
            Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                style.Preview(draft, Modifier.width(width))
            }
        }
        if (scrolls) Text(stringResource(R.string.kb_preview_scroll), color = K.muted, fontSize = 12.sp,
            modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 4.dp))
        Box(Modifier.height(8.dp))
        Divider()
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun KeyListControls(
    draft: KeyBarConfig,
    selected: KeyBarStyle,
    wide: Boolean,
    modifier: Modifier,
    onRows: (Int) -> Unit,
    onAdd: (PaletteSection) -> Unit,
) {
    Column(modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(stringResource(R.string.kb_customize_current), color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold,
            modifier = Modifier.semantics { heading() })
        Text(stringResource(if (selected.customizable) R.string.kb_custom_current else R.string.kb_custom_other),
            color = K.muted, fontSize = 13.sp)
        if (selected == KeyBarStyle.Deck && draft.keys.any { it.action.fixedOnDeck(wide) }) {
            Text(stringResource(if (wide) R.string.st_key_fixed_wide else R.string.st_key_fixed_cover, stringResource(selected.title)),
                color = K.muted, fontSize = 13.sp)
        }
        if (selected != KeyBarStyle.Deck) {
            Text(stringResource(R.string.kb_rows), color = K.muted, fontSize = 13.sp)
            Row(Modifier.fillMaxWidth().selectableGroup()) {
                for (rows in 1..2) {
                    EditorChip(
                        stringResource(if (rows == 1) R.string.kb_one_row else R.string.kb_two_rows),
                        draft.rows == rows, { onRows(rows) }, Modifier.weight(1f),
                    )
                }
            }
        }
        val room = draft.keys.size < KeyBarConfig.MAX_KEYS
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            KButton(stringResource(R.string.kb_add_key), { onAdd(PaletteSection.Terminal) }, enabled = room, icon = Icons.Default.Add)
            KButton(stringResource(R.string.kb_add_app_command), { onAdd(PaletteSection.App) }, enabled = room, icon = Icons.Default.Add)
        }
        if (!room) Text(stringResource(R.string.kb_at_limit, KeyBarConfig.MAX_KEYS), color = K.muted, fontSize = 13.sp)
        Text(stringResource(if (draft.keys.isEmpty()) R.string.kb_no_keys else R.string.st_key_list_help), color = K.muted, fontSize = 13.sp)
    }
}

@Composable
private fun EditorConfirmDialog(
    @StringRes title: Int,
    @StringRes description: Int,
    @StringRes confirm: Int,
    onCancel: () -> Unit,
    onConfirm: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text(stringResource(title)) },
        text = { Text(stringResource(description)) },
        confirmButton = { KButton(stringResource(confirm), onConfirm, Modifier.heightIn(min = 48.dp), Tone.Danger) },
        dismissButton = { KButton(stringResource(R.string.kb_cancel), onCancel, Modifier.heightIn(min = 48.dp), Tone.Quiet) },
    )
}

@Composable
private fun KeyEditorRow(
    item: KeyBarKey,
    drag: KeyOrderDrag,
    fixed: Boolean,
    first: Boolean,
    last: Boolean,
    onDragMove: (Float) -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit,
    onRemove: () -> Unit,
    onResize: (KeyBarSize) -> Unit,
) {
    val action = actionName(item.action)
    val title = item.label ?: action
    val detail = if (fixed) stringResource(R.string.st_key_fixed, stringResource(KeyBarStyle.Deck.title)) else when (val a = item.action) {
        is KeyBarAction.Text -> if (item.label == null) a.value else stringResource(R.string.kb_labeled_action, action, a.value)
        is KeyBarAction.App -> if (item.label == null) stringResource(R.string.kb_app_action)
            else stringResource(R.string.kb_labeled_action, stringResource(R.string.kb_app_action), action)
        else -> action.takeIf { item.label != null }
    }
    val active = drag.id == item.id
    val square = CornerSize(0.dp)
    val shape = when {
        active -> KShape.control
        first && last -> KShape.panel
        first -> KShape.panel.copy(bottomStart = square, bottomEnd = square)
        last -> KShape.panel.copy(topStart = square, topEnd = square)
        else -> RectangleShape
    }
    Box(Modifier.fillMaxWidth().clip(shape).background(if (active) K.raised else K.chrome)) {
        if (!first && !active) Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp).height(1.dp).background(K.border))
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically) {
            KeyHandle(title, item.id, drag, first, last, onDragMove, onMoveUp, onMoveDown)
            Box(Modifier.width(KeyBarSize.L.pitchDp.dp).graphicsLayer { alpha = if (fixed) 0.5f else 1f }.clearAndSetSemantics {}) {
                DeckKeyCap(item, Modifier.size(item.size.pitchDp.dp, DeckRowHeight))
            }
            Column(Modifier.weight(1f).padding(horizontal = 8.dp, vertical = 4.dp)) {
                Text(title, color = K.fg, fontSize = 15.sp, lineHeight = 19.sp, maxLines = if (detail == null) 2 else 1,
                    overflow = TextOverflow.Ellipsis)
                if (detail != null) Text(detail, color = K.muted, fontSize = 12.sp, lineHeight = 15.sp,
                    maxLines = if (fixed) 2 else 1, overflow = TextOverflow.Ellipsis)
            }
            KeySizeButton(title, item.size, onResize)
            EditorIcon(Icons.Default.RemoveCircleOutline, stringResource(R.string.kb_remove, title), onClick = onRemove)
        }
    }
}

/** Drag to reorder. A tap offers the same moves without dragging. */
@Composable
private fun KeyHandle(
    title: String,
    id: String,
    drag: KeyOrderDrag,
    first: Boolean,
    last: Boolean,
    onDragMove: (Float) -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit,
) {
    var menu by remember { mutableStateOf(false) }
    val haptic = LocalHapticFeedback.current
    val currentDragMove by rememberUpdatedState(onDragMove)
    val label = stringResource(R.string.st_key_move, title)
    val up = stringResource(R.string.st_key_move_up)
    val down = stringResource(R.string.st_key_move_down)
    Box {
        Box(
            Modifier.size(48.dp).clip(KShape.control)
                .pointerInput(drag, id) {
                    detectVerticalDragGestures(
                        onDragStart = { if (drag.start(id)) haptic.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate) },
                        onDragEnd = { drag.stop(id) },
                        onDragCancel = { drag.stop(id) },
                        onVerticalDrag = { _, amount ->
                            drag.dragBy(id, amount)
                            currentDragMove(amount)
                        },
                    )
                }
                .clickable(role = Role.Button) { menu = true }
                .semantics {
                    contentDescription = label
                    customActions = buildList {
                        if (!first) add(CustomAccessibilityAction(up) { onMoveUp(); true })
                        if (!last) add(CustomAccessibilityAction(down) { onMoveDown(); true })
                    }
                },
            contentAlignment = Alignment.Center,
        ) { Icon(Icons.Default.DragHandle, null, tint = K.muted, modifier = Modifier.size(20.dp)) }
        DropdownMenu(menu, { menu = false }, shape = KShape.panel, containerColor = K.popover) {
            // Stays open, so that a key can move several places.
            MoveItem(up, Icons.Default.KeyboardArrowUp, !first, onMoveUp)
            MoveItem(down, Icons.Default.KeyboardArrowDown, !last, onMoveDown)
        }
    }
}

@Composable
private fun MoveItem(label: String, icon: ImageVector, enabled: Boolean, onClick: () -> Unit) {
    val ink = if (enabled) K.fg else K.dim
    DropdownMenuItem(
        text = { Text(label, color = ink, fontSize = 15.sp) }, onClick = onClick, enabled = enabled,
        leadingIcon = { Icon(icon, null, tint = ink, modifier = Modifier.size(20.dp)) },
    )
}

/** A tap takes the next size and starts over after the largest. */
@Composable
private fun KeySizeButton(title: String, size: KeyBarSize, onResize: (KeyBarSize) -> Unit) {
    val name = stringResource(size.nameResource())
    val label = stringResource(R.string.st_key_size, title)
    val state = stringResource(R.string.kb_size, name, size.pitchDp)
    val next = KeyBarSize.entries[(size.ordinal + 1) % KeyBarSize.entries.size]
    val nextLabel = stringResource(R.string.st_key_size_set, stringResource(next.nameResource()))
    val actions = KeyBarSize.entries.filter { it != size }.map { option ->
        CustomAccessibilityAction(stringResource(R.string.st_key_size_set, stringResource(option.nameResource()))) { onResize(option); true }
    }
    Box(
        Modifier.size(48.dp).pressScale().clip(KShape.control)
            .clickable(role = Role.Button, onClickLabel = nextLabel) { onResize(next) }
            .semantics { contentDescription = label; stateDescription = state; customActions = actions },
        contentAlignment = Alignment.Center,
    ) {
        Box(Modifier.size(width = 36.dp, height = 32.dp).border(1.dp, K.border, KShape.key), contentAlignment = Alignment.Center) {
            Text(name, color = K.fg, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.clearAndSetSemantics {})
        }
    }
}

private class KeyOrderDrag(private val list: LazyListState) {
    var id by mutableStateOf<String?>(null)
        private set
    private var top by mutableFloatStateOf(0f)
    private var height = 0

    fun start(key: String): Boolean {
        val row = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == key } ?: return false
        top = row.offset.toFloat()
        height = row.size
        id = key
        return true
    }

    fun stop(key: String) {
        if (id == key) id = null
    }

    fun dragBy(key: String, delta: Float) {
        if (id == key) top += delta
    }

    fun translation(key: String): Float {
        if (id != key) return 0f
        val row = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == key } ?: return 0f
        return top - row.offset
    }

    fun target(key: String, delta: Float): String? {
        if (id != key || delta == 0f) return null
        val rows = list.layoutInfo.visibleItemsInfo
        val row = rows.firstOrNull { it.key == key } ?: return null
        val center = top + height / 2f
        val target = if (delta > 0f) {
            rows.lastOrNull { it.index > row.index && it.key is String && center >= it.offset + it.size / 2f }
        } else {
            rows.firstOrNull { it.index < row.index && it.key is String && center <= it.offset + it.size / 2f }
        }
        return target?.key as? String
    }

    fun edgeDirection(distance: Float): Int {
        if (id == null) return 0
        val center = top + height / 2f
        val viewport = list.layoutInfo
        return when {
            center < list.previewBottom() + distance && list.canScrollBackward -> -1
            center > viewport.viewportEndOffset - distance && list.canScrollForward -> 1
            else -> 0
        }
    }
}

@StringRes
private fun KeyBarSize.nameResource(): Int = when (this) {
    KeyBarSize.XS -> R.string.kb_size_xs
    KeyBarSize.S -> R.string.kb_size_s
    KeyBarSize.M -> R.string.kb_size_m
    KeyBarSize.L -> R.string.kb_size_l
}

private enum class PaletteSection { Terminal, App }

private enum class PaletteKind(@StringRes val title: Int) {
    Named(R.string.kb_named), Character(R.string.kb_character), Text(R.string.kb_text_snippet), Latch(R.string.kb_latch),
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun KeyPalette(section: PaletteSection, onCancel: () -> Unit, onAdd: (KeyBarKey) -> Unit) {
    var kind by rememberSaveable { mutableStateOf(PaletteKind.Named) }
    var named by rememberSaveable { mutableStateOf<KeyBarNamedKey?>(null) }
    var modifier by rememberSaveable { mutableStateOf(KeyBarModifier.Ctrl) }
    var appAction by rememberSaveable { mutableStateOf<KeyBarAppAction?>(null) }
    var ctrl by rememberSaveable { mutableStateOf(false) }
    var alt by rememberSaveable { mutableStateOf(false) }
    var shift by rememberSaveable { mutableStateOf(false) }
    var enter by rememberSaveable { mutableStateOf(false) }
    val label = rememberTextFieldState()
    val char = rememberTextFieldState()
    val text = rememberTextFieldState()
    val id = rememberSaveable { UUID.randomUUID().toString() }
    val value = char.text.toString()
    val ctrlAvailable = supportsKeyBarCtrl(value)
    val action = if (section == PaletteSection.App) {
        appAction?.let { KeyBarAction.App(it) }
    } else when (kind) {
        PaletteKind.Named -> named?.let { KeyBarAction.Named(it, ctrl, alt, shift) }
        PaletteKind.Character -> KeyBarAction.Char(value, ctrl, alt)
        PaletteKind.Text -> KeyBarAction.Text(text.text.toString(), enter)
        PaletteKind.Latch -> KeyBarAction.Latch(modifier)
    }
    val draftKey = action?.let { KeyBarKey(id, it) }
    val actionValid = draftKey?.isValid() == true
    val key = draftKey?.copy(label = label.text.toString().trim().takeIf { it.isNotEmpty() })
    val valid = actionValid && key?.isValid() == true
    val labelInvalid = actionValid && !valid

    Dialog(onDismissRequest = onCancel, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier.padding(horizontal = 16.dp).widthIn(max = 480.dp).fillMaxWidth()
                .heightIn(max = 600.dp).clip(KShape.panel).background(K.popover).padding(16.dp),
        ) {
            Text(
                stringResource(if (section == PaletteSection.App) R.string.kb_add_app_command else R.string.kb_add_key),
                color = K.fg, style = MaterialTheme.typography.titleMedium,
            )
            Column(
                Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (section == PaletteSection.App) {
                    Text(stringResource(R.string.kb_app_description), color = K.muted, style = MaterialTheme.typography.bodySmall)
                    Column(Modifier.selectableGroup()) {
                        for (option in KeyBarAppAction.entries) {
                            EditorChip(
                                stringResource(option.nameResource()), appAction == option, { appAction = option }, Modifier.fillMaxWidth(),
                            )
                        }
                    }
                } else {
                    EditorPicker(stringResource(R.string.kb_action), stringResource(kind.title), PaletteKind.entries,
                        { stringResource(it.title) }, pick = { kind = it })
                    when (kind) {
                        PaletteKind.Named -> NamedKeyPicker(named) { named = it }
                        PaletteKind.Character -> {
                            KField(
                                char, stringResource(R.string.kb_character), placeholder = stringResource(R.string.kb_character_hint),
                                mono = true, invalid = value.isNotEmpty() && !actionValid,
                                inputTransformation = InputTransformation.maxLength(2),
                            )
                            if (value.isNotEmpty() && !isKeyBarCharacter(value)) {
                                EditorError(R.string.kb_character_invalid)
                            } else if (value.isNotEmpty() && ctrl && !ctrlAvailable) {
                                EditorError(R.string.kb_ctrl_invalid)
                            }
                        }
                        PaletteKind.Text -> {
                            KField(
                                text, stringResource(R.string.kb_text_snippet), mono = true, invalid = text.text.isNotEmpty() && !actionValid,
                                placeholder = stringResource(R.string.kb_text_hint),
                                inputTransformation = InputTransformation.maxLength(KeyBarConfig.MAX_TEXT_LENGTH),
                            )
                            if (text.text.isNotEmpty() && !actionValid) EditorError(R.string.kb_text_invalid)
                            EditorChip(
                                stringResource(R.string.kb_append_enter), enter, { enter = !enter }, Modifier.fillMaxWidth(), exclusive = false,
                            )
                        }
                        PaletteKind.Latch -> EditorPicker(
                            stringResource(R.string.kb_modifier), stringResource(modifier.nameResource()), KeyBarModifier.entries,
                            { stringResource(it.nameResource()) }, pick = { modifier = it },
                        )
                    }
                    if (kind == PaletteKind.Character || (kind == PaletteKind.Named && named != null)) {
                        Row(Modifier.fillMaxWidth()) {
                            EditorChip(
                                stringResource(R.string.kb_ctrl), ctrl, { ctrl = !ctrl }, Modifier.weight(1f),
                                enabled = ctrl || kind == PaletteKind.Named || ctrlAvailable, exclusive = false,
                            )
                            EditorChip(stringResource(R.string.kb_alt), alt, { alt = !alt }, Modifier.weight(1f), exclusive = false)
                            if (kind == PaletteKind.Named) {
                                EditorChip(stringResource(R.string.kb_shift), shift, { shift = !shift }, Modifier.weight(1f), exclusive = false)
                            }
                        }
                    }
                }
                if (action != null) {
                    KField(
                        label, stringResource(R.string.kb_label), placeholder = actionName(action, compact = true),
                        invalid = labelInvalid, inputTransformation = InputTransformation.maxLength(KeyBarConfig.MAX_LABEL_LENGTH),
                    )
                    if (labelInvalid) EditorError(R.string.kb_label_invalid)
                }
            }
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                KButton(stringResource(R.string.kb_cancel), onCancel, Modifier.heightIn(min = 48.dp), Tone.Quiet)
                KButton(
                    stringResource(R.string.kb_add), { if (key != null && valid) onAdd(key) }, Modifier.heightIn(min = 48.dp),
                    Tone.Primary, enabled = valid,
                )
            }
        }
    }
}

@Composable
private fun EditorError(@StringRes message: Int) {
    Text(stringResource(message), color = K.error, style = MaterialTheme.typography.bodySmall)
}

private enum class NamedKeyGroup(@StringRes val title: Int, val options: List<KeyBarNamedKey>) {
    Common(R.string.kb_group_common, listOf(KeyBarNamedKey.Enter, KeyBarNamedKey.Escape, KeyBarNamedKey.Tab, KeyBarNamedKey.Backspace)),
    Navigation(R.string.kb_group_navigation, listOf(
        KeyBarNamedKey.Up, KeyBarNamedKey.Down, KeyBarNamedKey.Left, KeyBarNamedKey.Right,
        KeyBarNamedKey.Home, KeyBarNamedKey.End, KeyBarNamedKey.PageUp, KeyBarNamedKey.PageDown,
    )),
    Editing(R.string.kb_group_editing, listOf(KeyBarNamedKey.Delete, KeyBarNamedKey.Insert)),
}

internal fun KeyBarNamedKey.matchesKeyBarSearch(query: String, label: String, compact: String): Boolean {
    val term = query.trim()
    if (term.isEmpty() || label.contains(term, ignoreCase = true) || compact.contains(term, ignoreCase = true)) return true
    val normalized = term.filter(Char::isLetterOrDigit)
    if (normalized.isEmpty()) return false
    if (name.contains(normalized, ignoreCase = true) ||
        label.filter(Char::isLetterOrDigit).contains(normalized, ignoreCase = true)
    ) return true
    return when (this) {
        KeyBarNamedKey.Enter -> "return".contains(normalized, ignoreCase = true)
        KeyBarNamedKey.PageDown -> "pgdown".contains(normalized, ignoreCase = true)
        else -> false
    }
}

@Composable
private fun NamedKeyPicker(selected: KeyBarNamedKey?, onSelect: (KeyBarNamedKey?) -> Unit) {
    if (selected != null) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                stringResource(R.string.kb_labeled_action, stringResource(R.string.kb_key), stringResource(selected.nameResource())),
                color = K.fg, style = MaterialTheme.typography.bodyMedium,
            )
            KButton(stringResource(R.string.kb_change_key), { onSelect(null) }, Modifier.heightIn(min = 48.dp), Tone.Quiet)
        }
        return
    }
    val search = rememberTextFieldState()
    val query = search.text.toString()
    val keyboard = LocalSoftwareKeyboardController.current
    KField(search, stringResource(R.string.kb_search_keys), placeholder = stringResource(R.string.kb_search_key_hint))
    var found = false
    Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        for (group in NamedKeyGroup.entries) {
            var headingShown = false
            for (option in group.options) {
                val label = stringResource(option.nameResource())
                if (!option.matchesKeyBarSearch(query, label, stringResource(option.nameResource(compact = true)))) continue
                if (!headingShown) {
                    Text(
                        stringResource(group.title), color = K.muted, style = MaterialTheme.typography.labelMedium,
                        modifier = Modifier.padding(top = 8.dp).semantics { heading() },
                    )
                    headingShown = true
                    found = true
                }
                EditorChip(
                    label, false, { keyboard?.hide(); onSelect(option) }, Modifier.fillMaxWidth(),
                )
            }
        }
        if (!found) {
            Text(stringResource(R.string.kb_search_empty), color = K.muted, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
private fun <T> EditorPicker(
    title: String,
    value: String,
    options: List<T>,
    text: @Composable (T) -> String,
    detail: (@Composable (T) -> String)? = null,
    pick: (T) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        Text(title, color = K.muted, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(bottom = 4.dp))
        Box(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(KShape.control).background(K.input)
                    .border(1.dp, K.border, KShape.control)
                    .clickable(role = Role.Button) { open = true }.padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(value, color = K.fg, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                Icon(Icons.Default.KeyboardArrowDown, null, tint = K.muted, modifier = Modifier.size(20.dp))
            }
            DropdownMenu(open, { open = false }, shape = KShape.panel, containerColor = K.popover, modifier = Modifier.heightIn(max = 400.dp)) {
                for (option in options) DropdownMenuItem(
                    text = {
                        Column(Modifier.padding(vertical = if (detail != null) 6.dp else 0.dp)) {
                            Text(text(option), color = K.fg, style = MaterialTheme.typography.bodyMedium)
                            if (detail != null) Text(
                                detail(option), color = K.muted, style = MaterialTheme.typography.bodySmall,
                                maxLines = 2, overflow = TextOverflow.Ellipsis,
                            )
                        }
                    },
                    onClick = { open = false; pick(option) },
                )
            }
        }
    }
}

@Composable
private fun EditorChip(text: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier, enabled: Boolean = true, exclusive: Boolean = true) {
    val input = if (exclusive) {
        Modifier.selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
    } else {
        Modifier.toggleable(selected, enabled = enabled, role = Role.Checkbox, onValueChange = { onClick() })
    }
    Box(
        modifier.heightIn(min = 48.dp).clip(KShape.key).then(input).padding(2.dp)
            .background(if (selected) K.selected else K.raised, KShape.key)
            .then(if (selected) Modifier.border(1.dp, K.ring, KShape.key) else Modifier)
            .padding(horizontal = 4.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, color = if (selected) K.accentText else if (enabled) K.fg else K.muted,
            style = MaterialTheme.typography.labelMedium, textAlign = TextAlign.Center)
    }
}

@Composable
private fun EditorIcon(icon: ImageVector, label: String, enabled: Boolean = true, onClick: () -> Unit) {
    Box(
        Modifier.size(48.dp).clip(KShape.control).clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, null, tint = if (enabled) K.muted else K.border, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun KeyBarStylePicker(selected: KeyBarStyle, modifier: Modifier, choose: (KeyBarStyle) -> Unit) {
    Column(
        modifier.padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        EditorPicker(
            stringResource(R.string.kb_layout), stringResource(selected.title), KeyBarStyle.entries,
            text = { stringResource(it.title) }, detail = { stringResource(it.usage) }, pick = choose,
        )
        Text(stringResource(selected.usage), color = K.muted, fontSize = 13.sp)
        Text(stringResource(R.string.kb_layout_immediate), color = K.muted, fontSize = 13.sp)
    }
}
