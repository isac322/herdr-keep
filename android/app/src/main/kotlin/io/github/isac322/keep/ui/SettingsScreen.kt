package io.github.isac322.keep.ui

import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Archive
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.outlined.ViewSidebar
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.KeepApp
import io.github.isac322.keep.LocaleSupport
import io.github.isac322.keep.R
import io.github.isac322.keep.data.FitMode
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.notify.WatchService
import io.github.isac322.keep.ui.keybar.KeyBarConfig
import io.github.isac322.keep.ui.keybar.KeyBarEditorScreen
import io.github.isac322.keep.ui.sidebar.SidebarWidth
import kotlin.math.roundToInt

@Composable
internal fun SettingsScreen(
    app: KeepApp,
    selected: SettingsCategory?,
    onSelect: (SettingsCategory?) -> Unit,
    onBack: () -> Unit,
    keyBarPreviewWidth: Dp?,
    routeActive: Boolean,
) {
    val settings by app.store.settings.collectAsState()
    val context = LocalContext.current
    val version = remember(context) { context.packageManager.getPackageInfo(context.packageName, 0).versionName.orEmpty() }
    val listScroll = rememberScrollState()
    val motion = LocalKeepMotion.current

    BoxWithConstraints(Modifier.fillMaxSize().background(K.canvas)) {
        val expanded = maxWidth >= 700.dp
        val backToList: () -> Unit = { onSelect(null) }
        BackHandler(enabled = routeActive, onBack = if (!expanded && selected != null) backToList else onBack)

        if (expanded) {
            Column(Modifier.fillMaxSize()) {
                KeepPageHeader(stringResource(R.string.st_title), onBack)
                Row(Modifier.fillMaxSize()) {
                    val detail = selected ?: SettingsCategory.Sidebar
                    SettingsDestinations(app, settings, version, detail, listScroll, Modifier.width(320.dp), onSelect)
                    Box(Modifier.fillMaxHeight().width(1.dp).background(K.border))
                    AnimatedContent(
                        targetState = detail,
                        modifier = Modifier.weight(1f).fillMaxHeight().clipToBounds(),
                        transitionSpec = { motion.fadeThrough() },
                        label = "Settings detail",
                    ) { category ->
                        SettingsPane(category, app, settings, version, keyBarPreviewWidth, expanded = true, onBack = onBack)
                    }
                }
            }
        } else {
            val distance = with(LocalDensity.current) { 30.dp.roundToPx() } *
                if (LocalLayoutDirection.current == LayoutDirection.Ltr) 1 else -1
            AnimatedContent(
                targetState = selected,
                modifier = Modifier.fillMaxSize().clipToBounds(),
                transitionSpec = { motion.sharedAxis(if (targetState == null) -distance else distance) },
                label = "Settings page",
            ) { category ->
                Column(Modifier.fillMaxSize().background(K.canvas)) {
                    if (category == null) {
                        KeepPageHeader(stringResource(R.string.st_title), onBack)
                        SettingsDestinations(app, settings, version, null, listScroll, Modifier.fillMaxWidth(), onSelect)
                    } else {
                        if (!category.hasOwnScreen) KeepPageHeader(stringResource(category.title), backToList)
                        SettingsPane(category, app, settings, version, keyBarPreviewWidth, expanded = false, onBack = backToList)
                    }
                }
            }
        }
    }
}

@Composable
private fun SettingsDestinations(
    app: KeepApp,
    settings: Settings,
    version: String,
    detail: SettingsCategory?,
    scroll: ScrollState,
    modifier: Modifier,
    onSelect: (SettingsCategory) -> Unit,
) {
    Column(
        modifier.fillMaxHeight().verticalScroll(scroll).wrapContentWidth()
            .widthIn(max = 640.dp).fillMaxWidth().padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        for (section in SettingsSection.entries) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    stringResource(section.title), color = K.muted, fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(start = 12.dp, top = 4.dp, bottom = 4.dp)
                        .semantics { heading() },
                )
                for (category in section.categories) {
                    Destination(category, category.summary(app, settings, version), category == detail) { onSelect(category) }
                }
            }
        }
    }
}

