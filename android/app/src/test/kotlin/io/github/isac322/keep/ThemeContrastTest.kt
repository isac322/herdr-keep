package io.github.isac322.keep

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.luminance
import io.github.isac322.keep.ui.K
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeContrastTest {
    private fun readable(label: String, ink: Color, background: Color, minimum: Double = 4.5) {
        val a = ink.compositeOver(background).luminance()
        val b = background.luminance()
        val ratio = (maxOf(a, b) + 0.05) / (minOf(a, b) + 0.05)
        assertTrue("$label light=${K.isLight}: $ratio", ratio >= minimum)
    }

    // Guards: I10
    @Test
    fun feedbackAndSelectionRemainReadableInBothThemes() {
        val previous = K.isLight
        try {
            for (light in listOf(false, true)) {
                K.applyAppearance(if (light) "light" else "dark", !light)
                val scheme = K.scheme
                // A fixed color in Typography overrides the inverse surface's LocalContentColor.
                assertEquals(Color.Unspecified, K.typography.bodyMedium.color)
                assertEquals(Color.Unspecified, K.typography.labelLarge.color)
                readable("message", scheme.inverseOnSurface, scheme.inverseSurface)
                readable("undo", scheme.inversePrimary, scheme.inverseSurface)
                readable("primary action", K.accentFg, K.accent)
                readable("placeholder", K.dim, K.input)
                for (surface in listOf(K.chrome, K.raised, K.selected.compositeOver(K.chrome))) {
                    readable("focus", K.ring, surface, 3.0)
                    for (ink in listOf(K.fg, K.muted, K.dim, K.accentText, K.done, K.working, K.error, K.violet, K.blocked)) {
                        readable("row $ink", ink, surface)
                    }
                }
            }
        } finally {
            K.applyAppearance("system", !previous)
        }
    }
}
