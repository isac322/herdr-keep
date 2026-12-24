package io.github.isac322.keep.ui.sidebar

import android.content.Context
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.GppMaybe
import androidx.compose.material.icons.automirrored.filled.Help
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.QuestionMark
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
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
import io.github.isac322.keep.ui.EmphasizedAccelerate
import io.github.isac322.keep.ui.K
import io.github.isac322.keep.ui.KShape
import io.github.isac322.keep.ui.LocalKeepMotion
import io.github.isac322.keep.ui.MachineTag
import io.github.isac322.keep.ui.Mono
import io.github.isac322.keep.ui.keepClickable
import kotlinx.coroutines.CancellationException
import kotlin.math.ceil
import kotlin.math.roundToInt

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
    tabular: Boolean = false,
) {
    val style = LocalTextStyle.current
    Text(value, modifier, color = color, fontSize = size, lineHeight = size * 1.25f, fontWeight = weight,
        fontFamily = if (mono) Mono else null, maxLines = maxLines, overflow = overflow,
        style = if (tabular) style.copy(fontFeatureSettings = "tnum") else style)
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

/** [number] tells threads of one project apart. It is part of the mark, as in "T3", and [numberShown] (0 to 1) fades it. */
@Composable
internal fun ProjectMark(
    project: UnifiedProject?,
    name: String,
    settings: Settings,
    hub: Hub,
    activeCores: Set<String>,
    modifier: Modifier = Modifier,
    size: Dp = 20.dp,
    shape: Shape = KShape.mark,
    scratch: Boolean = project?.isScratch == true,
    number: Int? = null,
    numberShown: () -> Float = { 1f },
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
    Box(modifier.size(size).clip(shape), contentAlignment = Alignment.Center) {
        if (!loaded) {
            val color = projectColor(project, name)
            Box(Modifier.size(size).background(if (scratch) K.raised else color.copy(alpha = 0.18f)), contentAlignment = Alignment.Center) {
                when {
                    scratch -> Icon(Icons.Default.Terminal, null, tint = K.fg, modifier = Modifier.size(size * 0.6f))
                    name.isBlank() -> Icon(Icons.Default.Folder, null, tint = color, modifier = Modifier.size(size * 0.6f))
                    else -> {
                        val initial = name.substring(0, name.offsetByCodePoints(0, 1)).uppercase()
                        // Sized with the mark, not with the font scale: it is a glyph, and the row spells the name out.
                        val glyph = with(LocalDensity.current) { (size * if (number == null) 0.48f else 0.41f).coerceAtLeast(12.dp).toSp() }
                        Row {
                            SidebarText(initial, K.fg, glyph, weight = FontWeight.SemiBold)
                            // Gives its width back as it fades, so that the letter ends up centered.
                            if (number != null) SidebarText(number.toString(), K.fg, glyph, Modifier.layout { child, constraints ->
                                val text = child.measure(constraints)
                                layout((text.width * numberShown()).roundToInt(), text.height) {
                                    text.placeWithLayer(0, 0) { alpha = numberShown() }
                                }
                            }, tabular = true)
                        }
                    }
                }
            }
        }
        if (request != null) AsyncImage(request, null, Modifier.size(size), onSuccess = { loaded = true }, onError = { loaded = false })
        // A favicon has no letter to stand next to, so the number takes a corner inside it.
        if (loaded && number != null) SidebarText(number.toString(), K.fg, with(LocalDensity.current) { 11.dp.toSp() },
            Modifier.align(Alignment.BottomEnd).graphicsLayer { alpha = numberShown() }
                .background(K.raised, KShape.mark).padding(horizontal = 4.dp),
            weight = FontWeight.Medium, tabular = true)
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

/** The working arc, running on the track of the selection ring so that a selected working thread shows both. */
@Composable
private fun WorkingRing(angle: State<Float>?, modifier: Modifier) {
    Spacer(modifier.drawWithCache {
        val stroke = MarkRingDp.dp.toPx()
        val radius = KShape.control.topStart.toPx(size, this) - stroke / 2f
        val track = Path().apply {
            addRoundRect(RoundRect(
                Rect(stroke / 2f, stroke / 2f, size.width - stroke / 2f, size.height - stroke / 2f), CornerRadius(radius),
            ))
        }
        val measure = PathMeasure().apply { setPath(track, true) }
        val length = measure.length
        val arc = Path()
        val style = Stroke(stroke)
        onDrawBehind {
            val start = length * (angle?.value ?: 0f) / 360f
            val end = start + length * 0.3f
            arc.rewind()
            measure.getSegment(start, minOf(end, length), arc)
            if (end > length) measure.getSegment(0f, end - length, arc)
            drawPath(arc, K.working, style = style)
        }
    })
}

/**
 * Draws the row's surface only as wide as the sidebar is now. The row itself always has the full width, so
 * the rail would otherwise show a surface cut off at its edge.
 */
private fun Modifier.rowSurface(presentation: SidebarPresentation?, color: State<Color>, ring: Color?): Modifier = drawWithCache {
    val inset = 4.dp.toPx()
    val gap = 1.dp.toPx()
    val rail = RailWidthDp.dp.toPx()
    val radius = CornerRadius(KShape.control.topStart.toPx(size, this))
    val stroke = 2.dp.toPx()
    val ringStyle = Stroke(stroke)
    val bounds = Path()
    onDrawWithContent {
        val width = rail + (size.width - rail) * (presentation?.fraction ?: 1f) - 2 * inset
        val area = Size(width, size.height - 2 * gap)
        val topLeft = Offset(inset, gap)
        drawRoundRect(color.value, topLeft, area, radius)
        bounds.rewind()
        bounds.addRoundRect(RoundRect(Rect(topLeft, area), radius))
        clipPath(bounds) { this@onDrawWithContent.drawContent() }
        if (ring != null) drawRoundRect(ring, topLeft + Offset(stroke / 2f, stroke / 2f),
            Size(area.width - stroke, area.height - stroke), radius, style = ringStyle)
    }
}

/** Separates a small mark from the icon below it with a gap in the color of the row. */
private fun Modifier.cutout(surface: State<Color>): Modifier = drawBehind { drawCircle(surface.value) }

internal const val ThreadRowDp = 60

/** The height of a [SidebarThreadRow] with a title of one line, which grows with the font scale. */
internal fun Density.threadRowHeight(): Int =
    maxOf(ThreadRowDp.dp.roundToPx(), ceil((15.sp.toPx() + 12.sp.toPx()) * 1.25f).toInt() + 10.dp.roundToPx())

private const val MarkRingDp = 2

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
    age: String = "",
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
    // Opaque, so that the cutouts around the small marks match it.
    val surface = animateColorAsState(when {
        active -> K.selected
        mark.needsYou -> K.wash(mark.wordColor()).compositeOver(K.chrome)
        else -> K.chrome
    }, motion.timing(200), label = "Row surface")
    val foldedLabel = if (collapsed && foldedNumber != null) stringResource(R.string.sb_folded_thread_number, foldedNumber) else null
    val place = remember(row.projectName, session.branch) {
        listOfNotNull(row.projectName, session.branch?.takeIf { it.isNotBlank() }).joinToString(" · ")
    }
    Row(
        modifier.fillMaxWidth().heightIn(min = ThreadRowDp.dp)
            .rowSurface(presentation, surface, K.ring.takeIf { focused })
            .onFocusChanged { focused = it.isFocused }
            .keepClickable(
                enabled = enabled, longLabel = stringResource(R.string.ss_thread_actions), onLong = onActions,
                holdMillis = ListHoldMs, previewMillis = RailPopoverMs.takeIf { collapsed }, onPreview = { preview = it },
                onClick = onOpen,
            )
            .semantics {
                selected = active
                contentDescription = listOfNotNull(row.title, status, place, machineTag?.label,
                    age.takeIf { it.isNotEmpty() && !collapsed }, foldedLabel).joinToString(" · ")
                if (!enabled) hideFromAccessibility()
            },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.width(RailWidthDp.dp).heightIn(min = ThreadRowDp.dp), contentAlignment = Alignment.Center) {
            Box(Modifier.size(44.dp), contentAlignment = Alignment.Center) {
                // The faintest that keep the letter, and the agent mark of an idle row, at 3:1 on the rail.
                val idle = if (K.isLight) 0.65f else 0.60f
                val opacity = when {
                    active || mark.needsYou -> 1f
                    mark == ThreadMark.Dormant -> idle - 0.10f
                    working -> 0.75f
                    mark == ThreadMark.Idle -> idle
                    else -> 1f
                }
                val ring by animateColorAsState(K.accentText.copy(alpha = if (active) 1f else 0f), motion.timing(200), label = "Selection ring")
                Box(Modifier.size(40.dp).border(MarkRingDp.dp, ring, KShape.control))
                ProjectMark(row.project, row.projectName, settings, hub, activeCores, Modifier.graphicsLayer { alpha = opacity },
                    size = 34.dp, shape = KShape.key, scratch = session.isScratch || row.project?.isScratch == true,
                    number = foldedNumber.takeIf { presentation != null },
                    numberShown = { 1f - smoothstep(0.30f, 0.80f, presentation?.fraction ?: 1f) })
                if (working) WorkingRing(angle, Modifier.size(40.dp))
                Box(Modifier.align(Alignment.BottomStart).size(16.dp).cutout(surface), contentAlignment = Alignment.Center) {
                    ThreadAgentMark(row, assets, Modifier.graphicsLayer { alpha = opacity.coerceAtLeast(idle) }, size = 12.dp)
                }
                AnimatedContent(mark.takeIf { it.needsYou || it == ThreadMark.Done },
                    // High enough to leave the letter and the number of the mark uncovered.
                    Modifier.align(Alignment.TopEnd).offset(2.dp, (-5).dp),
                    transitionSpec = {
                        ContentTransform(
                            scaleIn(motion.snappy(), 0.5f) + fadeIn(motion.snappy()),
                            scaleOut(motion.timing(120, EmphasizedAccelerate), 0.5f) + fadeOut(motion.timing(120, EmphasizedAccelerate)),
                            sizeTransform = null,
                        )
                    }, contentAlignment = Alignment.Center, label = "Thread state") { shown ->
                    Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                        if (shown != null) Box(Modifier.size(if (shown.needsYou) 22.dp else 13.dp).cutout(surface),
                            contentAlignment = Alignment.Center) { ThreadStateBadge(shown) }
                    }
                }
            }
            if (machineTag != null && presentation != null) {
                Box(Modifier.align(Alignment.BottomCenter).padding(bottom = 3.dp).size(4.dp)
                    .graphicsLayer { alpha = 1f - smoothstep(0.30f, 0.80f, presentation.fraction) }
                    .background(machineTag.color, CircleShape))
            }
            if (previewAlpha > 0f) Popup(ThreadNamePosition, properties = PopupProperties(focusable = false, dismissOnClickOutside = false)) {
                Column(Modifier.graphicsLayer { alpha = previewAlpha }.widthIn(max = 240.dp)
                    .background(K.popover, KShape.panel).border(1.dp, K.border, KShape.panel)
                    .padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    SidebarText(row.title, size = 14.sp, weight = FontWeight.SemiBold, maxLines = 2)
                    if (status != null) SidebarText(status, mark.wordColor(), 12.sp, weight = FontWeight.Medium)
                    SidebarText(listOfNotNull(place, machineTag?.label).joinToString(" · "), K.muted, 12.sp, maxLines = 2)
                }
            }
        }
        val dormant = mark == ThreadMark.Dormant
        val metaColor = if (dormant && !active) K.dim else K.muted
        Column(Modifier.weight(1f).padding(end = 12.dp, top = 4.dp, bottom = 4.dp).clearAndSetSemantics {},
            verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(Modifier.fillMaxWidth().graphicsLayer { alpha = smoothstep(0.22f, 0.55f, presentation?.fraction ?: 1f) },
                horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                val emphasized = mark.needsYou || session.unread && !dormant
                SidebarText(row.title, when {
                    active || emphasized -> K.fg
                    dormant -> K.dim
                    else -> lerp(K.muted, K.fg, 0.5f)
                }, 15.sp, Modifier.weight(1f).alignByBaseline(),
                    weight = if (emphasized) FontWeight.SemiBold else FontWeight.Normal,
                    maxLines = titleMaxLines, overflow = overflow)
                if (session.shelf == Shelf.Pinned) Icon(Icons.Default.PushPin, null, tint = metaColor,
                    modifier = Modifier.align(Alignment.CenterVertically).size(12.dp))
                if (age.isNotEmpty()) SidebarText(age, metaColor, 12.sp, Modifier.padding(start = 4.dp).alignByBaseline(), tabular = true)
            }
            Row(Modifier.fillMaxWidth().graphicsLayer { alpha = smoothstep(0.50f, 0.85f, presentation?.fraction ?: 1f) },
                horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                if (status != null) SidebarText(status, mark.wordColor(), 12.sp, weight = FontWeight.Medium, overflow = overflow, tabular = true)
                if (machineTag != null) Box(Modifier.size(5.dp).background(machineTag.color, CircleShape))
                SidebarText(listOfNotNull(machineTag?.label, place).joinToString(" · "), metaColor, 12.sp,
                    Modifier.weight(1f, fill = false), overflow = overflow)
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
    when (mark) {
        ThreadMark.Idle, ThreadMark.Dormant -> Unit
        ThreadMark.Done -> Box(Modifier.size(6.dp).background(color, CircleShape))
        ThreadMark.Working -> Canvas(Modifier.size(10.dp)) {
            drawArc(color, -90f, 240f, false, style = Stroke(1.4.dp.toPx()))
        }
        else -> AttentionGlyph(mark, color, K.chrome, 12.dp, onBadge = false)
    }
}

/** The mark of a list row: a solid circle with the kind's glyph when the thread needs the user, a dot when it is done. */
@Composable
internal fun ThreadStateBadge(mark: ThreadMark) {
    val color = mark.wordColor()
    if (mark.needsYou) Box(Modifier.size(18.dp).background(color, CircleShape), contentAlignment = Alignment.Center) {
        // The canvas is the far end of the scale from every state color in both themes.
        AttentionGlyph(mark, K.canvas, color, 11.dp, onBadge = true)
    } else if (mark == ThreadMark.Done) Box(Modifier.size(9.dp).background(color, CircleShape))
}

/** A silhouette per kind, so that kinds differ without color. [hole] is the color behind the glyph. */
@Composable
private fun AttentionGlyph(mark: ThreadMark, ink: Color, hole: Color, size: Dp, onBadge: Boolean) {
    val icon = when (mark) {
        ThreadMark.Approval -> Icons.Default.GppMaybe
        // The badge is already a circle.
        ThreadMark.Input -> if (onBadge) Icons.Default.QuestionMark else Icons.AutoMirrored.Filled.Help
        ThreadMark.Woke -> Icons.Default.Notifications
        else -> null
    }
    if (icon != null) Icon(icon, null, tint = ink, modifier = Modifier.size(size))
    else when (mark) {
        ThreadMark.Failed, ThreadMark.Plan -> Canvas(Modifier.size(size)) {
            val size = this.size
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
            drawPath(path, ink)
            if (mark == ThreadMark.Failed) {
                drawLine(hole, Offset(w * .36f, h * .49f), Offset(w * .64f, h * .80f), 1.2.dp.toPx())
                drawLine(hole, Offset(w * .64f, h * .49f), Offset(w * .36f, h * .80f), 1.2.dp.toPx())
            }
        }
        else -> Unit
    }
}
