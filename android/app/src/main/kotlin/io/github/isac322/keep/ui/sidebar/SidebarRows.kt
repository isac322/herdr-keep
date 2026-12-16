package io.github.isac322.keep.ui.sidebar

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import io.github.isac322.keep.R
import io.github.isac322.keep.data.*
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.Mono
import kotlinx.coroutines.CancellationException

internal data class SidebarAssets(val agents: SidebarAgents, private val files: Set<String>) {
    fun icon(key: String?): String? = key?.let { name ->
        when {
            name in files -> name
            "$name.svg" in files -> "$name.svg"
            "$name.png" in files -> "$name.png"
            else -> null
        }
    }
}

private fun loadAssets(context: Context): SidebarAssets {
    val files = context.assets.list("").orEmpty().toHashSet()
    val registry = context.assets.open("agents.json").bufferedReader().use { json.parseToJsonElement(it.readText()) }
    val entries = buildMap {
        for (entry in registry["agents"].arr().orEmpty()) {
            val id = entry["id"].str() ?: continue
            val name = entry["name"].str() ?: continue
            val title = entry["title"]
            put(id, SidebarAgent(
                name, entry["icon"].str(),
                transcriptFirst = title["priority"].str() == "transcript-over-osc",
                prefixes = title["prefixes"].arr().orEmpty().mapNotNull { it.str() },
                genericTokens = title["genericTokens"].arr().orEmpty().mapNotNull { it.str() },
                marks = title["marks"].arr().orEmpty().mapNotNull { it.str() },
                spinnerClasses = title["spinnerClasses"].arr().orEmpty().mapNotNull { it.str() },
                configurableSpinner = title["configurableSpinner"].bool() == true,
            ))
        }
    }
    return SidebarAssets(SidebarAgents(entries), files)
}

@Composable
internal fun rememberSidebarAssets(): SidebarAssets {
    val context = LocalContext.current.applicationContext
    return remember(context) { loadAssets(context) }
}

@Composable
internal fun rememberSidebarWording(): SidebarWording {
    val context = LocalContext.current
    val noProject = stringResource(R.string.sb_no_project)
    val project = stringResource(R.string.sb_project)
    val shell = stringResource(R.string.sb_shell)
    val untitled = stringResource(R.string.sb_untitled)
    val newShell = stringResource(R.string.sb_new_shell)
    return remember(context, noProject, project, shell, untitled, newShell) {
        SidebarWording(noProject, project, shell, untitled, newShell) { context.getString(R.string.sb_new_agent_session, it) }
    }
}

@Composable
internal fun SidebarText(
    value: String,
    color: Color = K.fg,
    size: TextUnit = 13.sp,
    modifier: Modifier = Modifier,
    weight: FontWeight = FontWeight.Normal,
    mono: Boolean = false,
    maxLines: Int = 1,
) {
    Text(value, modifier, color = color, fontSize = size, lineHeight = size * 1.25f, fontWeight = weight,
        fontFamily = if (mono) Mono else null, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun AssetIcon(path: String, size: Dp, title: String?, tint: Color? = null, modifier: Modifier = Modifier) {
    AsyncImage(
        model = remember(path) { "file:///android_asset/$path" }, contentDescription = title, modifier = modifier.size(size),
        colorFilter = tint?.let { ColorFilter.tint(it) },
    )
}

private fun projectColor(project: UnifiedProject?, name: String): Color = project?.color?.let { Color(it) }
    ?: when (Math.floorMod((project?.key ?: name).hashCode(), 6)) {
        0 -> K.accentText
        1 -> K.working
        2 -> K.done
        3 -> K.blocked
        4 -> K.violet
        else -> K.error
    }

@Composable
internal fun ProjectMark(
    project: UnifiedProject?,
    name: String,
    settings: Settings,
    hub: Hub,
    assets: SidebarAssets,
    modifier: Modifier = Modifier,
    size: Dp = 17.dp,
) {
    val key = project?.favicon?.takeIf { settings.showRepoFavicons }
    val available = key != null && hub.state.value.cores.any { it.coreId == key.coreId && it.available }
    val favicon by produceState<Pair<ProjectFavicon, ByteArray>?>(null, key, available) {
        value = if (key == null) null else try {
            hub.favicon(key, fetch = available)?.let { key to it }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null // The source core can be offline; the sigil remains usable.
        }
    }
    val bytes = favicon?.takeIf { it.first == key }?.second
    val context = LocalContext.current
    val request = remember(context, key, bytes) { bytes?.let {
        ImageRequest.Builder(context).data(it).memoryCacheKey("favicon:${key?.coreId}:${key?.path}").build()
    } }
    var loaded by remember(request) { mutableStateOf(false) }
    Box(modifier.size(size), contentAlignment = Alignment.Center) {
        if (!loaded) {
            val color = projectColor(project, name)
            val icon = assets.icon(project?.icon)
            when {
                project?.isScratch == true -> Icon(Icons.Default.Terminal, null, tint = K.dim, modifier = Modifier.size(size))
                icon != null -> AssetIcon(icon, size, null, color)
                name.isBlank() -> Icon(Icons.Default.Folder, null, tint = color, modifier = Modifier.size(size))
                else -> Box(Modifier.size(size).background(color.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) {
                    val initial = name.substring(0, name.offsetByCodePoints(0, 1)).uppercase()
                    SidebarText(initial, K.fg, 10.sp, weight = FontWeight.SemiBold)
                }
            }
        }
        if (request != null) AsyncImage(request, null, Modifier.size(size), onSuccess = { loaded = true }, onError = { loaded = false })
    }
}

@Composable
internal fun ThreadAgentMark(row: SidebarRow, assets: SidebarAssets, modifier: Modifier = Modifier, size: Dp = 16.dp) {
    val icon = assets.icon(assets.agents.get(row.session.agent)?.icon)
    if (icon == null) Icon(Icons.Default.Terminal, null, tint = K.muted, modifier = modifier.size(size))
    else AssetIcon(icon, size, null, K.muted, modifier)
}
