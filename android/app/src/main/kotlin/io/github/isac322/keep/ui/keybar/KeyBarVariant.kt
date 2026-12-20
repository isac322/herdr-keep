package io.github.isac322.keep.ui.keybar

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import io.github.isac322.keep.R
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.term.TerminalController

/** Key bar layouts under side-by-side trial. `id` is the persisted `Settings.keyBarStyle` value. */
internal enum class KeyBarStyle(val id: String, @StringRes val title: Int, @StringRes val usage: Int) {
    Current("current", R.string.kb_layout_current, R.string.kb_layout_current_desc),
    Grid("grid", R.string.kb_layout_grid, R.string.kb_layout_grid_desc),
    Ring("ring", R.string.kb_layout_ring, R.string.kb_layout_ring_desc),
    Pills("pills", R.string.kb_layout_pills, R.string.kb_layout_pills_desc),
    Rail("rail", R.string.kb_layout_rail, R.string.kb_layout_rail_desc);

    companion object {
        fun of(id: String?): KeyBarStyle = entries.firstOrNull { it.id == id } ?: Current
    }
}

/** Everything a key bar layout may read. Built once per session screen recomposition. */
@Immutable
internal class KeyBarContext(
    val c: TerminalController,
    val settings: Settings,
    /** Window is at least 600 dp wide (unfolded). */
    val wide: Boolean,
    /** The soft keyboard is up. */
    val ime: Boolean,
    /** The screen has room for a key row above the input (false on a very short cover window). */
    val barFits: Boolean,
    /** The input field or the terminal holds focus. */
    val focused: Boolean,
    /** The thread waits for an approval or an answer from the user. */
    val approval: Boolean,
    val onAttachImage: () -> Unit,
    val onEdit: () -> Unit,
    val toast: (String) -> Unit,
    /** State a layout shares between its slots, kept for the life of the terminal controller. */
    val shared: KeyBarShared,
    /** Moves focus back to the ordinary input field (keeps the IME up). */
    val onRequestInputFocus: () -> Unit,
)

/** One instance per terminal controller. Each layout stores its own state under its own key. */
internal class KeyBarShared {
    private val values = HashMap<Any, Any>()

    @Suppress("UNCHECKED_CAST")
    fun <T : Any> get(key: Any, init: () -> T): T = values.getOrPut(key, init) as T
}

/**
 * A key bar layout fills up to four slots around the terminal. Unused slots draw nothing.
 * None of the slots may change the terminal height while the user types: [aboveInput] is
 * covered by the IME inset the terminal already ignores, and [terminalTrailing] has a fixed width.
 */
internal interface KeyBarLayoutSpec {
    /** Row between the terminal and the input field. */
    @Composable fun AboveInput(ctx: KeyBarContext) {}

    /** Inside the input row, before the attach button. */
    @Composable fun InputLeading(ctx: KeyBarContext) {}

    /** Drawn over the terminal, filling its box. Must pass through touches it does not claim. */
    @Composable fun BoxScope.TerminalOverlay(ctx: KeyBarContext) {}

    /** Fixed-width column to the right of the terminal. */
    @Composable fun TerminalTrailing(ctx: KeyBarContext) {}
}

internal fun KeyBarStyle.spec(): KeyBarLayoutSpec = when (this) {
    KeyBarStyle.Current -> CurrentKeyBar
    KeyBarStyle.Grid -> GridKeyBar
    KeyBarStyle.Ring -> RingKeyBar
    KeyBarStyle.Pills -> PillsKeyBar
    KeyBarStyle.Rail -> RailKeyBar
}

@Composable
internal fun KeyBarStyle.Preview(draft: KeyBarConfig, modifier: Modifier = Modifier) {
    val wide = LocalConfiguration.current.screenWidthDp >= 600
    when (this) {
        KeyBarStyle.Current -> KeyBarStrip(draft, modifier)
        KeyBarStyle.Grid -> GridKeyBarPreview(wide, modifier)
        KeyBarStyle.Ring -> KeyBarRingPreview(wide, modifier)
        KeyBarStyle.Pills -> PillsKeyBarPreview(wide, modifier)
        KeyBarStyle.Rail -> RailKeyBarPreview(wide, modifier)
    }
}

private object CurrentKeyBar : KeyBarLayoutSpec {
    @Composable
    override fun AboveInput(ctx: KeyBarContext) {
        if (ctx.ime && ctx.barFits && ctx.focused) KeyBar(ctx.c, ctx.settings, ctx.onAttachImage, ctx.onEdit, ctx.toast)
    }
}
