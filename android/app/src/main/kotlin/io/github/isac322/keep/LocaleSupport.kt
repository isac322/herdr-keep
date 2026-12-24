package io.github.isac322.keep

import android.app.LocaleManager
import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.os.LocaleList
import io.github.isac322.keep.core.Attention

object LocaleSupport {
    fun wrap(base: Context, language: String): Context {
        if (Build.VERSION.SDK_INT >= 33) return base
        val tag = languageTag(language)
        if (tag.isEmpty()) return base
        val override = Configuration().apply { setLocales(LocaleList.forLanguageTags(tag)) }
        return base.createConfigurationContext(override)
    }

    fun apply(context: Context, language: String) {
        if (Build.VERSION.SDK_INT >= 33) {
            val manager = context.getSystemService(LocaleManager::class.java)
            val requested = LocaleList.forLanguageTags(languageTag(language))
            if (manager.applicationLocales != requested) manager.applicationLocales = requested
        }
    }

    internal fun selected(context: Context, savedLanguage: String): String =
        if (Build.VERSION.SDK_INT >= 33) {
            context.getSystemService(LocaleManager::class.java).applicationLocales[0]?.language
                ?.takeIf { it == "en" || it == "ko" } ?: "system"
        } else {
            languageTag(savedLanguage).ifEmpty { "system" }
        }

    internal fun migrate(context: Context, savedLanguage: String) {
        if (Build.VERSION.SDK_INT < 33) return
        val prefs = context.getSharedPreferences("locale", Context.MODE_PRIVATE)
        if (prefs.getBoolean("framework_managed", false)) return
        // Carry over a choice from Android 12 once. Later, Android's App Languages setting wins.
        val manager = context.getSystemService(LocaleManager::class.java)
        if (manager.applicationLocales.isEmpty && languageTag(savedLanguage).isNotEmpty()) {
            apply(context, savedLanguage)
        }
        prefs.edit().putBoolean("framework_managed", true).apply()
    }

    private fun languageTag(language: String): String = when (language) {
        "en", "ko" -> language
        else -> ""
    }
}

internal val Attention.labelRes: Int
    get() = when (this) {
        Attention.APPROVAL -> R.string.st_status_approval
        Attention.INPUT -> R.string.st_status_input
        Attention.FAILED -> R.string.st_status_failed
        Attention.WOKE -> R.string.st_status_woke
        Attention.PLAN_READY -> R.string.st_status_plan_ready
        Attention.NONE -> R.string.st_status_idle
    }