@Composable
private fun SettingsPane(
    category: SettingsCategory,
    app: KeepApp,
    settings: Settings,
    version: String,
    keyBarPreviewWidth: Dp?,
    expanded: Boolean,
    onBack: () -> Unit,
) {
    Column(Modifier.fillMaxSize().background(K.canvas)) {
        when (category) {
            SettingsCategory.Machines -> {
                if (expanded) KeepPageHeader(stringResource(category.title), onBack = null)
                MachinesScreen(app, onBack = if (expanded) null else onBack, embedded = expanded)
            }
            SettingsCategory.Archived -> {
                if (expanded) KeepPageHeader(stringResource(category.title), onBack = null)
                ArchivedScreen(app, onBack = onBack, embedded = expanded)
            }
            SettingsCategory.KeyBar -> KeyBarEditorScreen(
                app, onBack = onBack, sessionWidth = keyBarPreviewWidth, embedded = expanded,
            )
            else -> SettingsDetail(category, app, settings, version, showTitle = expanded)
        }
    }
}

internal enum class SettingsCategory(@StringRes val title: Int, val icon: ImageVector, val hasOwnScreen: Boolean = false) {
    Sidebar(R.string.st_sidebar, Icons.Outlined.ViewSidebar),
    Emphasis(R.string.st_emphasis, Icons.Filled.Tune),
    Appearance(R.string.st_appearance_language, Icons.Filled.Palette),
    Terminal(R.string.st_terminal, Icons.Filled.Terminal),
    KeyBar(R.string.st_key_bar, Icons.Filled.Keyboard, hasOwnScreen = true),
    Alerts(R.string.st_alerts, Icons.Filled.Notifications),
    Confirmations(R.string.st_confirmations, Icons.Filled.VerifiedUser),
    Machines(R.string.mc_title, Icons.Filled.Computer, hasOwnScreen = true),
    Archived(R.string.st_archived, Icons.Filled.Archive, hasOwnScreen = true),
    About(R.string.st_about, Icons.Filled.Info),
}

private enum class SettingsSection(@StringRes val title: Int, vararg val categories: SettingsCategory) {
    Display(R.string.st_display, SettingsCategory.Sidebar, SettingsCategory.Emphasis, SettingsCategory.Appearance),
    Input(R.string.st_input_terminal, SettingsCategory.Terminal, SettingsCategory.KeyBar),
    Safety(R.string.st_alerts_safety, SettingsCategory.Alerts, SettingsCategory.Confirmations),
    System(R.string.st_system, SettingsCategory.Machines, SettingsCategory.Archived, SettingsCategory.About),
}

@Composable
private fun SettingsCategory.summary(app: KeepApp, settings: Settings, version: String): String = when (this) {
    SettingsCategory.Sidebar -> {
        val preset = SidebarPreset.entries.firstOrNull { it.matches(settings) }
        stringResource(
            R.string.st_summary_pair,
            stringResource(preset?.title ?: R.string.st_summary_custom),
            stringResource(if (settings.sidebarThreadSortOrder == "created_at") R.string.st_created else R.string.st_activity),
        )
    }
    SettingsCategory.Emphasis -> {
        val selection = when (settings.uxSelectionStyle) {
            "surface" -> R.string.st_surface
            "ring" -> R.string.st_ring
            else -> R.string.st_bar
        }
        stringResource(
            R.string.st_summary_pair,
            stringResource(if (settings.uxCompactRows) R.string.st_compact else R.string.st_summary_standard_rows),
            stringResource(R.string.st_summary_selection, stringResource(selection)),
        )
    }
    SettingsCategory.Appearance -> {
        val theme = when (settings.appearance) {
            "dark" -> R.string.st_dark
            "light" -> R.string.st_light
            else -> R.string.st_follow_system
        }
        val language = when (LocaleSupport.selected(LocalContext.current, settings.language)) {
            "en" -> R.string.st_english
            "ko" -> R.string.st_korean
            else -> R.string.st_follow_system
        }
        stringResource(R.string.st_summary_pair, stringResource(theme), stringResource(language))
    }
    SettingsCategory.Terminal -> stringResource(
        R.string.st_summary_pair,
        stringResource(if (settings.fitMode == FitMode.Phone) R.string.st_fit_phone else R.string.st_fit_desktop),
        stringResource(R.string.st_sp, settings.fontSizeSp),
    )
    SettingsCategory.KeyBar -> {
        val usesDefault = remember(settings.keyBar) { KeyBarConfig.decode(settings.keyBar) == KeyBarConfig.default }
        stringResource(if (usesDefault) R.string.st_summary_default_layout else R.string.st_summary_custom)
    }
    SettingsCategory.Alerts -> stringResource(
        R.string.st_summary_pair,
        stringResource(if (settings.backgroundAlerts) R.string.st_summary_background_on else R.string.st_summary_background_off),
        stringResource(if (settings.alertOnDone) R.string.st_summary_turn_alerts_on else R.string.st_summary_turn_alerts_off),
    )
    SettingsCategory.Confirmations -> {
        val count = (if (settings.confirmThreadUnpin) 1 else 0) +
            (if (settings.confirmThreadArchive) 1 else 0) + (if (settings.confirmThreadDelete) 1 else 0)
        stringResource(R.string.st_summary_confirmations, count)
    }
    SettingsCategory.Machines -> {
        val machines by app.store.machines.collectAsState()
        stringResource(R.string.st_summary_machine_count, machines.size)
    }
    SettingsCategory.Archived -> {
        val state by app.hub.state.collectAsState()
        stringResource(R.string.st_summary_archive_count, state.archived.size)
    }
    SettingsCategory.About -> stringResource(R.string.st_version, version)
}

