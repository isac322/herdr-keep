package io.github.isac322.keep.ui.sidebar

import android.content.Context
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.GppMaybe
import androidx.compose.material.icons.automirrored.filled.Help
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.*
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import io.github.isac322.keep.R
import io.github.isac322.keep.data.*
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.MachineTag
import io.github.isac322.keep.ui.Mono
import io.github.isac322.keep.ui.keepClickable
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
    val resources = androidx.compose.ui.platform.LocalResources.current
    val noProject = stringResource(R.string.sb_no_project)
    val project = stringResource(R.string.sb_project)
    val shell = stringResource(R.string.sb_shell)
    val untitled = stringResource(R.string.sb_untitled)
    val newShell = stringResource(R.string.sb_new_shell)
    return remember(resources, noProject, project, shell, untitled, newShell) {
        SidebarWording(noProject, project, shell, untitled, newShell) { resources.getString(R.string.sb_new_agent_session, it) }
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
    overflow: TextOverflow = TextOverflow.Ellipsis,
) {
    Text(value, modifier, color = color, fontSize = size, lineHeight = size * 1.25f, fontWeight = weight,
        fontFamily = if (mono) Mono else null, maxLines = maxLines, overflow = overflow)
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
    activeCores: Set<String>,
    modifier: Modifier = Modifier,
    size: Dp = 17.dp,
    scratch: Boolean = project?.isScratch == true,
) {
    val key = project?.favicon?.takeIf { settings.showRepoFavicons && !scratch }
    val available = key != null && key.coreId in activeCores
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
            when {
                scratch -> Icon(Icons.Default.Terminal, null, tint = K.muted, modifier = Modifier.size(size * 0.8f))
                name.isBlank() -> Icon(Icons.Default.Folder, null, tint = color, modifier = Modifier.size(size))
                else -> Box(Modifier.size(size).background(color.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) {
                    val initial = name.substring(0, name.offsetByCodePoints(0, 1)).uppercase()
                    SidebarText(initial, K.fg, (size.value * 0.48f).coerceAtLeast(10f).sp, weight = FontWeight.SemiBold)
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

@Composable
internal fun rememberWorkingAngle(working: Boolean): State<Float>? {
    if (!working || LocalKeepMotion.current.reduced) return null
    val transition = rememberInfiniteTransition(label = "Working arc")
    return transition.animateFloat(0f, 360f, infiniteRepeatable(tween(2400, easing = LinearEasing)), label = "Working rotation")
}

@Composable
internal fun WorkingArc(angle: State<Float>?, modifier: Modifier, sweep: Float) {
    Canvas(modifier) {
        val stroke = 1.5.dp.toPx()
        drawArc(K.working, (angle?.value ?: 0f) - 90f, sweep, false,
            topLeft = Offset(stroke / 2f, stroke / 2f),
            size = Size(size.width - stroke, size.height - stroke), style = Stroke(stroke))
    }
}

@Composable
internal fun SidebarThreadRow(
    row: SidebarRow,
    active: Boolean,
    assets: SidebarAssets,
    settings: Settings,
    hub: Hub,
    activeCores: Set<String>,
    onOpen: () -> Unit,
    onActions: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    presentation: SidebarPresentation? = null,
    angle: State<Float>? = null,
    machineTag: MachineTag? = null,
    workingLabel: String? = null,
    foldedNumber: Int? = null,
    titleMaxLines: Int = 1,
) {
    val session = row.session
    val mark = threadMark(session)
    val working = !session.unloaded && (mark == ThreadMark.Working || session.shelf == Shelf.Pinned && session.working)
    val status = mark.attentionWord() ?: when {
        mark == ThreadMark.Working -> workingLabel ?: stringResource(R.string.j_working)
        mark == ThreadMark.Done -> stringResource(R.string.sb_status_done)
        else -> null
    }
    var preview by remember { mutableStateOf(false) }
    var focused by remember { mutableStateOf(false) }
    val motion = LocalKeepMotion.current
    val collapsed = presentation?.let { !it.moving && it.fraction == 0f } == true
    val previewAlpha by animateFloatAsState(if (collapsed && preview) 1f else 0f, motion.timing(150), label = "Thread name")
    val overflow = if (presentation?.moving == true) TextOverflow.Clip else TextOverflow.Ellipsis
    val surface = if (active) K.selected else K.chrome
    val rowShape = RoundedCornerShape(6.dp)
    val foldedLabel = if (collapsed && foldedNumber != null) stringResource(R.string.sb_folded_thread_number, foldedNumber) else null
    val meta = remember(row.projectName, session.branch, machineTag) {
        buildString {
            if (machineTag != null) {
                append(machineTag.label)
                append(" · ")
            }
            append(row.projectName)
            session.branch?.takeIf { it.isNotBlank() }?.let { append(" · "); append(it) }
        }
    }
    Row(
        modifier.fillMaxWidth().heightIn(min = 56.dp)
            .background(if (active) surface else Color.Transparent, rowShape)
            .then(if (focused && !collapsed) Modifier.border(2.dp, K.ring, rowShape) else Modifier)
            .onFocusChanged { focused = it.isFocused }
            .keepClickable(
                enabled = enabled, longLabel = stringResource(R.string.ss_thread_actions), onLong = onActions,
                holdMillis = ListHoldMs, previewMillis = RailPopoverMs.takeIf { collapsed }, onPreview = { preview = it },
                onClick = onOpen,
            )
            .semantics {
                selected = active
                contentDescription = listOfNotNull(row.title, status, meta, foldedLabel).joinToString(" · ")
                if (!enabled) hideFromAccessibility()
            },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.width(RailWidthDp.dp).heightIn(min = 56.dp), contentAlignment = Alignment.Center) {
            Box(Modifier.size(44.dp).then(
                when {
                    focused && collapsed -> Modifier.border(2.dp, K.ring, rowShape)
                    active -> Modifier.border(1.dp, K.accentText, rowShape)
                    else -> Modifier
                }
            ), contentAlignment = Alignment.Center) {
                val opacity = when {
                    mark == ThreadMark.Dormant -> 0.42f
                    working -> 0.60f
                    mark == ThreadMark.Idle && !active -> 0.80f
                    else -> 1f
                }
                ProjectMark(row.project, row.projectName, settings, hub, activeCores, Modifier.graphicsLayer { alpha = opacity },
                    size = 32.dp, scratch = session.isScratch || row.project?.isScratch == true)
                if (working) WorkingArc(angle, Modifier.size(38.dp), sweep = 105f)
                Box(Modifier.align(Alignment.BottomStart).size(14.dp).background(surface, CircleShape), contentAlignment = Alignment.Center) {
                    ThreadAgentMark(row, assets, size = 11.dp)
                }
                if (mark != ThreadMark.Idle && mark != ThreadMark.Dormant && mark != ThreadMark.Working) {
                    Box(Modifier.align(Alignment.TopEnd).size(14.dp).background(surface, CircleShape), contentAlignment = Alignment.Center) {
                        ThreadStateMark(mark)
                    }
                }
                if (foldedNumber != null && presentation != null) {
                    Text(foldedNumber.toString(), Modifier.align(Alignment.BottomEnd)
                        .graphicsLayer { alpha = 1f - smoothstep(0.30f, 0.80f, presentation.fraction) }
                        .background(K.raised, RoundedCornerShape(3.dp))
                        .border(1.dp, if (active) K.accentText else K.border, RoundedCornerShape(3.dp))
                        .padding(horizontal = 3.dp, vertical = 1.dp)
                        .clearAndSetSemantics {},
                        color = K.fg, fontSize = 10.sp, lineHeight = 11.sp, fontWeight = FontWeight.Bold,
                        maxLines = 1, softWrap = false)
                }
                if (active) {
                    Box(Modifier.align(Alignment.TopStart).size(15.dp).background(K.accentText, CircleShape),
                        contentAlignment = Alignment.Center) {
                        Icon(Icons.Default.Check, null, tint = K.selected, modifier = Modifier.size(11.dp))
                    }
                }
            }
            if (machineTag != null && presentation != null) {
                Box(Modifier.align(Alignment.BottomCenter).padding(bottom = 1.dp).size(4.dp)
                    .graphicsLayer { alpha = 1f - smoothstep(0.30f, 0.80f, presentation.fraction) }
                    .background(machineTag.color, CircleShape))
            }
            if (previewAlpha > 0f) Popup(ThreadNamePosition, properties = PopupProperties(focusable = false, dismissOnClickOutside = false)) {
                val shape = RoundedCornerShape(6.dp)
                Column(Modifier.graphicsLayer { alpha = previewAlpha }.widthIn(max = 220.dp)
                    .background(K.popover, shape).border(1.dp, K.border, shape).padding(horizontal = 8.dp, vertical = 6.dp)) {
                    SidebarText(row.title, size = 14.sp, maxLines = 2)
                    SidebarText(meta, K.muted, 12.sp, maxLines = 2)
                    if (status != null) SidebarText(status, mark.wordColor(), 12.sp)
                }
            }
        }
        Column(Modifier.weight(1f).padding(end = 12.dp, top = 4.dp, bottom = 4.dp).clearAndSetSemantics {}) {
            Row(Modifier.fillMaxWidth().graphicsLayer { alpha = smoothstep(0.50f, 0.85f, presentation?.fraction ?: 1f) },
                verticalAlignment = Alignment.CenterVertically) {
                if (status != null) SidebarText(status, mark.wordColor(), 11.sp, Modifier.padding(end = 6.dp), overflow = overflow)
                if (machineTag != null) Box(Modifier.padding(end = 4.dp).size(5.dp).background(machineTag.color, CircleShape))
                Text(meta, Modifier.weight(1f), color = if (active) K.fg else K.muted, fontSize = 11.sp, lineHeight = 13.75.sp,
                    maxLines = 1, softWrap = false, overflow = overflow)
            }
            Row(Modifier.fillMaxWidth().graphicsLayer { alpha = smoothstep(0.22f, 0.55f, presentation?.fraction ?: 1f) },
                horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                if (session.shelf == Shelf.Pinned) Icon(Icons.Default.PushPin, null, tint = K.muted, modifier = Modifier.size(12.dp))
                SidebarText(row.title, size = 14.sp,
                    weight = if (active || session.unread) FontWeight.SemiBold else FontWeight.Normal,
                    maxLines = titleMaxLines, overflow = overflow)
            }
        }
    }
}

private object ThreadNamePosition : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection,
        popupContentSize: IntSize): IntOffset = IntOffset(
        anchorBounds.right.coerceIn(0, (windowSize.width - popupContentSize.width).coerceAtLeast(0)),
        (anchorBounds.top + (anchorBounds.height - popupContentSize.height) / 2)
            .coerceIn(0, (windowSize.height - popupContentSize.height).coerceAtLeast(0)),
    )
}

@Composable
internal fun ThreadMark.attentionWord(): String? = when (this) {
    ThreadMark.Approval -> stringResource(R.string.j_approval)
    ThreadMark.Input -> stringResource(R.string.j_input)
    ThreadMark.Plan -> stringResource(R.string.j_plan)
    ThreadMark.Failed -> stringResource(R.string.j_failed)
    ThreadMark.Woke -> stringResource(R.string.j_woke)
    else -> null
}

internal fun ThreadMark.wordColor(): Color = when (this) {
    ThreadMark.Approval, ThreadMark.Woke -> K.attentionWord
    ThreadMark.Input -> if (K.isLight) Color(0xff4446a8) else Color(0xffaeb3ff)
    ThreadMark.Failed -> K.error
    ThreadMark.Plan -> K.violet
    ThreadMark.Working -> K.working
    ThreadMark.Done -> K.done
    else -> K.muted
}

@Composable
internal fun ThreadStateMark(mark: ThreadMark) {
    val color = mark.wordColor()
    val icon = when (mark) {
        ThreadMark.Approval -> Icons.Default.GppMaybe
        ThreadMark.Input -> Icons.AutoMirrored.Filled.Help
        ThreadMark.Woke -> Icons.Default.Notifications
        else -> null
    }
    if (icon != null) Icon(icon, null, tint = color, modifier = Modifier.size(12.dp))
    else when (mark) {
        ThreadMark.Idle, ThreadMark.Dormant -> Unit
        ThreadMark.Done -> Box(Modifier.size(6.dp).background(color, CircleShape))
        ThreadMark.Working -> Canvas(Modifier.size(10.dp)) {
            drawArc(color, -90f, 240f, false, style = Stroke(1.4.dp.toPx()))
        }
        ThreadMark.Failed, ThreadMark.Plan -> Canvas(Modifier.size(12.dp)) {
            val w = size.width
            val h = size.height
            val path = Path().apply {
                moveTo(w / 2f, 0f)
                if (mark == ThreadMark.Failed) {
                    lineTo(w, h)
                    lineTo(0f, h)
                } else {
                    lineTo(w, h / 2f)
                    lineTo(w / 2f, h)
                    lineTo(0f, h / 2f)
                }
                close()
            }
            drawPath(path, color)
            if (mark == ThreadMark.Failed) {
                drawLine(K.chrome, Offset(w * .36f, h * .49f), Offset(w * .64f, h * .80f), 1.2.dp.toPx())
                drawLine(K.chrome, Offset(w * .64f, h * .49f), Offset(w * .36f, h * .80f), 1.2.dp.toPx())
            }
        }
        else -> Unit
    }
}
