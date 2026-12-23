package io.github.isac322.keep.ui.keybar

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.github.isac322.keep.term.TerminalController
import kotlinx.coroutines.flow.MutableStateFlow

/** Ctrl and Alt that stay on. The controller itself only knows modifiers for one key. */
internal class KeyBarLocks(private val c: TerminalController) {
    var ctrl by mutableStateOf(false)
        private set
    var alt by mutableStateOf(false)
        private set

    operator fun get(modifier: KeyBarModifier) = when (modifier) {
        KeyBarModifier.Ctrl -> ctrl
        KeyBarModifier.Alt -> alt
    }

    fun toggle(modifier: KeyBarModifier) {
        val locked = !this[modifier]
        when (modifier) {
            KeyBarModifier.Ctrl -> ctrl = locked
            KeyBarModifier.Alt -> alt = locked
        }
        latch(modifier).value = locked
    }

    /** Drops modifiers that wait for one key. Locked ones stay. */
    fun disarm() {
        for (modifier in KeyBarModifier.entries) latch(modifier).value = this[modifier]
    }

    fun clear() {
        ctrl = false
        alt = false
        disarm()
    }

    /**
     * Sends a key with the locked modifiers and those that a finger held when it was pressed ([held]).
     * A tap on a locked modifier unlocks it.
     */
    fun dispatch(
        action: KeyBarAction,
        context: Context,
        onAttachImage: () -> Unit,
        toast: (String) -> Unit,
        held: Set<KeyBarModifier> = emptySet(),
    ) {
        val modifier = (action as? KeyBarAction.Latch)?.modifier
        if (modifier != null) {
            if (this[modifier]) toggle(modifier) else c.dispatchKeyBarAction(action, context, onAttachImage, toast)
            return
        }
        val applied = KeyBarModifier.entries.filter { this[it] || it in held }
        for (it in applied) latch(it).value = true
        c.dispatchKeyBarAction(action, context, onAttachImage, toast)
        // Re-arm locks synchronously for rapid key presses, and in KeepArmed for IME input.
        for (it in applied) latch(it).value = this[it]
    }

    /** Re-arms a locked modifier after input from outside the key bar used it. Unlocks when it leaves. */
    @Composable
    fun KeepArmed() {
        for (modifier in KeyBarModifier.entries) {
            val locked = this[modifier]
            LaunchedEffect(this, locked) {
                val latch = latch(modifier)
                if (locked) latch.collect { if (get(modifier) && !latch.value) latch.value = true }
            }
        }
        DisposableEffect(this) {
            onDispose { for (modifier in KeyBarModifier.entries) if (get(modifier)) toggle(modifier) }
        }
    }

    private fun latch(modifier: KeyBarModifier): MutableStateFlow<Boolean> = when (modifier) {
        KeyBarModifier.Ctrl -> c.ctrlLatched
        KeyBarModifier.Alt -> c.altLatched
    }
}