@Composable
private fun SettingsDetail(
    category: SettingsCategory,
    app: KeepApp,
    settings: Settings,
    version: String,
    showTitle: Boolean,
) {
    val update = app.store::updateSettings
    val scroll = rememberScrollState()
    Column(
        Modifier.fillMaxSize().verticalScroll(scroll).wrapContentWidth()
            .widthIn(max = 640.dp).fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (showTitle) {
            Text(stringResource(category.title), color = K.fg, fontSize = 17.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.semantics { heading() },
            )
        }
        when (category) {
            SettingsCategory.Sidebar -> SidebarSettings(settings, update)
            SettingsCategory.Emphasis -> EmphasisSettings(settings, update)
            SettingsCategory.Appearance -> AppearanceSettings(settings, update)
            SettingsCategory.Terminal -> TerminalSettings(settings, update)
            SettingsCategory.Alerts -> SettingsCard {
                Toggle(R.string.st_background_alerts, R.string.st_background_alerts_desc, settings.backgroundAlerts) { value ->
                    update { it.copy(backgroundAlerts = value) }
                    WatchService.sync(app)
                }
                Toggle(R.string.st_alert_on_done, R.string.st_alert_on_done_desc, settings.alertOnDone) { value ->
                    update { it.copy(alertOnDone = value) }
                }
            }
            SettingsCategory.Confirmations -> ConfirmationSettings(settings, update)
            SettingsCategory.About -> SettingsCard {
                Text(stringResource(R.string.st_version, version), color = K.fg, fontSize = 14.sp)
                Text(stringResource(R.string.st_fonts), color = K.muted, fontSize = 12.sp)
            }
            SettingsCategory.KeyBar, SettingsCategory.Machines, SettingsCategory.Archived -> Unit
        }
    }
}

