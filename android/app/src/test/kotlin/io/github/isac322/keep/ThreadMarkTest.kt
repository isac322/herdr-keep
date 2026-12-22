package io.github.isac322.keep

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.sidebar.ThreadMark
import io.github.isac322.keep.ui.sidebar.ThreadStateMark
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ThreadMarkTest {
    @get:Rule val rule = createComposeRule()
    private val wasLight = K.isLight

    @After
    fun restore() = K.applyAppearance(if (wasLight) "light" else "dark", !wasLight)

    // Guards: I10
    @Test fun marksDifferInTheLightTheme() = marksDiffer("light")
    // Guards: I10
    @Test fun marksDifferInTheDarkTheme() = marksDiffer("dark")

    /** Idle and dormant threads have no mark. */
    private fun marksDiffer(theme: String) {
        K.applyAppearance(theme, theme == "dark")
        val marks = ThreadMark.entries - ThreadMark.Dormant
        rule.setContent {
            Row {
                for (mark in marks) Box(Modifier.size(16.dp).background(K.chrome).testTag(mark.name)) { ThreadStateMark(mark) }
            }
        }
        val alike = marks.groupBy { mark ->
            val image = rule.onNodeWithTag(mark.name).captureToImage().asAndroidBitmap()
            IntArray(image.width * image.height).also { image.getPixels(it, 0, image.width, 0, 0, image.width, image.height) }.toList()
        }.values.filter { it.size > 1 }
        assertEquals(emptyList<List<ThreadMark>>(), alike)
    }
}
