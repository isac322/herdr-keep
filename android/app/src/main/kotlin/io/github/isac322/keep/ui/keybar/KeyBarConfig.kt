package io.github.isac322.keep.ui.keybar

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

@Serializable
internal enum class KeyBarSize(val pitchDp: Int) {
    XS(36), S(44), M(52), L(64),
}

@Serializable
internal enum class KeyBarNamedKey {
    Enter, Tab, Backspace, Escape, Up, Down, Left, Right, Home, End, PageUp, PageDown, Delete, Insert,
}

@Serializable
internal enum class KeyBarModifier { Ctrl, Alt }

@Serializable
internal enum class KeyBarAppAction { Paste, AttachImage, Keyboard }

@Serializable
internal sealed interface KeyBarAction {
    @Serializable
    @SerialName("named")
    data class Named(
        val key: KeyBarNamedKey,
        val ctrl: Boolean = false,
        val alt: Boolean = false,
        val shift: Boolean = false,
    ) : KeyBarAction

    @Serializable
    @SerialName("char")
    data class Char(val value: String, val ctrl: Boolean = false, val alt: Boolean = false) : KeyBarAction

    @Serializable
    @SerialName("text")
    data class Text(val value: String, val enter: Boolean = false) : KeyBarAction

    @Serializable
    @SerialName("latch")
    data class Latch(val modifier: KeyBarModifier) : KeyBarAction

    @Serializable
    @SerialName("app")
    data class App(val operation: KeyBarAppAction) : KeyBarAction
}

@Serializable
internal data class KeyBarKey(
    val id: String,
    val action: KeyBarAction,
    // A null label follows the action name in the current locale.
    val label: String? = null,
    val size: KeyBarSize = KeyBarSize.S,
)

internal enum class KeyBarPreset { Deck, Agent, Shell }

@Serializable
internal data class KeyBarConfig(val version: Int, val rows: Int, val keys: List<KeyBarKey>) {
    fun encode(): JsonElement = codec.encodeToJsonElement(serializer(), this)

