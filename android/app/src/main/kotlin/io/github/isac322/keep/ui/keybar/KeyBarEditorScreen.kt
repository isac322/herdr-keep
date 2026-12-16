package io.github.isac322.keep.ui.keybar

import androidx.compose.material3.RadioButton
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.graphics.Color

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
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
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
import java.util.UUID

private val draftSaver = Saver<KeyBarConfig, String>(
    save = { it.encode().toString() },
    restore = { KeyBarConfig.decode(Json.parseToJsonElement(it)) },
)

@Composable
fun KeyBarEditorScreen(
    app: KeepApp,
    onBack: () -> Unit,
    sessionWidth: Dp? = null,
    embedded: Boolean = false,
) {
    var draft by rememberSaveable(stateSaver = draftSaver) {
        mutableStateOf(KeyBarConfig.decode(app.store.settings.value.keyBar))
    }
    var adding by rememberSaveable { mutableStateOf(false) }
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val drag = remember(list) { KeyOrderDrag(list) }
    val density = LocalDensity.current
    val edgeDistance = with(density) { 48.dp.toPx() }
    val scrollStep = with(density) { 8.dp.toPx() }
    val edge by remember(drag, edgeDistance) { derivedStateOf { drag.edgeDirection(edgeDistance) } }
    var previewDp by remember { mutableIntStateOf(0) }
    var previewPx by remember { mutableIntStateOf(0) }

    fun move(id: String, target: String, direction: Float) {
        val keys = draft.keys
        val from = keys.indexOfFirst { it.id == id }
        val to = keys.indexOfFirst { it.id == target }
        if (from < 0 || to < 0 || (to - from) * direction <= 0) return
        val reordered = keys.toMutableList()
        val key = reordered.removeAt(from)
        reordered.add(to, key)
        draft = draft.copy(keys = reordered)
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
            if (!embedded) EditorIcon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.kb_back), onClick = onBack)
            Text(
                stringResource(R.string.kb_editor_title), color = K.fg,
                style = if (embedded) MaterialTheme.typography.titleMedium else MaterialTheme.typography.titleLarge,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f).semantics { heading() },
            )
            KButton(stringResource(R.string.kb_save), {
                val encoded = draft.encode()
                app.store.updateSettings { it.copy(keyBar = encoded) }
                if (!embedded) onBack()
            }, Modifier.padding(horizontal = 4.dp).heightIn(min = 48.dp), Tone.Quiet)
        }
        Divider()
        BoxWithConstraints(Modifier.fillMaxWidth().background(K.chrome)) {
            val width = sessionWidth?.takeIf { it > 0.dp } ?: maxWidth
            val widthPx = with(density) { width.roundToPx() }
            SideEffect {
                previewDp = width.value.toInt()
                previewPx = widthPx
            }
            Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
                Text(
                    stringResource(R.string.kb_preview, width.value.toInt()), color = K.muted,
                    style = MaterialTheme.typography.labelMedium,
                    modifier = Modifier.fillMaxWidth().padding(start = 16.dp, top = 10.dp, bottom = 4.dp),
                )
                Box(Modifier.width(width).horizontalScroll(rememberScrollState())) {
                    KeyBarStrip(draft, Modifier.width(width))
                }
            }
        }
        Divider()
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = list) {
            item { KeyBarStylePicker(app) }
            item {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(stringResource(R.string.kb_rows), color = K.muted, style = MaterialTheme.typography.labelMedium)
                    Row(Modifier.fillMaxWidth().selectableGroup()) {
                        for (rows in 1..2) {
                            EditorChip(
                                stringResource(if (rows == 1) R.string.kb_one_row else R.string.kb_two_rows),
                                draft.rows == rows, { draft = draft.copy(rows = rows) }, Modifier.weight(1f),
                            )
                        }
                    }
                    EditorPicker(
                        stringResource(R.string.kb_reset), stringResource(R.string.kb_choose_preset), KeyBarPreset.entries,
                        { preset -> stringResource(if (preset == KeyBarPreset.Agent) R.string.kb_preset_agent else R.string.kb_preset_shell) },
                        { preset -> draft = KeyBarConfig.preset(preset) },
                    )
                }
                Divider()
                Row(
                    Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(stringResource(R.string.kb_order), color = K.fg, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                    KButton(
                        stringResource(R.string.kb_add_key), { adding = true }, Modifier.heightIn(min = 48.dp),
                        Tone.Quiet, enabled = draft.keys.size < KeyBarConfig.MAX_KEYS, icon = Icons.Default.Add,
                    )
                }
                if (draft.keys.size == KeyBarConfig.MAX_KEYS) {
                    Text(
                        stringResource(R.string.kb_at_limit, KeyBarConfig.MAX_KEYS), color = K.muted,
                        style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(start = 16.dp, bottom = 10.dp),
                    )
                }
            }
            if (draft.keys.isEmpty()) item {
                Text(stringResource(R.string.kb_no_keys), color = K.muted, modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp))
            }
            // Where the preview width cuts the saved order: keys after this open from the ⋯ panel.
            // Same pixel fit as KeyBarStrip so the marker matches what the preview shows.
            val onBar = if (previewPx > 0) {
                KeyBarLayout.fit(draft, previewPx) { dp -> with(density) { dp.dp.roundToPx() } }.rows.sumOf { it.keys.size }
            } else draft.keys.size
            itemsIndexed(draft.keys, key = { _, key -> key.id }) { index, key ->
                if (index == onBar) {
                    Text(
                        stringResource(R.string.kb_cut_marker, previewDp),
                        color = K.accentText, style = MaterialTheme.typography.labelMedium,
                        modifier = Modifier.fillMaxWidth().background(K.chrome).padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                }
                KeyEditorRow(
                    key, drag, canMoveUp = index != 0, canMoveDown = index != draft.keys.lastIndex,
                    onDragMove = { delta -> drag.target(key.id, delta)?.let { move(key.id, it, delta) } },
                    onMoveUp = { draft.keys.getOrNull(index - 1)?.let { move(key.id, it.id, -1f) } },
                    onMoveDown = { draft.keys.getOrNull(index + 1)?.let { move(key.id, it.id, 1f) } },
                    onRemove = { draft = draft.copy(keys = draft.keys.filterNot { it.id == key.id }) },
                    onResize = { size -> draft = draft.copy(keys = draft.keys.map { if (it.id == key.id) it.copy(size = size) else it }) },
                )
            }
        }
    }

    if (adding) KeyPalette(onCancel = { adding = false }) { key ->
        if (adding) {
            adding = false
            draft = draft.copy(keys = draft.keys + key)
            val lastItem = draft.keys.size
            scope.launch { list.animateScrollToItem(lastItem) }
        }
    }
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
    BoxWithConstraints(
        Modifier.fillMaxWidth().zIndex(if (active) 1f else 0f)
            .graphicsLayer { translationY = drag.translation(item.id) }
            .background(if (active) K.raised else K.canvas),
    ) {
    // Wide screens keep the size chips on the key's own line so more keys fit on screen.
    val inline = maxWidth >= 600.dp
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
                Text(title, color = K.fg, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (detail != null) {
                    Text(detail, color = K.muted, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (inline) sizeChips(Modifier.width(320.dp).padding(horizontal = 8.dp))
            EditorIcon(Icons.Default.KeyboardArrowUp, stringResource(R.string.kb_move_up, title), canMoveUp, onMoveUp)
            EditorIcon(Icons.Default.KeyboardArrowDown, stringResource(R.string.kb_move_down, title), canMoveDown, onMoveDown)
            EditorIcon(Icons.Default.RemoveCircleOutline, stringResource(R.string.kb_remove, title), onClick = onRemove)
        }
        if (!inline) sizeChips(Modifier.fillMaxWidth().padding(horizontal = 12.dp))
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

private enum class PaletteKind(@StringRes val title: Int) {
    Named(R.string.kb_named), Character(R.string.kb_character), Text(R.string.kb_text_snippet),
    App(R.string.kb_app_action), Latch(R.string.kb_latch),
}

@Composable
private fun KeyPalette(onCancel: () -> Unit, onAdd: (KeyBarKey) -> Unit) {
    var kind by rememberSaveable { mutableStateOf(PaletteKind.Named) }
    var named by rememberSaveable { mutableStateOf(KeyBarNamedKey.Enter) }
    var modifier by rememberSaveable { mutableStateOf(KeyBarModifier.Ctrl) }
    var appAction by rememberSaveable { mutableStateOf(KeyBarAppAction.Paste) }
    var ctrl by rememberSaveable { mutableStateOf(false) }
    var alt by rememberSaveable { mutableStateOf(false) }
    var shift by rememberSaveable { mutableStateOf(false) }
    var enter by rememberSaveable { mutableStateOf(false) }
    val label = rememberTextFieldState()
    val char = rememberTextFieldState()
    val text = rememberTextFieldState()
    val id = rememberSaveable { UUID.randomUUID().toString() }
    val value = char.text.toString()
    val ctrlAvailable = kind == PaletteKind.Named || supportsKeyBarCtrl(value)
    val action = when (kind) {
        PaletteKind.Named -> KeyBarAction.Named(named, ctrl, alt, shift)
        PaletteKind.Character -> KeyBarAction.Char(value, ctrl && ctrlAvailable, alt)
        PaletteKind.Text -> KeyBarAction.Text(text.text.toString(), enter)
        PaletteKind.App -> KeyBarAction.App(appAction)
        PaletteKind.Latch -> KeyBarAction.Latch(modifier)
    }
    val key = KeyBarKey(id, action, label.text.toString().trim().takeIf { it.isNotEmpty() })

    Dialog(onDismissRequest = onCancel, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier.padding(horizontal = 16.dp).widthIn(max = 480.dp).fillMaxWidth()
                .heightIn(max = 600.dp).background(K.popover).padding(16.dp),
        ) {
            Text(stringResource(R.string.kb_add_key), color = K.fg, style = MaterialTheme.typography.titleMedium)
            Column(
                Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                EditorPicker(stringResource(R.string.kb_action), stringResource(kind.title), PaletteKind.entries,
                    { stringResource(it.title) }, { kind = it })
                when (kind) {
                    PaletteKind.Named -> EditorPicker(
                        stringResource(R.string.kb_key), stringResource(named.nameResource()), KeyBarNamedKey.entries,
                        { stringResource(it.nameResource()) }, { named = it },
                    )
                    PaletteKind.Character -> KField(
                        char, stringResource(R.string.kb_character), placeholder = stringResource(R.string.kb_character_hint), mono = true,
                        invalid = value.isNotEmpty() && !isKeyBarCharacter(value), inputTransformation = InputTransformation.maxLength(2),
                    )
                    PaletteKind.Text -> {
                        KField(
                            text, stringResource(R.string.kb_text_snippet), mono = true,
                            placeholder = stringResource(R.string.kb_text_hint),
                            inputTransformation = InputTransformation.maxLength(KeyBarConfig.MAX_TEXT_LENGTH),
                        )
                        EditorChip(stringResource(R.string.kb_append_enter), enter, { enter = !enter }, Modifier.fillMaxWidth(), exclusive = false)
                    }
                    PaletteKind.App -> EditorPicker(
                        stringResource(R.string.kb_app_action), stringResource(appAction.nameResource()), KeyBarAppAction.entries,
                        { stringResource(it.nameResource()) }, { appAction = it },
                    )
                    PaletteKind.Latch -> EditorPicker(
                        stringResource(R.string.kb_modifier), stringResource(modifier.nameResource()), KeyBarModifier.entries,
                        { stringResource(it.nameResource()) }, { modifier = it },
                    )
                }
                if (kind == PaletteKind.Named || kind == PaletteKind.Character) {
                    Row(Modifier.fillMaxWidth()) {
                        EditorChip(
                            stringResource(R.string.kb_ctrl), ctrl && ctrlAvailable, { ctrl = !ctrl }, Modifier.weight(1f),
                            enabled = ctrlAvailable, exclusive = false,
                        )
                        EditorChip(stringResource(R.string.kb_alt), alt, { alt = !alt }, Modifier.weight(1f), exclusive = false)
                        if (kind == PaletteKind.Named) {
                            EditorChip(stringResource(R.string.kb_shift), shift, { shift = !shift }, Modifier.weight(1f), exclusive = false)
                        }
                    }
                }
                KField(label, stringResource(R.string.kb_label), placeholder = actionName(action, compact = true),
                    inputTransformation = InputTransformation.maxLength(KeyBarConfig.MAX_LABEL_LENGTH))
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                KButton(stringResource(R.string.kb_cancel), onCancel, Modifier.heightIn(min = 48.dp), Tone.Quiet)
                KButton(stringResource(R.string.kb_add), { onAdd(key) }, Modifier.heightIn(min = 48.dp), Tone.Primary, enabled = key.isValid())
            }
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
            style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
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
private fun KeyBarStylePicker(app: KeepApp) {
    val settings by app.store.settings.collectAsState()
    val selected = KeyBarStyle.of(settings.keyBarStyle)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(stringResource(R.string.kb_layout), color = K.muted, style = MaterialTheme.typography.labelMedium)
        Column(Modifier.fillMaxWidth().selectableGroup()) {
            for (style in KeyBarStyle.entries) {
                val (title, desc) = when (style) {
                    KeyBarStyle.Current -> R.string.kb_layout_current to R.string.kb_layout_current_desc
                    KeyBarStyle.Grid -> R.string.kb_layout_grid to R.string.kb_layout_grid_desc
                    KeyBarStyle.Ring -> R.string.kb_layout_ring to R.string.kb_layout_ring_desc
                    KeyBarStyle.Pills -> R.string.kb_layout_pills to R.string.kb_layout_pills_desc
                    KeyBarStyle.Rail -> R.string.kb_layout_rail to R.string.kb_layout_rail_desc
                }
                val on = style == selected
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp)
                        .selectable(on, role = Role.RadioButton) { app.store.updateSettings { it.copy(keyBarStyle = style.id) } }
                        .background(if (on) K.selected else Color.Transparent)
                        .padding(horizontal = 8.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    RadioButton(selected = on, onClick = null)
                    Column(Modifier.weight(1f)) {
                        Text(stringResource(title), color = if (on) K.accentText else K.fg, style = MaterialTheme.typography.bodyLarge)
                        Text(stringResource(desc), color = K.muted, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }
    }
    Divider()
}
