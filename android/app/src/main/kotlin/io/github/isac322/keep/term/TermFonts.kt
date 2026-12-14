package io.github.isac322.keep.term

import android.content.res.Resources
import android.graphics.Typeface
import android.graphics.fonts.Font
import android.graphics.fonts.FontFamily
import io.github.isac322.keep.R

/**
 * JetBrains Mono with Nerd Font symbols and Noto Symbols 2 as fallbacks, then
 * the system fonts (CJK, emoji). One chain for the terminal canvas and any
 * Compose text that shows terminal output.
 */
object TermFonts {
    lateinit var regular: Typeface
        private set
    lateinit var bold: Typeface
        private set
    lateinit var italic: Typeface
        private set

    fun init(res: Resources) {
        if (::regular.isInitialized) return
        fun family(id: Int) = FontFamily.Builder(Font.Builder(res, id).build()).build()
        val nerd = family(R.font.nerd_symbols)
        // Text-style symbols (⏵ ⏺ ⏸ …) that would otherwise fall to the color emoji font.
        val symbols2 = family(R.font.noto_symbols2)
        fun chain(id: Int) = Typeface.CustomFallbackBuilder(family(id))
            .addCustomFallback(nerd)
            .addCustomFallback(symbols2)
            .setSystemFallback("monospace")
            .build()
        regular = chain(R.font.jbmono_regular)
        bold = chain(R.font.jbmono_bold)
        italic = chain(R.font.jbmono_italic)
    }
}
