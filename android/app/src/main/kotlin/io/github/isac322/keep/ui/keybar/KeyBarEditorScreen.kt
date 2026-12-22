package io.github.isac322.keep.ui.keybar

import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.zIndex
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.R
import io.github.isac322.keep.ui.Divider
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KButton
import io.github.isac322.keep.ui.KField
import io.github.isac322.keep.ui.Tone
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import java.io.IOException
import java.util.UUID

private val draftSaver = Saver<KeyBarConfig, String>(
    save = { it.encode().toString() },
    restore = { KeyBarConfig.decode(Json.parseToJsonElement(it)) },
)

internal class KeyBarEditorDraft(private val config: MutableState<KeyBarConfig>) {
    var value by config
    var discardAction by mutableStateOf<(() -> Unit)?>(null)
        private set

    fun requestLeave(app: KeepApp, leave: () -> Unit) {
        if (value == KeyBarConfig.decode(app.store.settings.value.keyBar)) leave()
        else discardAction = leave
    }

    fun closeDiscardDialog(app: KeepApp, discard: Boolean) {
        val leave = discardAction
        discardAction = null
        if (discard && leave != null) {
            value = KeyBarConfig.decode(app.store.settings.value.keyBar)
            leave()
        }
    }
}

@Composable
internal fun rememberKeyBarEditorDraft(app: KeepApp): KeyBarEditorDraft {
    val config = rememberSaveable(stateSaver = draftSaver) {
        mutableStateOf(KeyBarConfig.decode(app.store.settings.value.keyBar))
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
    sessionWidth: Dp? = null,
    embedded: Boolean = false,
    routeActive: Boolean = true,
) {
    val settings by app.store.settings.collectAsState()
    val saved = remember(settings.keyBar) { KeyBarConfig.decode(settings.keyBar) }
    val selected = KeyBarStyle.of(settings.keyBarStyle)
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
                style = if (embedded) MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleLarge,
                modifier = Modifier.weight(1f).semantics { heading() },
            )
            KButton(
                stringResource(R.string.kb_save_current), {
                    val current = editorDraft.value
                    if (current.canSaveOver(KeyBarConfig.decode(app.store.settings.value.keyBar)) &&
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
            val width = sessionWidth?.takeIf { it > 0.dp } ?: maxWidth
            val visiblePreviewWidth = if (selected == KeyBarStyle.Current) width else maxWidth
            val previewPx = with(density) { width.roundToPx() }
            val onBar = remember(draft, previewPx, density) {
                KeyBarLayout.fit(draft, previewPx) { dp -> with(density) { dp.dp.roundToPx() } }.rows.sumOf { it.keys.size }
            }
            LazyColumn(Modifier.fillMaxSize(), state = list) {
                item {
                    KeyBarStylePicker(selected) { style ->
                        if (style != KeyBarStyle.of(app.store.settings.value.keyBarStyle)) {
                            writeSettings { app.store.updateSettings { it.copy(keyBarStyle = style.id) } }
                        }
                    }
                    Divider()
                    val styleName = stringResource(selected.title)
                    Column(
                        Modifier.fillMaxWidth().background(K.chrome).padding(top = 12.dp, bottom = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            stringResource(R.string.kb_preview_style, styleName),
                            color = K.fg, style = MaterialTheme.typography.titleSmall,
                            modifier = Modifier.padding(horizontal = 16.dp).semantics { heading() },
                        )
                        key(selected) {
                            Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                                selected.Preview(draft, Modifier.width(visiblePreviewWidth))
                            }
                        }
                        if (visiblePreviewWidth > this@BoxWithConstraints.maxWidth) {
                            Text(
                                stringResource(R.string.kb_preview_scroll), color = K.muted, style = MaterialTheme.typography.bodySmall,
                                modifier = Modifier.padding(horizontal = 16.dp),
                            )
                        }
                        Text(
                            stringResource(selected.usage), color = K.muted, style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.padding(horizontal = 16.dp),
                        )
                    }
                    Divider()
                    CurrentEditorControls(
                        draft, selected, canSave, onRows = { editorDraft.value = draft.copy(rows = it) },
                        onPreset = { if (draft != KeyBarConfig.preset(it)) reset = it },
                        onAdd = { adding = it },
                    )
                }
                itemsIndexed(draft.keys, key = { _, key -> key.id }) { index, key ->
                    if (index == onBar) {
                        Text(
                            stringResource(R.string.kb_cut_marker, width.value.toInt()),
                            color = K.accentText, style = MaterialTheme.typography.labelMedium,
                            modifier = Modifier.fillMaxWidth().background(K.chrome).padding(horizontal = 16.dp, vertical = 8.dp),
                        )
                    }
                    KeyEditorRow(
                        key, drag, canMoveUp = index != 0, canMoveDown = index != draft.keys.lastIndex,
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
                // The editor controls occupy the first list item.
                scope.launch { list.animateScrollToItem(current.keys.size + 1) }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CurrentEditorControls(
    draft: KeyBarConfig,
    selected: KeyBarStyle,
    canSave: Boolean,
    onRows: (Int) -> Unit,
    onPreset: (KeyBarPreset) -> Unit,
    onAdd: (PaletteSection) -> Unit,
) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            stringResource(R.string.kb_customize_current), color = K.fg, style = MaterialTheme.typography.titleSmall,
            modifier = Modifier.semantics { heading() },
        )
        Text(
            stringResource(if (selected == KeyBarStyle.Current) R.string.kb_custom_current else R.string.kb_custom_other),
            color = K.muted, style = MaterialTheme.typography.bodySmall,
        )
        if (canSave) {
            Text(stringResource(R.string.kb_unsaved), color = K.accentText, style = MaterialTheme.typography.labelMedium)
        }
        Text(stringResource(R.string.kb_rows), color = K.muted, style = MaterialTheme.typography.labelMedium)
        Row(Modifier.fillMaxWidth().selectableGroup()) {
            for (rows in 1..2) {
                EditorChip(
                    stringResource(if (rows == 1) R.string.kb_one_row else R.string.kb_two_rows),
                    draft.rows == rows, { onRows(rows) }, Modifier.weight(1f),
                )
            }
        }
        EditorPicker(
            stringResource(R.string.kb_reset), stringResource(R.string.kb_choose_preset), KeyBarPreset.entries,
            { preset -> stringResource(if (preset == KeyBarPreset.Agent) R.string.kb_preset_agent else R.string.kb_preset_shell) },
            onPreset,
        )
        Text(
            stringResource(R.string.kb_order), color = K.fg, style = MaterialTheme.typography.titleSmall,
            modifier = Modifier.padding(top = 8.dp).semantics { heading() },
        )
        val room = draft.keys.size < KeyBarConfig.MAX_KEYS
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            KButton(
                stringResource(R.string.kb_add_key), { onAdd(PaletteSection.Terminal) }, Modifier.heightIn(min = 48.dp),
                Tone.Quiet, enabled = room, icon = Icons.Default.Add,
            )
            KButton(
                stringResource(R.string.kb_add_app_command), { onAdd(PaletteSection.App) }, Modifier.heightIn(min = 48.dp),
                Tone.Quiet, enabled = room, icon = Icons.Default.Add,
            )
        }
        if (!room || draft.keys.isEmpty()) {
            Text(
                if (room) stringResource(R.string.kb_no_keys) else stringResource(R.string.kb_at_limit, KeyBarConfig.MAX_KEYS),
                color = K.muted, style = MaterialTheme.typography.bodySmall,
            )
        }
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
    canMoveUp: Boolean,
    canMoveDown: Boolean,
    onDragMove: (Float) -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit,
    onRemove: () -> Unit,
    onResize: (KeyBarSize) -> Unit,
) {
    val action = actionName(item.action)
    val title = item.label ?: action
    val detail = when (val a = item.action) {
        is KeyBarAction.Text -> if (item.label == null) a.value else stringResource(R.string.kb_labeled_action, action, a.value)
        is KeyBarAction.App -> if (item.label == null) stringResource(R.string.kb_app_action)
            else stringResource(R.string.kb_labeled_action, stringResource(R.string.kb_app_action), action)
        else -> action.takeIf { item.label != null }
    }
    val active = drag.id == item.id
    val haptic = LocalHapticFeedback.current
    val reorder = stringResource(R.string.kb_drag, title)
    val sizeChips = @Composable { modifier: Modifier ->
        Row(modifier.selectableGroup()) {
            for (size in KeyBarSize.entries) {
                EditorChip(
                    stringResource(R.string.kb_size, stringResource(size.nameResource()), size.pitchDp), item.size == size,
                    { onResize(size) }, Modifier.weight(1f),
                )
            }
        }
    }
    val actions = @Composable {
        EditorIcon(Icons.Default.KeyboardArrowUp, stringResource(R.string.kb_move_up, title), canMoveUp, onMoveUp)
        EditorIcon(Icons.Default.KeyboardArrowDown, stringResource(R.string.kb_move_down, title), canMoveDown, onMoveDown)
        EditorIcon(Icons.Default.RemoveCircleOutline, stringResource(R.string.kb_remove, title), onClick = onRemove)
    }
    BoxWithConstraints(
        Modifier.fillMaxWidth().zIndex(if (active) 1f else 0f)
            .graphicsLayer { translationY = drag.translation(item.id) }
            .background(if (active) K.raised else K.canvas),
    ) {
        val fontScale = LocalDensity.current.fontScale.coerceAtLeast(1f)
        val inlineSizes = maxWidth >= 660.dp * fontScale
        val inlineActions = maxWidth >= 340.dp * fontScale
        Column(Modifier.fillMaxWidth()) {
            Divider()
            Row(Modifier.fillMaxWidth().padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Box(
                    Modifier.size(48.dp).semantics { contentDescription = reorder }.pointerInput(drag, item.id) {
                        detectDragGesturesAfterLongPress(
                            onDragStart = { if (drag.start(item.id)) haptic.performHapticFeedback(HapticFeedbackType.LongPress) },
                            onDragEnd = { drag.stop(item.id) },
                            onDragCancel = { drag.stop(item.id) },
                            onDrag = { _, amount ->
                                drag.dragBy(item.id, amount.y)
                                onDragMove(amount.y)
                            },
                        )
                    },
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Default.DragHandle, null, tint = K.muted, modifier = Modifier.size(20.dp)) }
                Column(Modifier.weight(1f).padding(vertical = 7.dp)) {
                    Text(title, color = K.fg, style = MaterialTheme.typography.bodyMedium)
                    if (detail != null) {
                        Text(detail, color = K.muted, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
                if (inlineSizes) sizeChips(Modifier.width(320.dp * fontScale).padding(horizontal = 8.dp))
                if (inlineActions) actions()
            }
            if (!inlineActions) Row(Modifier.fillMaxWidth().padding(end = 4.dp), horizontalArrangement = Arrangement.End) { actions() }
            if (!inlineSizes) sizeChips(Modifier.fillMaxWidth().padding(horizontal = 12.dp))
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
            center < viewport.viewportStartOffset + distance && list.canScrollBackward -> -1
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
                .heightIn(max = 600.dp).background(K.popover).padding(16.dp),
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
                        { stringResource(it.title) }, { kind = it })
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
                            { stringResource(it.nameResource()) }, { modifier = it },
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
private fun <T> EditorPicker(title: String, value: String, options: List<T>, text: @Composable (T) -> String, pick: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        Text(title, color = K.muted, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(bottom = 4.dp))
        Box(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).background(K.input).border(1.dp, K.border)
                    .clickable(role = Role.Button) { open = true }.padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(value, color = K.fg, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                Icon(Icons.Default.KeyboardArrowDown, null, tint = K.muted, modifier = Modifier.size(20.dp))
            }
            DropdownMenu(open, { open = false }, shape = RectangleShape, containerColor = K.popover, modifier = Modifier.heightIn(max = 320.dp)) {
                for (option in options) DropdownMenuItem(
                    text = { Text(text(option), color = K.fg) },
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
    val shape = RoundedCornerShape(2.dp)
    Box(
        modifier.heightIn(min = 48.dp).then(input).padding(2.dp)
            .background(if (selected) K.selected else K.raised, shape)
            .border(1.dp, if (selected) K.ring else K.border, shape).padding(horizontal = 4.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(text, color = if (selected) K.accentText else if (enabled) K.fg else K.muted,
            style = MaterialTheme.typography.labelMedium, textAlign = TextAlign.Center)
    }
}

@Composable
private fun EditorIcon(icon: ImageVector, label: String, enabled: Boolean = true, onClick: () -> Unit) {
    Box(
        Modifier.size(48.dp).clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, null, tint = if (enabled) K.muted else K.border, modifier = Modifier.size(20.dp))
    }
}

@Composable
private fun KeyBarStylePicker(selected: KeyBarStyle, choose: (KeyBarStyle) -> Unit) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        EditorPicker(stringResource(R.string.kb_layout), stringResource(selected.title), KeyBarStyle.entries, {
            stringResource(it.title)
        }, choose)
        Text(stringResource(R.string.kb_layout_immediate), color = K.muted, style = MaterialTheme.typography.bodySmall)
    }
}
