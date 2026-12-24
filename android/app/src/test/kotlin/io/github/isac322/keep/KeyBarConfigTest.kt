package io.github.isac322.keep

import io.github.isac322.keep.ui.keybar.KeyBarAction
import io.github.isac322.keep.ui.keybar.KeyBarAppAction
import io.github.isac322.keep.ui.keybar.KeyBarConfig
import io.github.isac322.keep.ui.keybar.KeyBarKey
import io.github.isac322.keep.ui.keybar.KeyBarModifier
import io.github.isac322.keep.ui.keybar.KeyBarNamedKey
import io.github.isac322.keep.ui.keybar.KeyBarPreset
import io.github.isac322.keep.ui.keybar.KeyBarSize
import io.github.isac322.keep.ui.keybar.canSaveOver
import io.github.isac322.keep.ui.keybar.matchesKeyBarSearch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class KeyBarConfigTest {
    @Test
    fun malformedSettingsValueOrUnsupportedEnvelopeFallsBack() {
        assertEquals(KeyBarConfig.default, KeyBarConfig.decode(null))
        assertEquals(KeyBarConfig.default, KeyBarConfig.decode(JsonPrimitive("{invalid JSON")))
        val malformed = listOf(
            "[]",
            "{}",
            """{"version":2,"rows":1,"keys":[]}""",
            """{"version":1,"rows":3,"keys":[]}""",
            """{"version":"1","rows":1,"keys":[]}""",
            """{"version":1,"rows":1,"keys":{}}""",
            """{"version":1,"rows":1,"keys":[{"id":"old","action":{"type":"unknown"}}]}""",
        )
        for (value in malformed) assertEquals(value, KeyBarConfig.default, decode(value))
    }

    @Test
    fun dropsBadEntriesAndKeepsValidKeysInSavedOrder() {
        val config = decode("""
            {"version":1,"rows":2,"keys":[
                {"id":"first","action":{"type":"char","value":"/"}},
                {"id":"old","action":{"type":"F12"}},
                {"id":"label","label":"${"x".repeat(25)}","action":{"type":"named","key":"Enter"}},
                {"id":"escape-sequence","action":{"type":"text","value":"\u001b[A"}},
                {"id":"new-line","action":{"type":"text","value":"first\nsecond"}},
                {"id":"two-characters","action":{"type":"char","value":"ab"}},
                {"id":"ignored-ctrl","action":{"type":"char","value":"한","ctrl":true}},
                {"id":"first","action":{"type":"named","key":"Enter"}},
                {"id":"last","action":{"type":"char","value":"😀","alt":true}}
            ]}
        """.trimIndent())
        assertEquals(2, config.rows)
        assertEquals(
            listOf(KeyBarKey("first", KeyBarAction.Char("/")), KeyBarKey("last", KeyBarAction.Char("😀", alt = true))),
            config.keys,
        )
    }

    @Test
    fun rejectsOversizedConfigButPreservesAnIntentionallyEmptyBar() {
        val keys = List(KeyBarConfig.MAX_KEYS + 1) { KeyBarKey("$it", KeyBarAction.Named(KeyBarNamedKey.Tab)) }
        val big = KeyBarConfig(KeyBarConfig.VERSION, 2, keys)
        assertEquals(KeyBarConfig.default, KeyBarConfig.decode(big.encode()))
        val empty = big.copy(keys = emptyList())
        assertEquals(empty, KeyBarConfig.decode(empty.encode()))
    }

    // Guards: T4
    @Test
    fun roundTripsPresetsAndCustomActionsWithModifiersAndLabels() {
        for (preset in KeyBarPreset.entries) {
            val config = KeyBarConfig.preset(preset)
            assertEquals(config, KeyBarConfig.decode(config.encode()))
        }
        val custom = KeyBarConfig(KeyBarConfig.VERSION, 2, listOf(
            KeyBarKey("1", KeyBarAction.Named(KeyBarNamedKey.PageDown, ctrl = true, alt = true, shift = true), "Scroll", KeyBarSize.L),
            KeyBarKey("2", KeyBarAction.Char("c", ctrl = true, alt = true), size = KeyBarSize.XS),
            KeyBarKey("3", KeyBarAction.Text("git status", enter = true), "상태 확인"),
            KeyBarKey("4", KeyBarAction.Latch(KeyBarModifier.Alt)),
            KeyBarKey("5", KeyBarAction.App(KeyBarAppAction.Keyboard), size = KeyBarSize.M),
        ))
        assertEquals(custom, KeyBarConfig.decode(custom.encode()))
    }

    @Test
    fun editorSavesOnlyChangedConfigsThatRoundTripWithoutLosingKeys() {
        val saved = KeyBarConfig.default
        val keys = List(KeyBarConfig.MAX_KEYS) { KeyBarKey("$it", KeyBarAction.Named(KeyBarNamedKey.Tab)) }

        assertFalse(saved.copy().canSaveOver(saved))
        val valid = listOf(saved.copy(rows = 2), saved.copy(keys = emptyList()), saved.copy(keys = keys))
        for (draft in valid) {
            assertTrue(draft.canSaveOver(saved))
            assertEquals(draft, KeyBarConfig.decode(draft.encode()))
        }

        val invalid = listOf(
            saved.copy(version = KeyBarConfig.VERSION + 1),
            saved.copy(rows = 3),
            saved.copy(keys = keys + KeyBarKey("one-too-many", KeyBarAction.Named(KeyBarNamedKey.Enter))),
            saved.copy(keys = listOf(keys.first(), keys.first().copy(action = KeyBarAction.Named(KeyBarNamedKey.Enter)))),
            saved.copy(keys = listOf(KeyBarKey("snippet", KeyBarAction.Text("first\nsecond")))),
            saved.copy(keys = listOf(KeyBarKey("chord", KeyBarAction.Char("한", ctrl = true)))),
        )
        for (draft in invalid) assertFalse(draft.canSaveOver(saved))
    }

    @Test
    fun namedKeySearchFindsLocalizedNamesCompactLabelsAndKeyboardAliases() {
        with(KeyBarNamedKey.PageDown) {
            for (query in listOf("  pgDN ", "page-down", "page down", "페이지 아래", "페이지아래로")) {
                assertTrue(query, matchesKeyBarSearch(query, "페이지 아래로", "PgDn"))
            }
            assertFalse(matchesKeyBarSearch("Page Up", "페이지 아래로", "PgDn"))
            assertFalse(matchesKeyBarSearch("Paste", "페이지 아래로", "PgDn"))
        }
        assertTrue(KeyBarNamedKey.Enter.matchesKeyBarSearch("Return", "Enter", "Enter"))
        assertTrue(KeyBarNamedKey.Left.matchesKeyBarSearch("←", "왼쪽 화살표", "←"))
        assertFalse(KeyBarNamedKey.Right.matchesKeyBarSearch("←", "오른쪽 화살표", "→"))
    }

    private fun decode(value: String): KeyBarConfig = KeyBarConfig.decode(Json.parseToJsonElement(value))
}