    companion object {
        const val VERSION = 1
        const val MAX_KEYS = 40
        const val MAX_LABEL_LENGTH = 24
        const val MAX_TEXT_LENGTH = 2048

        private val codec = Json { ignoreUnknownKeys = true }

        /** A bad key is local damage; a bad envelope can never affect the rest of Settings. */
        fun decode(value: JsonElement?, fallback: KeyBarConfig = default): KeyBarConfig {
            val obj = value as? JsonObject ?: return fallback
            val version = obj.integer("version") ?: return fallback
            val rows = obj.integer("rows") ?: return fallback
            val items = obj["keys"] as? JsonArray ?: return fallback
            if (version != VERSION || rows !in 1..2 || items.size > MAX_KEYS) return fallback

            val ids = HashSet<String>(items.size)
            val keys = buildList(items.size) {
                for (item in items) {
                    val key = try {
                        codec.decodeFromJsonElement(KeyBarKey.serializer(), item)
                    } catch (_: IllegalArgumentException) {
                        continue
                    }
                    if (key.isValid() && ids.add(key.id)) add(key)
                }
            }
            if (keys.isEmpty() && items.isNotEmpty()) return fallback
            return KeyBarConfig(version, rows, keys)
        }

        val default: KeyBarConfig get() = preset(KeyBarPreset.Agent)

        fun preset(preset: KeyBarPreset): KeyBarConfig = when (preset) {
            KeyBarPreset.Deck -> deckPreset
            KeyBarPreset.Agent -> agentPreset
            KeyBarPreset.Shell -> shellPreset
        }

        private fun named(id: String, key: KeyBarNamedKey, size: KeyBarSize = KeyBarSize.S, shift: Boolean = false) =
            KeyBarKey(id, KeyBarAction.Named(key, shift = shift), size = size)

        private fun ctrlChar(value: String) = KeyBarKey("ctrl-$value", KeyBarAction.Char(value, ctrl = true))

        private val ctrl = KeyBarKey("ctrl", KeyBarAction.Latch(KeyBarModifier.Ctrl))
        private val alt = KeyBarKey("alt", KeyBarAction.Latch(KeyBarModifier.Alt))
        private val escape = named("escape", KeyBarNamedKey.Escape)
        private val tab = named("tab", KeyBarNamedKey.Tab)
        private val up = named("up", KeyBarNamedKey.Up)
        private val down = named("down", KeyBarNamedKey.Down)
        private val left = named("left", KeyBarNamedKey.Left, KeyBarSize.XS)
        private val right = named("right", KeyBarNamedKey.Right, KeyBarSize.XS)
        private val home = named("home", KeyBarNamedKey.Home, KeyBarSize.M)
        private val end = named("end", KeyBarNamedKey.End)
        private val paste = KeyBarKey("paste", KeyBarAction.App(KeyBarAppAction.Paste), size = KeyBarSize.M)
        private val shiftTab = named("shift-tab", KeyBarNamedKey.Tab, KeyBarSize.M, shift = true)
        private val slash = KeyBarKey("slash", KeyBarAction.Char("/"))
        private val pageUp = named("page-up", KeyBarNamedKey.PageUp, KeyBarSize.M)
        private val pageDown = named("page-down", KeyBarNamedKey.PageDown, KeyBarSize.M)

        // Without Ctrl, Alt, up and down: the Deck layout always shows those itself.
        private val deckPreset = KeyBarConfig(VERSION, 1, listOf(
            escape, shiftTab, ctrlChar("c"), slash, tab,
            left.copy(size = KeyBarSize.S), right.copy(size = KeyBarSize.S),
            paste, home, end, pageUp, pageDown, ctrlChar("d"), ctrlChar("r"), ctrlChar("l"), ctrlChar("z"),
        ))

        // Priority order: the bar shows the longest prefix that fits, so keys an agent TUI
        // needs most (interrupt, mode cycle, menu navigation, confirm, stop) come first.
        private val agentPreset = KeyBarConfig(VERSION, 1, listOf(
            escape,
            shiftTab,
            up, down, named("enter", KeyBarNamedKey.Enter), ctrlChar("c"), tab, ctrl, left, right,
            alt, slash, home, end, pageUp, pageDown,
            paste, KeyBarKey("attach-image", KeyBarAction.App(KeyBarAppAction.AttachImage), size = KeyBarSize.M),
            ctrlChar("l"), ctrlChar("r"), ctrlChar("d"), ctrlChar("z"),
        ))

        private val shellPreset = KeyBarConfig(VERSION, 1, listOf(
            ctrl, escape, tab, up, down, left, right, alt, paste, home, end,
        ))

        private fun JsonObject.integer(name: String): Int? =
            (this[name] as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull
    }
}

internal fun KeyBarKey.isValid(): Boolean =
    id.length in 1..64 && id.isNotBlank() && id.isPrintableLine() &&
        (label == null || label.length in 1..KeyBarConfig.MAX_LABEL_LENGTH && label.isNotBlank() && label.isPrintableLine()) &&
        when (val a = action) {
            is KeyBarAction.Char -> isKeyBarCharacter(a.value) && (!a.ctrl || supportsKeyBarCtrl(a.value))
            is KeyBarAction.Text -> a.value.length in 1..KeyBarConfig.MAX_TEXT_LENGTH && a.value.isPrintableLine()
            else -> true
        }

internal fun isKeyBarCharacter(value: String): Boolean =
    value.length in 1..2 && value.length == Character.charCount(value.codePointAt(0)) && value.isPrintableLine()

// Union of the core's legacy and Kitty Ctrl encodings. Alt supports any printable scalar.
internal fun supportsKeyBarCtrl(value: String): Boolean = value.length == 1 && value[0].let {
    it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it in " @[\\]^_-?"
}

/** Literal snippets cannot smuggle an escape or submit a line on non-bracketed terminals. */
private fun String.isPrintableLine(): Boolean {
    var i = 0
    while (i < length) {
        val cp = codePointAt(i)
        if (Character.isISOControl(cp) || cp in 0xd800..0xdfff || cp == 0x2028 || cp == 0x2029) return false
        i += Character.charCount(cp)
    }
    return true
}
