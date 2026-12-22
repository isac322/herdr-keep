package io.github.isac322.keep.ui

import android.content.Context
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import io.github.isac322.keep.R
import io.github.isac322.keep.data.arr
import io.github.isac322.keep.data.get
import io.github.isac322.keep.data.json
import io.github.isac322.keep.data.obj
import io.github.isac322.keep.data.str
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Third-party components in the APK. `asset` is under `licenses/`; null reads the generated Gradle library list. */
private enum class Notice(@StringRes val title: Int, val asset: String?) {
    Libraries(R.string.st_license_android, null),
    Crates(R.string.st_license_rust, "rust-crates.txt"),
    Rust(R.string.st_license_rust_std, "Rust-LICENSE.txt"),
    Jna(R.string.st_license_jna, "JNA-LICENSE.txt"),
    JetBrainsMono(R.string.st_license_jetbrains_mono, "JetBrainsMono-OFL.txt"),
    NerdFonts(R.string.st_license_nerd_fonts, "NerdFonts-LICENSE.txt"),
    NotoSymbols(R.string.st_license_noto_symbols, "NotoSansSymbols2-OFL.txt"),
    Lucide(R.string.st_license_lucide, "Lucide-LICENSE.txt");

    fun read(context: Context): String =
        if (asset != null) context.assets.open("licenses/$asset").bufferedReader().use { it.readText() }
        else libraryNotices(context.resources.openRawResource(R.raw.aboutlibraries).bufferedReader().use { it.readText() })
}

/**
 * Turns the AboutLibraries export into one text: each license with the libraries under it.
 * A license without text is an alternative Keep doesn't use (see `aboutLibraries` in build.gradle.kts).
 */
internal fun libraryNotices(export: String): String {
    val root = json.parseToJsonElement(export)
    val libraries = root["libraries"].arr().orEmpty()
    return root["licenses"].obj().orEmpty().entries.mapNotNull { (id, license) ->
        val users = libraries.filter { library -> library["licenses"].arr().orEmpty().any { it.str() == id } }
        val text = license["content"].str().orEmpty()
        if (users.isEmpty() || text.isBlank()) return@mapNotNull null
        buildString {
            append(license["name"].str() ?: id).append("\n\n")
            for (library in users) append("- ").append(library["uniqueId"].str()).append(' ')
                .append(library["artifactVersion"].str().orEmpty()).append('\n')
            append('\n').append(text)
        }
    }.joinToString("\n\n\n")
}

@Composable
internal fun LicenseNotices(onClose: () -> Unit) {
    var open by rememberSaveable { mutableStateOf<Notice?>(null) }
    val back = { if (open == null) onClose() else open = null }
    Dialog(back, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        val window = (LocalView.current.parent as? DialogWindowProvider)?.window
        val light = K.isLight
        SideEffect { window?.matchSystemBars(light) }
        Column(Modifier.fillMaxSize().background(K.canvas).windowInsetsPadding(WindowInsets.safeDrawing)) {
            val notice = open
            KeepPageHeader(stringResource(notice?.title ?: R.string.st_licenses), back)
            if (notice == null) LazyColumn(Modifier.fillMaxSize()) {
                items(Notice.entries) { entry ->
                    Text(stringResource(entry.title), color = K.fg, fontSize = 15.sp,
                        modifier = Modifier.fillMaxWidth().clickable(role = Role.Button) { open = entry }
                            .heightIn(min = 48.dp).wrapContentHeight().padding(horizontal = 16.dp, vertical = 8.dp))
                }
                item {
                    Text(stringResource(R.string.st_trademarks), color = K.muted, fontSize = 13.sp,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp))
                }
            } else {
                val context = LocalContext.current
                // One item per paragraph: the longest notice is too much text for a single layout.
                val paragraphs by produceState(emptyList<String>(), notice) {
                    value = withContext(Dispatchers.IO) { notice.read(context).split(Regex("\n\\s*\n")) }
                }
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp)) {
                    items(paragraphs) { Text(it, color = K.fg, fontSize = 12.sp, modifier = Modifier.padding(bottom = 10.dp)) }
                }
            }
        }
    }
}