@Composable
private fun SidebarSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    SettingsCard(R.string.st_presets, R.string.st_presets_desc) {
        Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            for (preset in SidebarPreset.entries) {
                val selected = preset.matches(settings)
                Row(
                    Modifier.fillMaxWidth().background(if (selected) K.selected else K.input)
                        .border(1.dp, if (selected) K.ring else K.border)
                        .selectable(selected, role = Role.RadioButton) { update(preset::applyTo) }
                        .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(stringResource(preset.title), color = K.fg, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        Text(stringResource(preset.description), color = K.muted, fontSize = 12.sp)
                    }
                    if (selected) Icon(Icons.Default.Check, contentDescription = null, tint = K.accentText)
                }
            }
        }
    }

    SettingsCard(R.string.st_organization, R.string.st_organization_desc) {
        Toggle(R.string.st_group_projects, R.string.st_group_projects_desc, settings.boringSidebarEnabled) { value ->
            update { it.copy(boringSidebarEnabled = value) }
        }
        Choice(R.string.st_group_by, R.string.st_group_by_desc, settings.sidebarProjectGroupingMode,
            "repository" to R.string.st_repository, "repository_path" to R.string.st_repo_path, "separate" to R.string.st_separate,
        ) { value -> update { it.copy(sidebarProjectGroupingMode = value) } }
        Toggle(R.string.st_two_line, R.string.st_two_line_desc, settings.boringSidebarMultilineRows) { value ->
            update { it.copy(boringSidebarMultilineRows = value) }
        }
        Toggle(R.string.st_working_shelf, R.string.st_working_shelf_desc, settings.sidebarWorkingShelfEnabled) { value ->
            update { it.copy(sidebarWorkingShelfEnabled = value) }
        }
        Choice(R.string.st_sort_by, R.string.st_sort_by_desc, settings.sidebarThreadSortOrder,
            "updated_at" to R.string.st_activity, "created_at" to R.string.st_created,
        ) { value -> update { it.copy(sidebarThreadSortOrder = value) } }
        Choice(R.string.st_time_display, R.string.st_time_display_desc, settings.timestampFormat,
            "relative" to R.string.st_relative, "12h" to R.string.st_twelve_hour, "24h" to R.string.st_twenty_four_hour,
        ) { value -> update { it.copy(timestampFormat = value) } }
    }
}

@Composable
private fun EmphasisSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    SettingsCard(R.string.st_emphasis, R.string.st_emphasis_desc) {
        Toggle(R.string.st_group_attention, R.string.st_group_attention_desc, settings.uxGroupAttention) { value ->
            update { it.copy(uxGroupAttention = value) }
        }
        Toggle(R.string.st_highlight, R.string.st_highlight_desc, settings.uxHighlightNeedsYou) { value ->
            update { it.copy(uxHighlightNeedsYou = value) }
        }
        Choice(R.string.st_selection, R.string.st_selection_desc, settings.uxSelectionStyle,
            "rail" to R.string.st_bar, "surface" to R.string.st_surface, "ring" to R.string.st_ring,
        ) { value -> update { it.copy(uxSelectionStyle = value) } }
        Toggle(R.string.st_compact, R.string.st_compact_desc, settings.uxCompactRows) { value ->
            update { it.copy(uxCompactRows = value) }
        }
        Toggle(R.string.st_quiet, R.string.st_quiet_desc, settings.uxQuietChrome) { value ->
            update { it.copy(uxQuietChrome = value) }
        }
    }
}

@Composable
private fun AppearanceSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    val context = LocalContext.current
    SettingsCard(R.string.st_appearance_language, R.string.st_appearance_language_desc) {
        Choice(R.string.st_theme, R.string.st_theme_desc, settings.appearance,
            "system" to R.string.st_follow_system, "dark" to R.string.st_dark, "light" to R.string.st_light,
        ) { value -> update { it.copy(appearance = value) } }
        Choice(R.string.st_language, R.string.st_language_desc, LocaleSupport.selected(context, settings.language),
            "system" to R.string.st_follow_system, "en" to R.string.st_english, "ko" to R.string.st_korean,
        ) { value ->
            update { it.copy(language = value) }
            LocaleSupport.apply(context, value)
        }
        Toggle(R.string.st_project_icons, R.string.st_project_icons_desc, settings.showRepoFavicons) { value ->
            update { it.copy(showRepoFavicons = value) }
        }
        Choice(R.string.st_subtabs, R.string.st_subtabs_desc, settings.subtabsPlacement,
            "auto" to R.string.st_auto, "header" to R.string.st_header, "overlay" to R.string.st_overlay,
        ) { value -> update { it.copy(subtabsPlacement = value) } }
    }
}

@Composable
private fun ConfirmationSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    SettingsCard(R.string.st_confirmations, R.string.st_confirm_actions) {
        Toggle(R.string.st_confirm_unpin, R.string.st_confirm_unpin_desc, settings.confirmThreadUnpin) { value ->
            update { it.copy(confirmThreadUnpin = value) }
        }
        Toggle(R.string.st_confirm_archive, R.string.st_confirm_archive_desc, settings.confirmThreadArchive) { value ->
            update { it.copy(confirmThreadArchive = value) }
        }
        Toggle(R.string.st_confirm_delete, R.string.st_confirm_delete_desc, settings.confirmThreadDelete) { value ->
            update { it.copy(confirmThreadDelete = value) }
        }
    }
}

