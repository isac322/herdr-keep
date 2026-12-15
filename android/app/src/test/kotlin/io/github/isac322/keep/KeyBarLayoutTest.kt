package io.github.isac322.keep

import io.github.isac322.keep.ui.keybar.KeyBarConfig
import io.github.isac322.keep.ui.keybar.KeyBarLayout
import io.github.isac322.keep.ui.keybar.KeyBarSize
import org.junit.Assert.assertEquals
import org.junit.Test

class KeyBarLayoutTest {
    private val preset = KeyBarConfig.default

    @Test
    fun defaultWidthsFillTheBarWithoutSkippingKeys() {
        val visibleCounts = mapOf(320 to 6, 360 to 7, 390 to 7, 420 to 8, 499 to 10)
        for ((width, count) in visibleCounts) {
            val result = KeyBarLayout.fit(preset, width)
            val row = result.rows.single()
            assertEquals("$width dp", preset.keys.take(count), row.keys.map { it.key })
            assertEquals("$width dp", preset.keys.drop(count), result.overflow)
            assertEquals(44, row.moreWidth)
            assertEquals(width, row.keys.sumOf { it.width } + requireNotNull(row.moreWidth))
        }
    }

    @Test
    fun extraWidthScalesWithPitch() {
        val sizes = listOf(KeyBarSize.S, KeyBarSize.M, KeyBarSize.L, KeyBarSize.XS)
        val keys = sizes.mapIndexed { i, size -> preset.keys[i].copy(size = size) }
        val row = KeyBarLayout.fit(preset.copy(keys = keys), 338).rows.single()
        assertEquals(listOf(66, 78, 96, 54), row.keys.map { it.width })
    }

    @Test
    fun narrowKeyAfterUnfittableKeyRemainsInOverflow() {
        val keys = listOf(preset.keys[0], preset.keys[1].copy(size = KeyBarSize.L), preset.keys[8])
        val result = KeyBarLayout.fit(preset.copy(keys = keys), 124)
        assertEquals(listOf(keys[0]), result.rows.single().keys.map { it.key })
        assertEquals(listOf(keys[1], keys[2]), result.overflow)
    }

    @Test
    fun secondRowContinuesThePrefixWithoutAnotherMoreButton() {
        val result = KeyBarLayout.fit(preset.copy(rows = 2), 240)
        assertEquals(listOf(preset.keys.take(4), preset.keys.subList(4, 9)), result.rows.map { row -> row.keys.map { it.key } })
        assertEquals(listOf(44, null), result.rows.map { it.moreWidth })
        assertEquals(listOf(240, 240), result.rows.map { it.keys.sumOf { slot -> slot.width } + (it.moreWidth ?: 0) })
        assertEquals(preset.keys.drop(9), result.overflow)
    }

    @Test
    fun coverPaneTooNarrowForAnyKeyStillOffersMore() {
        val result = KeyBarLayout.fit(preset, 44)
        assertEquals(44, result.rows.single().moreWidth)
        assertEquals(emptyList<KeyBarLayout.Slot>(), result.rows.single().keys)
        assertEquals(preset.keys, result.overflow)
    }

    @Test
    fun fittingUsesRoundedPixelPitchesAtDensityBoundaries() {
        val result = KeyBarLayout.fit(preset, 475) { dp -> (dp * 1.5f + 0.5f).toInt() }
        val row = result.rows.single()
        assertEquals(preset.keys.take(6), row.keys.map { it.key })
        assertEquals(66, row.moreWidth)
        assertEquals(475, row.keys.sumOf { it.width } + requireNotNull(row.moreWidth))
    }
}