@Composable
private fun TerminalSettings(settings: Settings, update: ((Settings) -> Settings) -> Unit) {
    SettingsCard {
        Choice(R.string.st_terminal_size, R.string.st_terminal_size_desc, settings.fitMode,
            FitMode.Phone to R.string.st_fit_phone, FitMode.Desktop to R.string.st_fit_desktop,
        ) { mode -> update { it.copy(fitMode = mode) } }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            SettingLabel(R.string.st_font_size, R.string.st_font_size_desc, Modifier.weight(1f))
            IconButton(onClick = { update { it.copy(fontSizeSp = (it.fontSizeSp - 0.5f).coerceAtLeast(7f)) } },
                enabled = settings.fontSizeSp > 7f,
            ) { Icon(Icons.Default.Remove, stringResource(R.string.st_smaller_text)) }
            Text(stringResource(R.string.st_sp, settings.fontSizeSp), color = K.fg, fontSize = 14.sp, textAlign = TextAlign.Center)
            IconButton(onClick = { update { it.copy(fontSizeSp = (it.fontSizeSp + 0.5f).coerceAtMost(22f)) } },
                enabled = settings.fontSizeSp < 22f,
            ) { Icon(Icons.Default.Add, stringResource(R.string.st_larger_text)) }
        }
        SidebarWidthSetting(settings.sidebarWidthDp) { width -> update { it.copy(sidebarWidthDp = width) } }
    }
}

@Composable
private fun SidebarWidthSetting(saved: Int?, onChange: (Int?) -> Unit) {
    val title = stringResource(R.string.st_sidebar_width)
    val windowWidth = LocalConfiguration.current.screenWidthDp.toFloat()
    val range = SidebarWidth.MIN_DP..SidebarWidth.MAX_DP
    val width = (saved ?: SidebarWidth.default(windowWidth)).coerceIn(range)
    var draft by remember(saved) { mutableStateOf<Int?>(null) }
    Column {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(title, color = K.fg, fontSize = 14.sp, modifier = Modifier.weight(1f))
            Text(stringResource(R.string.st_dp, draft ?: width), color = K.muted, fontSize = 13.sp)
        }
        Slider(
            value = (draft ?: width).toFloat(),
            onValueChange = { draft = it.roundToInt() },
            onValueChangeFinished = {
                draft?.let { if (it != width) onChange(it) }
                draft = null
            },
            valueRange = range.first.toFloat()..range.last.toFloat(),
            modifier = Modifier.fillMaxWidth().semantics { contentDescription = title },
        )
        KButton(stringResource(R.string.st_reset_default), { draft = null; onChange(null) },
            modifier = Modifier.heightIn(min = 48.dp), tone = Tone.Quiet, enabled = saved != null,
        )
    }
}

@Composable
internal fun KeepPageHeader(title: String, onBack: (() -> Unit)?, trailing: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().background(K.chrome).heightIn(min = 52.dp), verticalAlignment = Alignment.CenterVertically) {
        if (onBack != null) {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, stringResource(R.string.st_back), tint = K.fg) }
        } else {
            Spacer(Modifier.width(16.dp))
        }
        Text(title, color = K.fg, fontSize = 17.sp, fontWeight = FontWeight.SemiBold,
            modifier = Modifier.weight(1f).padding(vertical = 8.dp).semantics { heading() },
        )
        trailing()
    }
    Divider()
}

@Composable
private fun SettingsCard(@StringRes title: Int? = null, @StringRes description: Int? = null, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth().background(K.chrome).border(1.dp, K.border).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (title != null) Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(stringResource(title), color = K.fg, fontSize = 15.sp, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.semantics { heading() },
            )
            if (description != null) Text(stringResource(description), color = K.muted, fontSize = 12.sp)
        }
        content()
    }
}

@Composable
private fun SettingLabel(@StringRes title: Int, @StringRes description: Int, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(stringResource(title), color = K.fg, fontSize = 14.sp)
        Text(stringResource(description), color = K.muted, fontSize = 12.sp)
    }
}

@Composable
private fun Toggle(@StringRes title: Int, @StringRes description: Int, value: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().toggleable(value, role = Role.Switch, onValueChange = onChange)
            .heightIn(min = 48.dp).padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        SettingLabel(title, description, Modifier.weight(1f))
        Switch(value, onCheckedChange = null,
            colors = SwitchDefaults.colors(checkedTrackColor = K.accent, checkedThumbColor = K.accentFg,
                uncheckedTrackColor = K.raised, uncheckedThumbColor = K.muted, uncheckedBorderColor = K.muted,
            ),
        )
    }
}

@Composable
private fun <T> Choice(@StringRes title: Int, @StringRes description: Int, value: T, vararg options: Pair<T, Int>, onChange: (T) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        SettingLabel(title, description)
        Row(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.spacedBy(1.dp)) {
            for ((option, label) in options) {
                val selected = option == value
                Box(
                    Modifier.weight(1f).heightIn(min = 48.dp).background(if (selected) K.selected else K.input)
                        .border(1.dp, if (selected) K.ring else K.border)
                        .selectable(selected, role = Role.RadioButton) { if (!selected) onChange(option) }
                        .padding(horizontal = 4.dp, vertical = 8.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(stringResource(label), color = if (selected) K.fg else K.muted, fontSize = 13.sp, textAlign = TextAlign.Center)
                }
            }
        }
    }
}

@Composable
private fun Destination(category: SettingsCategory, summary: String, active: Boolean, onClick: () -> Unit) {
    val surface = if (active) {
        val requester = remember { BringIntoViewRequester() }
        LaunchedEffect(requester) {
            withFrameNanos { }
            requester.bringIntoView()
        }
        Modifier.background(K.selected).border(1.dp, K.ring).bringIntoViewRequester(requester)
    } else Modifier.background(K.chrome)
    Row(
        Modifier.fillMaxWidth().then(surface).clickable(role = Role.Button, onClick = onClick)
            .semantics { if (active) selected = true }
            .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(category.icon, null, tint = if (active) K.accentText else K.muted, modifier = Modifier.size(20.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(stringResource(category.title), color = K.fg, fontSize = 14.sp, fontWeight = FontWeight.Medium,
                modifier = Modifier.semantics { heading() },
            )
            Text(summary, color = K.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = K.dim, modifier = Modifier.size(16.dp))
    }
}

private enum class SidebarPreset(
    @StringRes val title: Int,
    @StringRes val description: Int,
    private val groupAttention: Boolean,
    private val highlightNeedsYou: Boolean,
    private val workingShelf: Boolean,
    private val groupProjects: Boolean,
    private val twoLine: Boolean,
    private val compactRows: Boolean,
    private val quietIcons: Boolean,
    private val selectionStyle: String,
) {
    FocusedInbox(R.string.st_preset_inbox, R.string.st_preset_inbox_desc, true, true, true, false, false, false, false, "rail"),
    ByProject(R.string.st_preset_projects, R.string.st_preset_projects_desc, true, true, false, true, true, false, false, "surface"),
    MinimalCompact(R.string.st_preset_compact, R.string.st_preset_compact_desc, false, false, true, true, false, true, true, "rail");

    fun matches(settings: Settings): Boolean =
        settings.uxGroupAttention == groupAttention && settings.uxHighlightNeedsYou == highlightNeedsYou &&
            settings.sidebarWorkingShelfEnabled == workingShelf && settings.boringSidebarEnabled == groupProjects &&
            settings.boringSidebarMultilineRows == twoLine && settings.uxCompactRows == compactRows &&
            settings.uxQuietChrome == quietIcons && settings.uxSelectionStyle == selectionStyle

    fun applyTo(settings: Settings): Settings = settings.copy(
        uxGroupAttention = groupAttention,
        uxHighlightNeedsYou = highlightNeedsYou,
        sidebarWorkingShelfEnabled = workingShelf,
        boringSidebarEnabled = groupProjects,
        boringSidebarMultilineRows = twoLine,
        uxCompactRows = compactRows,
        uxQuietChrome = quietIcons,
        uxSelectionStyle = selectionStyle,
    )
}
